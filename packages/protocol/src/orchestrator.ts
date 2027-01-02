/**
 * A project's Orchestrator (plan20): a read-only session that hands work to
 * staff sessions, ordinary sessions it starts. What the server, the bridge
 * and the native loop share about it.
 */

/**
 * `working`: no report yet. `reported`: said done, its turn has not ended.
 * `checking`: its checks run. `merging`: waits its turn to merge, or has
 * conflicts to settle. `merged`. `blocked`: stopped, or needs the person.
 */
export type StaffState = "working" | "reported" | "checking" | "merging" | "merged" | "blocked";

export interface StaffReport {
  /** What the session last said, once it did. */
  status?: "done" | "blocked";
  summary?: string;
  /** What it was expected to change, from `orchestrator_start`. */
  files?: string[];
  /** The person said to merge it without passing checks. */
  approved?: boolean;
  /** The files it was asked to settle a conflict in, until they are merged. */
  conflicts?: string[];
  /** Times its session was asked to settle a conflict. */
  conflictTries?: number;
  /** What the Orchestrator was last told, so a restart does not tell it twice. */
  told?: string;
  /** Why the work is not merged. */
  problem?: string;
}

/** Staff sessions at work at once in a project. */
export const MAX_WORKING_STAFF = 4;
/** Turns an Orchestrator takes by itself before it asks whether to go on. */
export const MAX_AUTOMATIC_TURNS = 40;
export const MAX_CONFLICT_TRIES = 2;
/** What a report carries into the Orchestrator's context. */
export const STAFF_SUMMARY_CHARS = 2_000;

export const ORCHESTRATOR_TOOLS = [
  "orchestrator_start",
  "orchestrator_sessions",
  "orchestrator_overlaps",
  "orchestrator_stop",
  "orchestrator_models",
  "orchestrator_tasks",
] as const;
export type OrchestratorTool = (typeof ORCHESTRATOR_TOOLS)[number];
export const STAFF_REPORT_TOOL = "staff_report";

export function isOrchestratorTool(name: string): boolean {
  return name === STAFF_REPORT_TOOL || (ORCHESTRATOR_TOOLS as readonly string[]).includes(name);
}

export const STAFF_SIZES = ["light", "standard", "deep"] as const;
export type StaffSize = (typeof STAFF_SIZES)[number];

/** Each tool's words, so Claude Code, Codex and the native loop are told the same. */
export const ORCHESTRATOR_TOOL_TEXT: Record<OrchestratorTool | typeof STAFF_REPORT_TOOL, string> = {
  orchestrator_start:
    "Start a staff session: a separate session with a folder and branch of its own that carries out one piece of work. The brief must stand alone; the session sees nothing of this chat. Leave model out to have one picked by size and by the quota left on the person's subscriptions. It reports back by itself: end your turn rather than wait.",
  orchestrator_sessions: "This project's sessions, yours and the person's: state, model, branch, and what waits on the person.",
  orchestrator_overlaps: "Files that more than one unmerged session of this project has changed.",
  orchestrator_stop: "Stop the turn a session of this project is running. Its work so far is kept.",
  orchestrator_models: "The harnesses and models that can run a session now, and how much of each plan is used.",
  orchestrator_tasks: "This project's open tasks from the person's Tasks board.",
  staff_report:
    "Report to the Orchestrator that gave you this work. Call it once, last, when the work is finished (done) or cannot go on (blocked). done means the work is complete and may be checked and merged.",
};

/** A project's line in the sidebar's Orchestrator tab. */
export interface OrchestratorRow {
  project: { id: string; hash: string; name: string; stack: string; /** Why it cannot have one. */ unavailable: string | null };
  /** Null until somebody opens it. */
  orchestrator: { id: string; hash: string; working: boolean; lastActivityAt: string } | null;
  /** Questions waiting, across the project's sessions. */
  waiting: number;
  staff: { id: string; hash: string; title: string; status: string; awaiting: boolean; state: StaffState | null; provider: string | null; lastActivityAt: string }[];
}
