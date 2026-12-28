import type {
  DomainEvent,
  RunBudget,
  RunFeature,
  RunFeatureChange,
  RunProposal,
  RunSpent,
  RunStatus,
  RunWaitReason,
} from "@ucch/protocol";
import { formatResume } from "./resume-time";

// `DEFAULT_RUN_BUDGET` and `ZERO_RUN_SPENT` live in the zod module, which the
// browser imports types from only (`@ucch/protocol/plain`'s rule).
const DEFAULT_RUN_BUDGET: RunBudget = { maxHours: 4, maxUsd: null, maxSessions: 40 };
const ZERO_RUN_SPENT: RunSpent = { seconds: 0, costUsd: 0, sessions: 0 };

/**
 * A thread's runs (plan15 L1, L2), folded from its event stream the way
 * `apps/server/src/runs/projection.ts` folds them into `runs` and
 * `run_features`: the card above the composer reads this, never a table.
 *
 * The stream is the store's durable rows in sequence order. Older turns
 * arrive later (`ThreadStore.backfill`) and are merged in before the newer
 * ones, so folding again from the start gives the same answer as the server.
 * The window is capped, so a long run's `run.started` may never be heard:
 * the run is still drawn from what is, with `partial` set and its goal
 * unknown.
 */
export interface RunView {
  runId: string;
  /** The person's words; null when `run.started` is outside the window. */
  goal: string | null;
  status: RunStatus;
  waitReason: RunWaitReason | null;
  resumeAt: string | null;
  waitDetail: string | null;
  budget: RunBudget;
  spent: RunSpent;
  /** The newest session's index; 0 before the first. */
  sessionIndex: number;
  /** A session is under way: its time counts against the budget as it goes. */
  sessionOpen: boolean;
  sessionStartedAt: string | null;
  /** By priority, then position. */
  features: RunFeature[];
  /** Proposals waiting for the person, oldest first. */
  pendingProposals: RunProposal[];
  summary: string | null;
  /** The stream did not start at `run.started`: counts and the list may be short. */
  partial: boolean;
}

const LIVE: readonly RunStatus[] = ["planning", "running", "waiting", "paused"];

export const isLiveRun = (run: RunView | null | undefined): run is RunView => Boolean(run && LIVE.includes(run.status));

type RunEvent = Extract<DomainEvent, { type: `run.${string}` }>;

const isRunEvent = (event: DomainEvent): event is RunEvent => event.type.startsWith("run.");

/** Every run the thread's events speak of, in the order each was first heard. */
export function deriveRuns(rows: readonly { event: DomainEvent }[]): RunView[] {
  const runs = new Map<string, RunView & { byId: Map<string, RunFeature> }>();
  const get = (event: RunEvent) => {
    let run = runs.get(event.runId);
    if (!run) {
      run = {
        runId: event.runId,
        goal: null,
        // Heard mid-run: running is the likeliest, and the next event corrects it.
        status: "running",
        waitReason: null,
        resumeAt: null,
        waitDetail: null,
        budget: DEFAULT_RUN_BUDGET,
        spent: ZERO_RUN_SPENT,
        sessionIndex: 0,
        sessionOpen: false,
        sessionStartedAt: null,
        features: [],
        pendingProposals: [],
        summary: null,
        partial: event.type !== "run.started",
        byId: new Map(),
      };
      runs.set(event.runId, run);
    }
    return run;
  };
  const clearWait = (run: RunView) => {
    run.waitReason = null;
    run.resumeAt = null;
    run.waitDetail = null;
  };
  const leavePlanning = (run: RunView & { byId: Map<string, RunFeature> }) => {
    if (run.status === "planning" && run.byId.size > 0) run.status = "running";
  };

  for (const { event } of rows) {
    if (!isRunEvent(event)) continue;
    const run = get(event);
    const live = LIVE.includes(run.status);
    switch (event.type) {
      case "run.started":
        run.goal = event.goal;
        run.budget = event.budget;
        run.status = "planning";
        run.partial = false;
        break;
      case "run.session_started":
        if (event.index <= run.sessionIndex || !["planning", "running", "waiting"].includes(run.status)) break;
        run.sessionIndex = event.index;
        run.sessionOpen = true;
        run.sessionStartedAt = event.at;
        if (run.status !== "planning") run.status = "running";
        clearWait(run);
        break;
      case "run.session_ended":
        if (event.index !== run.sessionIndex && run.sessionIndex !== 0) break;
        run.sessionIndex = Math.max(run.sessionIndex, event.index);
        run.sessionOpen = false;
        run.spent = event.spent;
        break;
      case "run.waiting":
        if (!["planning", "running", "waiting"].includes(run.status)) break;
        run.status = "waiting";
        run.waitReason = event.reason;
        run.resumeAt = event.resumeAt ?? null;
        run.waitDetail = event.detail ?? null;
        break;
      case "run.resumed":
        if (run.status !== "waiting" && run.status !== "paused") break;
        run.status = run.byId.size > 0 ? "running" : "planning";
        clearWait(run);
        break;
      case "run.paused":
        if (!live) break;
        run.status = "paused";
        clearWait(run);
        break;
      case "run.budget_extended":
        if (live) run.budget = event.budget;
        break;
      case "run.finished":
        if (!live) break;
        run.status = event.status;
        run.summary = event.summary;
        run.sessionOpen = false;
        clearWait(run);
        break;
      case "run.features_proposed":
        if (event.needsApproval) {
          if (!run.pendingProposals.some((p) => p.proposalId === event.proposalId)) {
            run.pendingProposals.push({ proposalId: event.proposalId, source: event.source, changes: event.changes, at: event.at });
          }
          break;
        }
        applyChanges(run.byId, event.changes);
        leavePlanning(run);
        break;
      case "run.features_decided":
        run.pendingProposals = run.pendingProposals.filter((p) => p.proposalId !== event.proposalId);
        if (!event.approved) break;
        applyChanges(run.byId, event.changes);
        leavePlanning(run);
        break;
      case "run.feature_changed":
        run.byId.set(event.feature.id, event.feature);
        break;
      case "run.features_restored":
        break;
    }
  }

  return [...runs.values()].map(({ byId, ...run }) => ({
    ...run,
    features: [...byId.values()].sort((a, b) => a.priority - b.priority || a.position - b.position),
  }));
}

/** The run the card is about: the thread's live one, else none. At most one run per thread is live. */
export function currentRun(runs: readonly RunView[]): RunView | null {
  return runs.findLast((run) => isLiveRun(run)) ?? null;
}

/** As the projection applies them: an add whose id exists changes nothing. */
function applyChanges(byId: Map<string, RunFeature>, changes: readonly RunFeatureChange[]): void {
  for (const change of changes) {
    if (change.op === "add") {
      if (byId.has(change.feature.id)) continue;
      byId.set(change.feature.id, { ...change.feature, status: "open", attempts: 0, evidence: null, notes: [], claimCheckpoint: null });
    } else if (change.op === "edit") {
      const feature = byId.get(change.featureId);
      if (!feature) continue;
      const patch = Object.fromEntries(Object.entries(change.patch).filter(([, value]) => value !== undefined));
      byId.set(change.featureId, { ...feature, ...patch });
    } else byId.delete(change.featureId);
  }
}

/** One line of the approval diff card. */
export interface ProposalLine {
  op: "add" | "edit" | "remove";
  featureId: string;
  title: string;
  /** For an add, its steps; for an edit, what changes; for a removal, why. */
  details: string[];
}

const PATCH_FIELDS: Record<string, string> = {
  title: "title",
  category: "category",
  priority: "priority",
  steps: "steps",
  acceptance: "acceptance",
  requires: "requirements",
};

/** A proposal as the card lists it: adds, then edits, then removals, each named by its title. */
export function proposalLines(run: RunView, proposal: RunProposal): ProposalLine[] {
  const titleOf = (id: string) => run.features.find((feature) => feature.id === id)?.title ?? id;
  const lines = proposal.changes.map((change): ProposalLine => {
    if (change.op === "add") {
      const { feature } = change;
      return { op: "add", featureId: feature.id, title: feature.title, details: feature.steps };
    }
    if (change.op === "edit") {
      const { patch } = change;
      const details = Object.entries(patch)
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => {
          if (key === "title") return `title → ${String(value)}`;
          if (key === "steps") return `steps → ${(value as string[]).join("; ") || "none"}`;
          if (key === "acceptance") {
            const acceptance = value as { commands?: string[]; browser?: boolean };
            const parts = [...(acceptance.commands ?? []), ...(acceptance.browser ? ["checked in a browser"] : [])];
            return `acceptance → ${parts.join("; ") || "none"}`;
          }
          if (key === "requires") return `requirements → ${(value as string[]).join(", ") || "none"}`;
          return `${PATCH_FIELDS[key] ?? key} → ${String(value)}`;
        });
      return { op: "edit", featureId: change.featureId, title: titleOf(change.featureId), details };
    }
    return { op: "remove", featureId: change.featureId, title: titleOf(change.featureId), details: change.reason ? [change.reason] : [] };
  });
  const order = { add: 0, edit: 1, remove: 2 } as const;
  return lines.sort((a, b) => order[a.op] - order[b.op]);
}

/** Features passing out of all of them. */
export function featureCounts(run: RunView): { passing: number; total: number; needsPerson: number } {
  let passing = 0;
  let needsPerson = 0;
  for (const feature of run.features) {
    if (feature.status === "passing") passing++;
    else if (feature.status === "needs_person") needsPerson++;
  }
  return { passing, total: run.features.length, needsPerson };
}

/**
 * The features only the person can settle, for the one card that lists them
 * all: shown when the run waits for them, or when nothing else is left.
 */
export function needsPersonFeatures(run: RunView): RunFeature[] {
  const waiting = run.features.filter((feature) => feature.status === "needs_person");
  if (waiting.length === 0) return [];
  const onlyThese = run.features.every((feature) => feature.status === "passing" || feature.status === "needs_person");
  return onlyThese || (run.status === "waiting" && run.waitReason === "needs_person") ? waiting : [];
}

/** Wall time used, the open session's included: the driver sums session times. */
export function spentSeconds(run: RunView, now: number): number {
  const open = run.sessionOpen && run.sessionStartedAt ? Math.max(0, (now - Date.parse(run.sessionStartedAt)) / 1000) : 0;
  return run.spent.seconds + open;
}

/** "1 h 05 min", "12 min", "<1 min". */
export function formatDuration(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  if (minutes < 1) return "<1 min";
  const hours = Math.floor(minutes / 60);
  if (hours === 0) return `${minutes} min`;
  return `${hours} h ${String(minutes % 60).padStart(2, "0")} min`;
}

/** "4 h", "1.5 h". */
export function formatHours(hours: number): string {
  return `${Number.isInteger(hours) ? hours : hours.toFixed(1)} h`;
}

export function formatUsd(usd: number): string {
  return `$${usd < 10 ? usd.toFixed(2) : usd.toFixed(0)}`;
}

const STATUS_LABEL: Record<RunStatus, string> = {
  planning: "Planning the feature list",
  running: "Running",
  waiting: "Waiting",
  paused: "Paused",
  done: "Done",
  failed: "Failed",
  stopped: "Stopped",
};

const WAIT_LABEL: Record<RunWaitReason, string> = {
  question: "waiting for your answer",
  limit: "waiting for the usage limit to reset",
  cpu: "waiting for room on the server",
  restart: "waiting for the server to restart",
  provider: "waiting for the AI provider to respond",
  budget: "the budget is spent",
  no_progress: "the last sessions made no progress",
  needs_person: "the features left need you",
};

/** The run's state in a few words: "Waiting: the budget is spent". */
export function describeRunState(run: RunView): string {
  if (run.status === "waiting" && run.waitReason) {
    const label = WAIT_LABEL[run.waitReason];
    return label.startsWith("waiting") ? `W${label.slice(1)}` : `${STATUS_LABEL.waiting}: ${label}`;
  }
  if (run.status === "running" && run.sessionIndex > 0) return `Running session ${run.sessionIndex}`;
  return STATUS_LABEL[run.status];
}

/**
 * One line in the transcript for a run event the chat would otherwise drop,
 * or null for those it draws in other ways (or not at all): the session's
 * own message stands for its start, and feature moves show on the card.
 */
export function describeRunEvent(event: DomainEvent): string | null {
  if (!isRunEvent(event)) return null;
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  switch (event.type) {
    case "run.started":
      return `Run started: ${firstLine(event.goal)}`;
    case "run.session_ended":
      return `Run session ${event.index} ${event.outcome === "completed" ? "ended" : event.outcome} — ${plural(event.featuresPassed, "feature")} passing`;
    case "run.waiting": {
      const label = WAIT_LABEL[event.reason];
      const head = label.startsWith("waiting") ? `Run ${label}` : `Run waits: ${label}`;
      return event.resumeAt ? `${head}, until ${formatResume(event.resumeAt)}` : head;
    }
    case "run.resumed":
      return "Run resumed";
    case "run.paused":
      return "Run paused";
    case "run.budget_extended":
      return `Run budget extended to ${formatHours(event.budget.maxHours)}, ${event.budget.maxUsd === null ? "no money cap" : formatUsd(event.budget.maxUsd)}, ${plural(event.budget.maxSessions, "session")}`;
    case "run.finished":
      return `Run ${event.status === "done" ? "done" : event.status}${event.summary ? `: ${firstLine(event.summary)}` : ""}`;
    case "run.features_proposed":
      return event.needsApproval ? `Run feature list: ${plural(event.changes.length, "change")} to approve` : null;
    case "run.features_decided":
      return `Run feature list ${event.approved ? "approved" : "declined"}`;
    case "run.feature_changed":
      return event.change === "passed" || event.change === "blocked" || event.change === "failed"
        ? `Feature ${event.change === "blocked" ? "needs you" : event.change}: ${event.feature.title}`
        : null;
    case "run.features_restored":
      return event.note;
    case "run.session_started":
      return null;
  }
}

function firstLine(text: string): string {
  const line = text.trim().split("\n", 1)[0] ?? "";
  return line.length > 140 ? `${line.slice(0, 139)}…` : line;
}

/**
 * One line for an evaluator's verdict or a person's override of one (plan15
 * L5), or null for anything else. Its start draws nothing: the evaluator's
 * own subagent card stands for that.
 */
export function describeEvaluationEvent(event: DomainEvent): string | null {
  switch (event.type) {
    case "agent.evaluation_recorded": {
      const what = event.scope === "end" ? `the end-of-run check${event.featureId ? ` of ${event.featureId}` : ""}`
        : event.scope === "contract" ? `the contract${event.featureId ? ` for ${event.featureId}` : ""}`
        : event.featureId ?? "a feature";
      if (event.scope === "contract" && event.verdict === "pass") return `Evaluator ${event.contract ?? "approved"} ${what}`;
      if (event.verdict === "none") return `Evaluator gave no verdict on ${what}`;
      const head = `Evaluator ${event.verdict === "pass" ? "passed" : "failed"} ${what}`;
      return event.verdict === "fail" && event.repro ? `${head}: ${firstLine(event.repro)}` : head;
    }
    case "agent.evaluation_overridden":
      return `You overrode the evaluator's ${event.verdict} on ${event.featureId}: now ${event.to === "needs_person" ? "needs you" : event.to}`;
    default:
      return null;
  }
}
