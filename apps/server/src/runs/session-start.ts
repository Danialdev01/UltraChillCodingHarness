import type { Executor } from "@ucch/agent";
import {
  needsContract,
  PROJECT_COMMANDS_FILE,
  ProjectCommandsFile,
  runContractFile,
  RUN_TOOL_NAMES,
  type RunBudget,
  type RunFeature,
  type RunFeatureStatus,
  type RunSpent,
} from "@ucch/protocol";

/**
 * The first message of every run session (plan15 L1), written by the
 * harness rather than left to `.agent/index.md`: the goal and the budget
 * left, where the state is, the smoke test first, and one feature only.
 * Anthropic's harnesses found one feature per session is what keeps an
 * agent from declaring the whole job done early.
 */

export interface SessionStart {
  runId: string;
  goal: string;
  index: number;
  budget: RunBudget;
  spent: RunSpent;
  /** The first session, or one with no list yet: it plans rather than builds. */
  planning: boolean;
  featuresFile: string;
  progressFile: string;
  gitLog: string | null;
  smoke: { command: string; cwd: string } | null;
  /** The feature this session is for. */
  feature: RunFeature | null;
  counts: Record<RunFeatureStatus, number>;
  /** The last session edited `features.json`, and the harness put it back. */
  restored?: boolean;
}

/** The project's smoke command: the first `.agent/commands.json` entry marked `"smoke": true`. */
export async function smokeCommand(executor: Executor): Promise<{ command: string; cwd: string } | null> {
  try {
    const parsed = ProjectCommandsFile.safeParse(JSON.parse(await executor.readFile(PROJECT_COMMANDS_FILE)));
    const smoke = parsed.success ? parsed.data.commands.find((command) => command.smoke) : undefined;
    return smoke ? { command: smoke.command, cwd: smoke.cwd || "." } : null;
  } catch {
    return null;
  }
}

/** `git log --oneline -20`, or null where there is no history to show. */
export async function recentCommits(executor: Executor): Promise<string | null> {
  try {
    const result = await executor.exec(["git", "log", "--oneline", "-20"], { timeoutMs: 15_000 });
    return result.exitCode === 0 && result.stdout.trim() ? result.stdout.trim() : null;
  } catch {
    return null;
  }
}

export function budgetLeft(budget: RunBudget, spent: RunSpent): string {
  const seconds = Math.max(0, budget.maxHours * 3600 - spent.seconds);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const parts = [`${hours} h ${minutes} min`, `${Math.max(0, budget.maxSessions - spent.sessions)} sessions`];
  if (budget.maxUsd !== null) parts.push(`$${Math.max(0, budget.maxUsd - spent.costUsd).toFixed(2)}`);
  return parts.join(", ");
}

const quote = (text: string) => JSON.stringify(text);

/** The note that marks a feature's contract as agreed with the evaluator (plan15 L5c): it is reviewed once. */
export const CONTRACT_NOTE = "Contract agreed with the evaluator";

/** A feature whose contract the evaluator already approved or amended. */
export function contractAgreed(feature: Pick<RunFeature, "notes">): boolean {
  return feature.notes.some((note) => note.by === "evaluator" && note.text.startsWith(CONTRACT_NOTE));
}

export function sessionStartMessage(input: SessionStart): string {
  const lines: string[] = [];
  lines.push(`You are in session ${input.index} of a run (id ${input.runId}). The harness starts each session and decides whether another follows.`);
  lines.push("", "Goal, in the person's words:", input.goal.trim(), "", `Budget left: ${budgetLeft(input.budget, { ...input.spent, sessions: input.index - 1 })}.`);

  lines.push("", "Read first:");
  lines.push(`- ${input.featuresFile}: the feature list. The harness writes it; never edit it -- use the ${RUN_TOOL_NAMES.join(", ")} tools.`);
  lines.push(`- ${input.progressFile}: your progress notes for this session's thread. Keep it current.`);
  lines.push(input.gitLog ? `- Recent commits (git log --oneline -20):\n${input.gitLog.split("\n").map((line) => `    ${line}`).join("\n")}` : "- There are no commits to show yet.");
  if (input.restored) lines.push("", "Note: the last session edited features.json; the harness put it back. features.json is written by the harness; use run_feature_* tools.");

  if (input.smoke) {
    lines.push("", `Smoke test: run \`${input.smoke.command}\`${input.smoke.cwd !== "." ? ` in ${input.smoke.cwd}` : ""} before anything else. If it fails, fixing it is this session's first job.`);
  }

  if (input.planning) {
    lines.push(
      "",
      "This is the planning session. Do not build anything yet.",
      "Expand the goal into features: each small enough for one session, with a title, a category (ui, api, infra, docs or platform), a priority (1 first .. 9 last), the steps that show it works, and acceptance commands that exit 0 only when it is done (set acceptance_browser when it must be checked in a browser). Name any capability it needs that a plain Linux server lacks (windows, gpu, signing) in requires.",
      "Then call run_features_propose once with the whole list, and end your turn. The person approves the list before the next session starts.",
    );
    return lines.join("\n");
  }

  const { counts } = input;
  lines.push("", `Features: ${counts.passing} passing, ${counts.open + counts.in_progress + counts.failing} to do, ${counts.submitted} waiting for the evaluator, ${counts.needs_person} waiting for the person.`);
  const feature = input.feature;
  if (!feature) {
    lines.push("", "No feature is open for you. Call run_status, check that the work holds together, and end your turn.");
    return lines.join("\n");
  }
  lines.push("", `This session: ${feature.id} ${quote(feature.title)} only (priority ${feature.priority}, ${feature.category}${feature.status === "failing" ? `, attempt ${feature.attempts + 1}` : ""}).`);
  if (feature.steps.length) lines.push("Steps that show it works:", ...feature.steps.map((step, i) => `  ${i + 1}. ${step}`));
  if (feature.acceptance.commands.length) lines.push("Acceptance (the harness runs these; each must exit 0):", ...feature.acceptance.commands.map((command) => `  - ${command}`));
  if (feature.acceptance.browser) lines.push("The evaluator will also check it in a browser.");
  const verdict = feature.status === "failing" ? feature.notes.findLast((note) => note.by !== "agent") : undefined;
  if (verdict) lines.push("", "It failed its last evaluation:", verdict.text);
  // A contract before work (plan15 L5c), once per feature.
  const agreed = contractAgreed(feature);
  if (needsContract(feature) && !agreed) {
    lines.push(
      "",
      `Contract first: after claiming it, write ${runContractFile(input.runId, feature.id)} -- what done looks like and exactly how it will be tested (steps, commands, what a browser should show) -- and call run_feature_contract(${quote(feature.id)}) before writing any code. A separate evaluator approves or amends it once, then judges your work against it.`,
    );
  } else if (agreed) {
    lines.push("", `Its contract is agreed: ${runContractFile(input.runId, feature.id)}. Build to it; the evaluator judges against it.`);
  }
  lines.push(
    "",
    `Call run_status, then run_feature_claim(${quote(feature.id)}) before you start. When its acceptance passes, call run_feature_submit(${quote(feature.id)}, summary) and end your turn: the harness checks it and starts the next session. If it cannot be done here, call run_feature_block with what is missing. Leave the other features for their own sessions.`,
  );
  return lines.join("\n");
}
