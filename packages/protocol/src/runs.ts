import { z } from "zod";

/**
 * Runs (plan15 L1, L2): a goal with a budget that outlives any one turn,
 * CLI session or server process, measured against a feature list only the
 * harness and the evaluator mark passing.
 *
 * The shapes the events, the commands, the `runs` and `run_features`
 * tables and the `run_*` tools share. Kept apart from `events.ts` so the
 * tool package and the web can take them without the whole event union.
 */

/** `planning` until the person approves the first feature list; `waiting` names its reason. */
export const RunStatus = z.enum(["planning", "running", "waiting", "paused", "done", "failed", "stopped"]);
export type RunStatus = z.infer<typeof RunStatus>;

/** The statuses a run is still alive in: at most one such run per thread. */
export const ACTIVE_RUN_STATUSES = ["planning", "running", "waiting", "paused"] as const satisfies readonly RunStatus[];

/**
 * Why a run waits. `question`: a card or a feature-list approval is open for
 * the person. `limit`, `cpu`, `restart`: it carries on by itself at
 * `resumeAt` or when the server has room. `budget`, `no_progress`,
 * `needs_person`: it waits for the person to extend, steer or settle it.
 */
export const RunWaitReason = z.enum(["question", "limit", "cpu", "restart", "budget", "no_progress", "needs_person"]);
export type RunWaitReason = z.infer<typeof RunWaitReason>;

/** How a session starts after the last: keep the CLI session, start a new one, or reset past half the compaction line. */
export const RunContextPolicy = z.enum(["compact", "reset", "auto"]);
export type RunContextPolicy = z.infer<typeof RunContextPolicy>;

/** When the evaluator runs (plan15 L5): per feature, once at the end, or both. */
export const RunEvaluate = z.enum(["per_feature", "end", "both"]);
export type RunEvaluate = z.infer<typeof RunEvaluate>;

/** `maxUsd` null: no money cap beyond the person's own (no project spend cap exists yet). */
export const RunBudget = z.object({
  maxHours: z.number().positive().max(24 * 14),
  maxUsd: z.number().positive().max(100_000).nullable(),
  maxSessions: z.number().int().positive().max(1_000),
});
export type RunBudget = z.infer<typeof RunBudget>;

export const DEFAULT_RUN_BUDGET: RunBudget = { maxHours: 4, maxUsd: null, maxSessions: 40 };

/** What a run has used: wall time inside its sessions, cost of their turns, sessions started. */
export const RunSpent = z.object({
  seconds: z.number().nonnegative(),
  costUsd: z.number().nonnegative(),
  sessions: z.number().int().nonnegative(),
});
export type RunSpent = z.infer<typeof RunSpent>;

export const ZERO_RUN_SPENT: RunSpent = { seconds: 0, costUsd: 0, sessions: 0 };

export const RunFeatureCategory = z.enum(["ui", "api", "infra", "docs", "platform"]);
export type RunFeatureCategory = z.infer<typeof RunFeatureCategory>;

/**
 * `submitted` waits for the evaluator; only the harness or the evaluator
 * sets `passing`, and `failing` is a verdict the generator works on next.
 */
export const RunFeatureStatus = z.enum(["open", "in_progress", "submitted", "passing", "failing", "needs_person"]);
export type RunFeatureStatus = z.infer<typeof RunFeatureStatus>;

/**
 * How a feature is shown to be done: shell commands that must all exit 0,
 * and whether the evaluator must also check it in a browser.
 */
export const RunAcceptance = z.object({
  commands: z.array(z.string().trim().min(1).max(2_000)).max(10).default([]),
  browser: z.boolean().default(false),
});
export type RunAcceptance = z.infer<typeof RunAcceptance>;

/** Capabilities a feature can need that some machines lack: a node of the project must report one to try it. */
export const RunCapability = z.string().trim().min(1).max(40);

/** Who marked a feature passing, against which checkpoint, and how. */
export const RunEvidence = z.object({
  by: z.string().max(80),
  at: z.string(),
  checkpoint: z.string().max(80).nullable(),
  verdictId: z.string().max(80).optional(),
  /** The acceptance commands that ran and how each ended. */
  commands: z.array(z.object({ command: z.string().max(2_000), exitCode: z.number().int() })).max(10).optional(),
});
export type RunEvidence = z.infer<typeof RunEvidence>;

export const RunFeatureNote = z.object({
  at: z.string(),
  by: z.enum(["agent", "harness", "evaluator", "person"]),
  text: z.string().max(4_000),
});
export type RunFeatureNote = z.infer<typeof RunFeatureNote>;

export const RunFeatureId = z.string().trim().min(1).max(40).regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/, "letters, digits, dots, dashes and underscores");

/** A feature as the agent proposes it: everything but what the harness keeps. */
export const RunFeatureInput = z.object({
  id: RunFeatureId.optional(),
  title: z.string().trim().min(1).max(200),
  category: RunFeatureCategory.default("platform"),
  priority: z.number().int().min(0).max(9).default(2),
  steps: z.array(z.string().trim().min(1).max(500)).max(30).default([]),
  acceptance: RunAcceptance.default({}),
  requires: z.array(RunCapability).max(10).default([]),
});
export type RunFeatureInput = z.input<typeof RunFeatureInput>;

/** One row of `run_features`, and one entry of `features.json`. */
export const RunFeature = z.object({
  id: RunFeatureId,
  title: z.string().max(200),
  category: RunFeatureCategory,
  priority: z.number().int().min(0).max(9),
  steps: z.array(z.string().max(500)).max(30),
  acceptance: RunAcceptance,
  requires: z.array(RunCapability).max(10),
  status: RunFeatureStatus,
  attempts: z.number().int().nonnegative(),
  evidence: RunEvidence.nullable(),
  notes: z.array(RunFeatureNote).max(50),
  /** The checkpoint a claim started from: the evaluator's diff base. */
  claimCheckpoint: z.string().max(80).nullable(),
  /** Order in the list, for features of the same priority. */
  position: z.number().int().nonnegative(),
});
export type RunFeature = z.infer<typeof RunFeature>;

/** What a feature edit may change. Steps and acceptance need the person's approval. */
export const RunFeaturePatch = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  category: RunFeatureCategory.optional(),
  priority: z.number().int().min(0).max(9).optional(),
  steps: z.array(z.string().trim().min(1).max(500)).max(30).optional(),
  acceptance: RunAcceptance.optional(),
  requires: z.array(RunCapability).max(10).optional(),
});
export type RunFeaturePatch = z.infer<typeof RunFeaturePatch>;

/** One change to the list. `add` carries a full feature with its id already given. */
export const RunFeatureChange = z.discriminatedUnion("op", [
  z.object({ op: z.literal("add"), feature: RunFeature.omit({ status: true, attempts: true, evidence: true, notes: true, claimCheckpoint: true }) }),
  z.object({ op: z.literal("edit"), featureId: RunFeatureId, patch: RunFeaturePatch }),
  z.object({ op: z.literal("remove"), featureId: RunFeatureId, reason: z.string().max(500).optional() }),
]);
export type RunFeatureChange = z.infer<typeof RunFeatureChange>;

/** Where a proposal came from. */
export const RunProposalSource = z.enum(["planner", "agent", "plan", "tasks", "person"]);
export type RunProposalSource = z.infer<typeof RunProposalSource>;

/** A proposal waiting for the person (`runs.pending_proposals`): the approval diff card. */
export const RunProposal = z.object({
  proposalId: z.string().uuid(),
  source: RunProposalSource,
  changes: z.array(RunFeatureChange).max(300),
  at: z.string(),
});
export type RunProposal = z.infer<typeof RunProposal>;

/** Where the first feature list may be imported from, besides the planner. */
export const RunImport = z.object({
  /** A Markdown file in the project whose `- [ ]` items become features (e.g. `documentation/plan/plan14.md`). */
  planFile: z.string().trim().min(1).max(500).optional(),
  /** Tasks board cards, by id; their titles and descriptions become features. */
  taskIds: z.array(z.string().uuid()).max(200).optional(),
});
export type RunImport = z.infer<typeof RunImport>;

/** How a session ended, as `run.session_ended` records it. */
export const RunSessionOutcome = z.enum(["completed", "stopped", "failed", "interrupted"]);
export type RunSessionOutcome = z.infer<typeof RunSessionOutcome>;

/** The agent tools of the `runs` group (`packages/agent/src/registry.ts`, the OMP bridge). None sets `passing`. */
export const RUN_TOOL_NAMES = [
  "run_status",
  "run_feature_claim",
  "run_feature_submit",
  "run_feature_note",
  "run_feature_block",
  "run_features_propose",
] as const;
export type RunToolName = (typeof RUN_TOOL_NAMES)[number];

export const isRunTool = (name: string): name is RunToolName => (RUN_TOOL_NAMES as readonly string[]).includes(name);

/** The folder a run's harness-written files live in, relative to the worktree. */
export const runDir = (runId: string): string => `.agent/runs/${runId}`;
/** The read-only rendering of `run_features`. */
export const runFeaturesFile = (runId: string): string => `${runDir(runId)}/features.json`;
/** The hidden ref a session's checkpoint is kept under. */
export const runCheckpointRef = (runId: string, index: number): string => `refs/ucch/runs/${runId}/${index}`;

/** The note a turn gets when it edited `features.json` and the harness put it back. */
export const FEATURES_FILE_NOTE = "features.json is written by the harness; use run_feature_* tools.";

/** Capabilities the main server is assumed not to have unless a node of the project reports them. */
export const SPECIAL_CAPABILITIES = ["windows", "gpu", "signing"] as const;
