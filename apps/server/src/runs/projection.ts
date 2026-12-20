import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { runFeatures, runs, threads, type Transaction } from "@ucch/db";
import { ACTIVE_RUN_STATUSES, type DomainEvent, type RunFeature, type RunFeatureChange } from "@ucch/protocol";
import { ProjectionConflict } from "../engine.js";

type RunEvent = Extract<DomainEvent, { type: `run.${string}` }>;

export const isRunEvent = (event: DomainEvent): event is RunEvent => event.type.startsWith("run.");

/** The statuses a person's or the harness's step can still move. */
const LIVE = [...ACTIVE_RUN_STATUSES];

/**
 * The `runs` and `run_features` read model (plan15 L1, L2), applied in the
 * append's transaction like every other projection.
 *
 * Two rules are kept here rather than trusted to the caller. A session index
 * starts once: `run.session_started` for an index at or below the last one
 * is refused, and the append rolls back. And a finished run never moves
 * again: every update names the live statuses it may come from.
 */
export async function applyRunProjection(tx: Transaction, event: RunEvent): Promise<void> {
  const at = "at" in event ? new Date(event.at) : new Date();
  switch (event.type) {
    case "run.started":
      await tx.insert(runs).values({
        id: event.runId,
        threadId: event.threadId,
        projectId: sql`(select ${threads.projectId} from ${threads} where ${threads.id} = ${event.threadId})`,
        createdByUserId: event.createdByUserId,
        goal: event.goal,
        status: "planning",
        budget: event.budget,
        contextPolicy: event.contextPolicy,
        evaluate: event.evaluate,
        autoApprove: event.autoApprove,
        createdAt: at,
        updatedAt: at,
      });
      return;

    case "run.session_started": {
      const opened = await tx
        .update(runs)
        .set({
          sessionIndex: event.index,
          sessionOpen: true,
          sessionStartedAt: at,
          sessionTurnId: event.turnId,
          status: sql`case when ${runs.status} = 'planning' then 'planning' else 'running' end`,
          waitReason: null,
          resumeAt: null,
          waitDetail: null,
          updatedAt: at,
        })
        .where(and(eq(runs.id, event.runId), lt(runs.sessionIndex, event.index), inArray(runs.status, ["planning", "running", "waiting"])))
        .returning({ id: runs.id });
      if (opened.length === 0) throw new ProjectionConflict(`run session ${event.index} has already started`);
      return;
    }

    case "run.session_ended":
      await tx
        .update(runs)
        .set({
          sessionOpen: false,
          spent: event.spent,
          stalledSessions: event.stalled,
          lastTree: event.tree ?? null,
          lastCheckpoint: event.checkpoint,
          ...(event.stalled === 0 ? { lastProgressAt: at } : {}),
          updatedAt: at,
        })
        .where(and(eq(runs.id, event.runId), eq(runs.sessionIndex, event.index)));
      return;

    case "run.waiting":
      await tx
        .update(runs)
        .set({
          status: "waiting",
          waitReason: event.reason,
          resumeAt: event.resumeAt ? new Date(event.resumeAt) : null,
          waitDetail: event.detail ?? null,
          updatedAt: at,
        })
        .where(and(eq(runs.id, event.runId), inArray(runs.status, ["planning", "running", "waiting"])));
      return;

    case "run.resumed":
      await tx
        .update(runs)
        .set({
          status: sql`${runningOrPlanning(event.runId)}`,
          // The person stepped in: the no-progress guard counts afresh.
          stalledSessions: sql`case when ${runs.waitReason} = 'no_progress' then 0 else ${runs.stalledSessions} end`,
          waitReason: null,
          resumeAt: null,
          waitDetail: null,
          updatedAt: at,
        })
        .where(and(eq(runs.id, event.runId), inArray(runs.status, ["waiting", "paused"])));
      return;

    case "run.paused":
      await tx
        .update(runs)
        .set({ status: "paused", waitReason: null, resumeAt: null, waitDetail: null, updatedAt: at })
        .where(and(eq(runs.id, event.runId), inArray(runs.status, LIVE)));
      return;

    case "run.budget_extended":
      await tx.update(runs).set({ budget: event.budget, updatedAt: at }).where(and(eq(runs.id, event.runId), inArray(runs.status, LIVE)));
      return;

    case "run.finished":
      await tx
        .update(runs)
        .set({ status: event.status, summary: event.summary, sessionOpen: false, waitReason: null, resumeAt: null, waitDetail: null, finishedAt: at, updatedAt: at })
        .where(and(eq(runs.id, event.runId), inArray(runs.status, LIVE)));
      return;

    case "run.features_proposed":
      if (event.needsApproval) {
        const proposal = { proposalId: event.proposalId, source: event.source, changes: event.changes, at: event.at };
        await tx
          .update(runs)
          .set({ pendingProposals: sql`${runs.pendingProposals} || ${JSON.stringify([proposal])}::jsonb`, updatedAt: at })
          .where(eq(runs.id, event.runId));
        return;
      }
      await applyFeatureChanges(tx, event.runId, event.changes, at);
      await leavePlanning(tx, event.runId, at);
      return;

    case "run.features_decided":
      await tx
        .update(runs)
        .set({
          pendingProposals: sql`coalesce((select jsonb_agg(p) from jsonb_array_elements(${runs.pendingProposals}) p where p->>'proposalId' <> ${event.proposalId}), '[]'::jsonb)`,
          updatedAt: at,
        })
        .where(eq(runs.id, event.runId));
      if (!event.approved) return;
      await applyFeatureChanges(tx, event.runId, event.changes, at);
      await leavePlanning(tx, event.runId, at);
      return;

    case "run.feature_changed":
      await upsertFeature(tx, event.runId, event.feature, at);
      return;

    case "run.features_restored":
      return;
  }
}

/** `running` once the run has a feature list, else still `planning`. */
function runningOrPlanning(runId: string) {
  return sql`case when exists (select 1 from ${runFeatures} f where f.run_id = ${runId}) then 'running' else 'planning' end`;
}

/** The first approved list moves a planning run on. */
async function leavePlanning(tx: Transaction, runId: string, at: Date): Promise<void> {
  await tx
    .update(runs)
    .set({ status: sql`${runningOrPlanning(runId)}`, updatedAt: at })
    .where(and(eq(runs.id, runId), eq(runs.status, "planning")));
}

/** Adds, edits and removes features. An add whose id exists is skipped: a replayed proposal changes nothing twice. */
export async function applyFeatureChanges(tx: Transaction, runId: string, changes: readonly RunFeatureChange[], at: Date): Promise<void> {
  for (const change of changes) {
    if (change.op === "add") {
      const { feature } = change;
      await tx
        .insert(runFeatures)
        .values({
          runId,
          featureId: feature.id,
          title: feature.title,
          category: feature.category,
          priority: feature.priority,
          position: feature.position,
          steps: feature.steps,
          acceptance: feature.acceptance,
          requires: feature.requires,
          createdAt: at,
          updatedAt: at,
        })
        .onConflictDoNothing();
    } else if (change.op === "edit") {
      const { patch } = change;
      const set = {
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.category !== undefined ? { category: patch.category } : {}),
        ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
        ...(patch.steps !== undefined ? { steps: patch.steps } : {}),
        ...(patch.acceptance !== undefined ? { acceptance: patch.acceptance } : {}),
        ...(patch.requires !== undefined ? { requires: patch.requires } : {}),
      };
      if (Object.keys(set).length === 0) continue;
      await tx.update(runFeatures).set({ ...set, updatedAt: at }).where(and(eq(runFeatures.runId, runId), eq(runFeatures.featureId, change.featureId)));
    } else {
      await tx.delete(runFeatures).where(and(eq(runFeatures.runId, runId), eq(runFeatures.featureId, change.featureId)));
    }
  }
}

async function upsertFeature(tx: Transaction, runId: string, feature: RunFeature, at: Date): Promise<void> {
  const row = {
    title: feature.title,
    category: feature.category,
    priority: feature.priority,
    position: feature.position,
    steps: feature.steps,
    acceptance: feature.acceptance,
    requires: feature.requires,
    status: feature.status,
    attempts: feature.attempts,
    evidence: feature.evidence,
    notes: feature.notes,
    claimCheckpoint: feature.claimCheckpoint,
    updatedAt: at,
  };
  await tx
    .insert(runFeatures)
    .values({ runId, featureId: feature.id, ...row, createdAt: at })
    .onConflictDoUpdate({ target: [runFeatures.runId, runFeatures.featureId], set: row });
}
