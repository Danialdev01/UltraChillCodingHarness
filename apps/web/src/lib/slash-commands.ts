/**
 * The composer's `/` menu: which command is being typed, and what it could be.
 *
 * These are the app's own actions -- the buttons around the composer, reached
 * from the keyboard -- not the CLI's commands. They run in the browser and are
 * never sent to the agent; a `/word` that matches none of them is just text,
 * and sends as a message like any other.
 *
 * The person's skills are listed after them. Picking one only completes the
 * word: `/word …` is sent as written, and the server reads it.
 */
import { BUILTIN_SLASH_NAMES, type SkillAuditStatus } from "@ucch/protocol/plain";

export type SlashArg = "model" | "effort" | "harness" | "focus" | "target" | "question" | "goal";

export interface SlashCommand {
  name: string;
  description: string;
  /**
   * What the command chooses between, when it takes a value. `focus` is
   * free text; `target` is a harness to carry the work on in; `question`
   * is free text asked on the side (`/btw`); `goal` is a run's goal (`/run`).
   */
  takesArg?: SlashArg;
}

export const SLASH_COMMANDS: readonly SlashCommand[] = [
  { name: "model", description: "Choose the model", takesArg: "model" },
  { name: "effort", description: "Choose how hard the model thinks", takesArg: "effort" },
  { name: "harness", description: "Choose what runs the agent", takesArg: "harness" },
  // Sent, as a run's goal (plan15 L1), not as a message.
  { name: "run", description: "Keep going until done: start a run with this goal", takesArg: "goal" },
  { name: "plan", description: "Plan first: questions, then a plan to approve before anything changes" },
  { name: "research", description: "Turn research mode on or off" },
  { name: "documentation", description: "Turn documentation mode on or off" },
  { name: "design", description: "Turn Designer mode on or off: posters and pages on the Design board" },
  { name: "attach", description: "Attach files from your computer" },
  { name: "compact", description: "Fold older turns into a summary now", takesArg: "focus" },
  { name: "handoff", description: "Hand over: replace the context with a brief of the work so far", takesArg: "focus" },
  { name: "fresh", description: "Start the context afresh: the chat stays, the agent forgets it" },
  { name: "list", description: "List this project's planned tasks, the ones waiting to be started" },
  { name: "queue", description: "Run this project's planned tasks one after the other in this session, in the order you set" },
  { name: "settle", description: "Settle this session and start the next on the same harness and model" },
  // Unlike the rest it is sent: answered on the side, while the agent works or not.
  { name: "btw", description: "Ask a quick side question without interrupting the agent", takesArg: "question" },
  { name: "export-chat", description: "Download this chat as Markdown: every message, tool call, subagent and context reading" },
  { name: "continue", description: "Carry the work on in a new thread on another harness", takesArg: "target" },
  // These two become `@reviewer(` / `@council(` in the draft; no slash is sent.
  { name: "reviewer", description: "Have another model review the answer (@reviewer)" },
  { name: "council", description: "Ask several models to discuss it first (@council)" },
];

export interface Slash {
  /** The command word typed so far, without the slash. */
  name: string;
  /** What follows the first space, or null while the name is still being typed. */
  arg: string | null;
}

/**
 * The command the caret is in, if any.
 *
 * Only at the very start of the draft and on its first line: a slash later on
 * is a path or a fraction, and a menu opening over it would be in the way.
 */
export function slashAt(text: string, caret: number): Slash | null {
  if (!text.startsWith("/")) return null;
  const typed = text.slice(1, caret);
  if (caret < 1 || typed.includes("\n")) return null;
  const space = typed.indexOf(" ");
  if (space === -1) return { name: typed, arg: null };
  return { name: typed.slice(0, space), arg: typed.slice(space + 1) };
}

/** The items whose text contains `query`, the ones it starts first. */
export function matchOptions<T>(items: readonly T[], query: string, text: (item: T) => string): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...items];
  const starts: T[] = [];
  const contains: T[] = [];
  for (const item of items) {
    const at = text(item).toLowerCase().indexOf(q);
    if (at === 0) starts.push(item);
    else if (at > 0) contains.push(item);
  }
  return [...starts, ...contains];
}

export function matchCommands(commands: readonly SlashCommand[], query: string): SlashCommand[] {
  return matchOptions(commands, query, (command) => command.name);
}

export interface SkillCommand {
  /** What is typed after the slash: the trigger word, else the skill's name. */
  word: string;
  name: string;
  description: string;
}

/**
 * The skills a session may be given, as `/` commands. A built-in command
 * keeps its word, and a trigger wins over another skill's name, as
 * `matchSkillTriggers` reads them.
 */
export function skillCommands(
  skills: readonly { name: string; description: string; trigger: string | null; enabled: boolean; auditStatus: SkillAuditStatus }[],
): SkillCommand[] {
  const usable = skills.filter((s) => s.enabled && (s.auditStatus === "passed" || s.auditStatus === "approved"));
  const taken = new Set<string>(BUILTIN_SLASH_NAMES);
  const out: SkillCommand[] = [];
  for (const skill of [...usable.filter((s) => s.trigger), ...usable.filter((s) => !s.trigger)]) {
    const word = skill.trigger ?? skill.name;
    if (taken.has(word)) continue;
    taken.add(word);
    out.push({ word, name: skill.name, description: skill.description });
  }
  return out.sort((a, b) => a.word.localeCompare(b.word));
}

export function matchSkillCommands(commands: readonly SkillCommand[], query: string): SkillCommand[] {
  return matchOptions(commands, query, (command) => command.word);
}

/** `/btw <question>`: the question, or null when the draft is not one. */
export function asideQuestion(draft: string): string | null {
  const match = /^\/btw\s+(\S[\s\S]*)$/.exec(draft);
  return match ? match[1]!.trim() : null;
}

/** `/run <goal>`: the goal, or null when the draft is not one. */
export function runGoal(draft: string): string | null {
  const match = /^\/run\s+(\S[\s\S]*)$/.exec(draft);
  return match ? match[1]!.trim() : null;
}

/** Whether the draft is `/export-chat` and nothing else: run, never sent. */
export function isExportChat(draft: string): boolean {
  return isBareCommand(draft, "export-chat");
}

/** Whether the draft is `/{name}` and nothing else: a command that runs on Enter. */
export function isBareCommand(draft: string, name: string): boolean {
  return draft.trim() === `/${name}`;
}
