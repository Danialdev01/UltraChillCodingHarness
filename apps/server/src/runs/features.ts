import {
  RunAcceptance,
  RunFeatureCategory,
  RunFeatureInput,
  RunFeaturePatch,
  SPECIAL_CAPABILITIES,
  type RunFeature,
  type RunFeatureChange,
  type RunFeatureStatus,
} from "@ucch/protocol";
import type { runFeatures } from "@ucch/db";

/**
 * A run's feature list (plan15 L2): how it is rendered to `features.json`,
 * which feature a session gets, and how proposals and imports become
 * changes. Pure, so the rules are tested without a database.
 */

export type RunFeatureRow = typeof runFeatures.$inferSelect;

export function featureOf(row: RunFeatureRow): RunFeature {
  return {
    id: row.featureId,
    title: row.title,
    category: RunFeatureCategory.catch("platform").parse(row.category),
    priority: row.priority,
    steps: row.steps,
    acceptance: { commands: row.acceptance?.commands ?? [], browser: row.acceptance?.browser === true },
    requires: row.requires,
    status: row.status as RunFeatureStatus,
    attempts: row.attempts,
    evidence: row.evidence ?? null,
    notes: row.notes,
    claimCheckpoint: row.claimCheckpoint,
    position: row.position,
  };
}

/** In the order a session would take them: claimed work first, then what failed, then by priority (lower is sooner) and position. */
export function inWorkOrder(features: readonly RunFeature[]): RunFeature[] {
  const rank: Partial<Record<RunFeatureStatus, number>> = { in_progress: 0, failing: 1, open: 2 };
  return features
    .filter((feature) => rank[feature.status] !== undefined)
    .sort((a, b) => rank[a.status]! - rank[b.status]! || a.priority - b.priority || a.position - b.position);
}

/** The feature a session is asked to work on: one, never the whole list. */
export function nextFeature(features: readonly RunFeature[]): RunFeature | null {
  return inWorkOrder(features)[0] ?? null;
}

/** The list as `features.json` has it: stable order, two-space JSON, a trailing newline. Read-only to agents. */
export function renderFeatures(runId: string, goal: string, features: readonly RunFeature[]): string {
  const ordered = [...features].sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
  return `${JSON.stringify(
    {
      note: "Written by the harness after every change. Do not edit: use the run_feature_* tools. Only the harness or the evaluator marks a feature passing.",
      runId,
      goal,
      features: ordered.map((feature) => ({
        id: feature.id,
        title: feature.title,
        category: feature.category,
        priority: feature.priority,
        steps: feature.steps,
        acceptance: feature.acceptance,
        requires: feature.requires,
        status: feature.status,
        attempts: feature.attempts,
        evidence: feature.evidence,
        notes: feature.notes,
      })),
    },
    null,
    2,
  )}\n`;
}

/** The capabilities a feature needs that no node of the project reports. */
export function missingCapabilities(feature: Pick<RunFeature, "requires">, available: ReadonlySet<string>): string[] {
  return feature.requires.filter((capability) => {
    const name = capability.toLowerCase();
    // The main server stands in for everything but these, unless a node says otherwise.
    return (SPECIAL_CAPABILITIES as readonly string[]).includes(name) && !available.has(name);
  });
}

/** The next free `f-NNN` id. */
function freshId(taken: Set<string>): string {
  for (let n = taken.size + 1; ; n++) {
    const id = `f-${String(n).padStart(3, "0")}`;
    if (!taken.has(id)) {
      taken.add(id);
      return id;
    }
  }
}

/** One change as the `run_features_propose` tool takes it: flat, so a strict schema can describe it. */
export interface ProposedChange {
  op: "add" | "edit" | "remove";
  id?: string | null;
  title?: string | null;
  category?: string | null;
  priority?: number | null;
  steps?: string[] | null;
  acceptance_commands?: string[] | null;
  acceptance_browser?: boolean | null;
  requires?: string[] | null;
  reason?: string | null;
}

/**
 * A proposal split by what it needs: adds and edits of title, category,
 * priority or requirements apply at once; edits to steps or acceptance,
 * and every removal, wait for the person. While `planning` (or when told
 * to) the whole proposal waits: the first list is the person's to approve.
 */
export function splitProposal(
  input: readonly ProposedChange[],
  existing: readonly RunFeature[],
  options: { everythingNeedsApproval: boolean },
): { direct: RunFeatureChange[]; approval: RunFeatureChange[] } | { error: string } {
  const known = new Map(existing.map((feature) => [feature.id, feature]));
  const taken = new Set(known.keys());
  let position = Math.max(-1, ...existing.map((feature) => feature.position)) + 1;
  const direct: RunFeatureChange[] = [];
  const approval: RunFeatureChange[] = [];
  for (const [i, change] of input.entries()) {
    const where = `change ${i + 1}`;
    if (change.op === "add") {
      const parsed = RunFeatureInput.safeParse({
        title: change.title ?? "",
        ...(change.category ? { category: change.category } : {}),
        ...(typeof change.priority === "number" ? { priority: change.priority } : {}),
        steps: change.steps ?? [],
        acceptance: { commands: change.acceptance_commands ?? [], browser: change.acceptance_browser === true },
        requires: change.requires ?? [],
      });
      if (!parsed.success) return { error: `${where}: ${parsed.error.issues[0]?.message ?? "not a feature"}` };
      const wanted = change.id?.trim();
      const id = wanted && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/.test(wanted) && !taken.has(wanted) ? wanted : freshId(taken);
      taken.add(id);
      const feature = { ...parsed.data, id, position: position++ };
      (options.everythingNeedsApproval ? approval : direct).push({ op: "add", feature });
      continue;
    }
    const id = change.id?.trim() ?? "";
    if (!known.has(id)) return { error: `${where}: there is no feature ${JSON.stringify(id)}` };
    if (change.op === "remove") {
      approval.push({ op: "remove", featureId: id, ...(change.reason ? { reason: change.reason.slice(0, 500) } : {}) });
      continue;
    }
    const patch = RunFeaturePatch.safeParse({
      ...(change.title ? { title: change.title } : {}),
      ...(change.category ? { category: change.category } : {}),
      ...(typeof change.priority === "number" ? { priority: change.priority } : {}),
      ...(change.requires ? { requires: change.requires } : {}),
    });
    const guarded = RunFeaturePatch.safeParse({
      ...(change.steps ? { steps: change.steps } : {}),
      ...(change.acceptance_commands || typeof change.acceptance_browser === "boolean"
        ? {
            acceptance: RunAcceptance.parse({
              commands: change.acceptance_commands ?? known.get(id)!.acceptance.commands,
              browser: change.acceptance_browser ?? known.get(id)!.acceptance.browser,
            }),
          }
        : {}),
    });
    if (!patch.success || !guarded.success) return { error: `${where}: ${(patch.error ?? guarded.error)?.issues[0]?.message ?? "not an edit"}` };
    if (Object.keys(patch.data).length > 0) (options.everythingNeedsApproval ? approval : direct).push({ op: "edit", featureId: id, patch: patch.data });
    if (Object.keys(guarded.data).length > 0) approval.push({ op: "edit", featureId: id, patch: guarded.data });
  }
  return { direct, approval };
}

/** A plan's open `- [ ]` checklist items as features, in order (e.g. `documentation/plan/plan14.md`). */
export function featuresFromChecklist(text: string, existing: readonly RunFeature[] = []): RunFeatureChange[] {
  const taken = new Set(existing.map((feature) => feature.id));
  let position = Math.max(-1, ...existing.map((feature) => feature.position)) + 1;
  const changes: RunFeatureChange[] = [];
  let heading = "";
  for (const line of text.split("\n")) {
    const title = /^#{1,6}\s+(.*\S)/.exec(line)?.[1];
    if (title) heading = title.replace(/[*_`]/g, "").slice(0, 200);
    const item = /^\s*[-*+]\s+\[ \]\s*(.*\S)/.exec(line)?.[1];
    if (!item) continue;
    const text = item.replace(/\s+/g, " ").trim();
    changes.push({
      op: "add",
      feature: {
        id: freshId(taken),
        title: text.slice(0, 200),
        category: "platform",
        priority: 2,
        steps: [...(text.length > 200 ? [text.slice(0, 500)] : []), ...(heading ? [`From the section "${heading}".`] : [])],
        acceptance: { commands: [], browser: false },
        requires: [],
        position: position++,
      },
    });
    if (changes.length >= 300) break;
  }
  return changes;
}

/** Tasks board cards as features: the title, the description's lines as steps, the card's priority (1 urgent .. 4 low). */
export function featuresFromTasks(
  tasks: readonly { title: string; description: string; priority: number }[],
  existing: readonly RunFeature[] = [],
): RunFeatureChange[] {
  const taken = new Set(existing.map((feature) => feature.id));
  let position = Math.max(-1, ...existing.map((feature) => feature.position)) + 1;
  return tasks.slice(0, 300).map((task) => ({
    op: "add" as const,
    feature: {
      id: freshId(taken),
      title: task.title.slice(0, 200) || "Untitled task",
      category: "platform" as const,
      // A card with no priority (0) goes with the normal ones.
      priority: task.priority > 0 ? Math.min(task.priority, 9) : 2,
      steps: task.description
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(0, 30)
        .map((line) => line.slice(0, 500)),
      acceptance: { commands: [], browser: false },
      requires: [],
      position: position++,
    },
  }));
}

/** Features by status, for `run_status` and the session start. */
export function countByStatus(features: readonly RunFeature[]): Record<RunFeatureStatus, number> {
  const counts: Record<RunFeatureStatus, number> = { open: 0, in_progress: 0, submitted: 0, passing: 0, failing: 0, needs_person: 0 };
  for (const feature of features) counts[feature.status]++;
  return counts;
}
