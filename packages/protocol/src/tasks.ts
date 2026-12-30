/**
 * What the server and the web app agree on about tasks.
 *
 * A task belongs to the person who wrote it, not to a workspace. It starts
 * as an idea in their Inbox, where it is planned: given a workspace, a
 * project, a plan and an assignee. Planned, it is worked on -- by a person,
 * who opens a session from the card, or by an AI agent, which codes and then
 * verifies on its schedule -- and a person marks it Done.
 */

export const TASK_TITLE_MAX = 200;
export const TASK_DESCRIPTION_MAX = 20_000;
export const TASK_REFERENCES_MAX = 20;
export const TASK_FEEDBACK_MAX = 10_000;
/** Labels on one task, and the longest one. */
export const TASK_LABELS_MAX = 20;
export const TASK_LABEL_MAX = 40;

/** Where a task is in its life, Inbox to Done. */
export const TASK_STAGES = ["inbox", "planned", "in_progress", "in_review", "done", "canceled"] as const;
export type TaskStage = (typeof TASK_STAGES)[number];

/** The Planned board's columns, left to right. */
export const BOARD_STAGES = ["planned", "in_progress", "in_review", "done"] as const satisfies readonly TaskStage[];

export const TASK_STAGE_LABELS: Record<TaskStage, string> = {
  inbox: "Inbox",
  planned: "Planned",
  in_progress: "In progress",
  in_review: "In review",
  done: "Done",
  canceled: "Canceled",
};

/**
 * What is happening to a task now. `waiting` is an agent's task held back by
 * its schedule or by the harness's usage; `needs_input` is a failed
 * verification waiting for the person to say why; `failed` is a run that
 * errored and waits for a retry.
 */
export const TASK_STATUSES = ["idle", "waiting", "running", "needs_input", "failed"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** Linear's scale: 0 none, 1 urgent, 2 high, 3 medium, 4 low. */
export const TASK_PRIORITIES = [0, 1, 2, 3, 4] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];
export const TASK_PRIORITY_LABELS: Record<TaskPriority, string> = {
  0: "No priority",
  1: "Urgent",
  2: "High",
  3: "Medium",
  4: "Low",
};

export type TaskReference =
  | { kind: "url"; url: string }
  | { kind: "file"; path: string }
  | { kind: "upload"; uploadId: string; name: string };

/** Something the verifier found unmet, at a place in the code (OM7.9). */
export interface TaskFinding {
  file: string;
  line: number | null;
  note: string;
}

export interface TaskVerification {
  passed: boolean;
  reason: string;
  at: string;
  /** The thread the verifier worked in. */
  threadId?: string | null;
  /** What OMP's verifier cited, file and line; absent from any other verifier. */
  findings?: TaskFinding[];
}

/**
 * A verification as one text: its reason, then each finding on a line of
 * its own. What a failed round tells the next one (the card's feedback).
 */
export function verificationText(verification: Pick<TaskVerification, "reason" | "findings">): string {
  const findings = verification.findings ?? [];
  if (findings.length === 0) return verification.reason;
  const lines = findings.map((f) => `- ${f.file}${f.line ? `:${f.line}` : ""}: ${f.note}`);
  return [verification.reason, ...lines].filter(Boolean).join("\n");
}

/** One failed round: what the verifier said, and what the person answered. */
export interface TaskFeedback {
  reason: string;
  answer: string;
  at: string;
}

export type TaskAgentProvider = "native" | "claude" | "codex" | "omp";

/** Who does the work: a person, or an AI agent on a harness and model. */
export type TaskAssignee =
  | { kind: "user"; userId: string }
  | { kind: "agent"; provider: TaskAgentProvider; model: string | null; effort?: string | null };


/**
 * When an agent may start a planned task. Every kind also waits while any of
 * the harness's usage windows is at or above `TASK_AUTO_RUN_USAGE_LIMIT`.
 * `window` is `days` (0 Sunday to 6) between `from` and `to` (`HH:MM`) in
 * `timezone`; a `to` at or before `from` runs past midnight.
 */
export type TaskRunSchedule =
  | { kind: "now" }
  | { kind: "at"; at: string }
  | { kind: "when_available" }
  | { kind: "window"; days: number[]; from: string; to: string; timezone: string };

/** An agent's task is held while any usage window of its harness is at or above this. */
export const TASK_AUTO_RUN_USAGE_LIMIT = 80;

export interface TaskPlace {
  id: string;
  hash: string;
  name: string;
}

export interface TaskPerson {
  id: string;
  name: string | null;
  login: string | null;
  avatarUrl: string | null;
}

export interface Task {
  id: string;
  title: string;
  /** The plan: what to do and the context needed to do it. */
  description: string;
  references: TaskReference[];
  /** Free-form tags, as the person typed them; at most `TASK_LABELS_MAX`. */
  labels: string[];
  /** A calendar day, `YYYY-MM-DD`, or null. */
  dueDate: string | null;
  stage: TaskStage;
  status: TaskStatus;
  position: number;
  priority: TaskPriority;
  workspace: TaskPlace | null;
  project: TaskPlace | null;
  createdBy: string;
  assignee: TaskAssignee | null;
  /** The person assigned, with their name, when the assignee is a person. */
  assigneeUser: TaskPerson | null;
  /** Who put an agent on it: their subscription pays for its turns. */
  assignedBy: string | null;
  runSchedule: TaskRunSchedule | null;
  /** Why a waiting task has not started yet, in words. */
  waitingReason: string | null;
  nextCheckAt: string | null;
  /** The AI's draft plan, when one was asked for. */
  research: string | null;
  verification: TaskVerification | null;
  feedback: TaskFeedback[];
  threadId: string | null;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

/** The earlier name, from when a task belonged to one project's board. */
export type ProjectTask = Task;

/** The four things an Inbox idea needs before it can be Planned. */
export const READINESS_FIELDS = ["workspace", "project", "plan", "assignee"] as const;
export type ReadinessField = (typeof READINESS_FIELDS)[number];

type ReadinessInput = Pick<Task, "description" | "assignee" | "runSchedule"> & {
  workspace: unknown | null;
  project: unknown | null;
};

/**
 * What a task still lacks before it can be Planned, in `READINESS_FIELDS`
 * order; empty when it is ready. The one rule behind the list row's hint,
 * the panel's checklist, the Mark as planned button and the server's
 * refusal. An agent with no schedule yet is an assignee not finished.
 */
export function getMissingForPlanned(task: ReadinessInput): ReadinessField[] {
  const missing: ReadinessField[] = [];
  if (!task.workspace) missing.push("workspace");
  if (!task.project) missing.push("project");
  if (!task.description.trim()) missing.push("plan");
  // A null model is the harness's own default.
  if (!task.assignee || (task.assignee.kind === "agent" && !task.runSchedule)) missing.push("assignee");
  return missing;
}

/** `getMissingForPlanned` in words, for messages: "when to run" for an agent with no schedule. */
export function taskReadiness(task: ReadinessInput): string[] {
  return getMissingForPlanned(task).map((field) =>
    field === "assignee" && task.assignee?.kind === "agent" ? "when to run" : field,
  );
}

/**
 * A plan as an agent is given it: its `@path` tags as the paths they are.
 * The plan editor writes Markdown, where `my_file[id].ts` becomes
 * `my\_file\[id\].ts`.
 */
export function planForAgent(plan: string): string {
  return plan.trim().replace(/(?<=^|[\s(])@\S+/g, (tag) => tag.replace(/\\([!-/:-@[-`{-~])/g, "$1"));
}

/** A schedule in a few words, for a card. */
export function describeSchedule(schedule: TaskRunSchedule | null): string {
  if (!schedule) return "No schedule";
  switch (schedule.kind) {
    case "now":
      return "Run now";
    case "when_available":
      return "When usage allows";
    case "at":
      return `At ${new Date(schedule.at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}`;
    case "window": {
      const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
      const days = [...schedule.days].sort().map((d) => names[d]).join(", ");
      return `${days || "No days"} ${schedule.from}–${schedule.to} (${schedule.timezone})`;
    }
  }
}
