/**
 * The words and numbers on the line that says a turn is working.
 *
 * Pure, because the interesting parts are: a clock that has to read sensibly
 * at four seconds and at four hours, and a word that has to look random
 * without ever changing on a render it did not mean to.
 */

import type { ChatMessage, ToolPart } from "./chat-messages";
import { classifyTool } from "./tool-transcript";

/**
 * What the harness calls thinking.
 *
 * All gerunds so the line reads the same however it lands, and deliberately
 * unserious: this sits under a spinner for minutes at a time, and a rotating
 * word is what tells the reader at a glance that something is still moving.
 */
export const WORKING_WORDS: readonly string[] = [
  "Thinking",
  "Pondering",
  "Noodling",
  "Percolating",
  "Simmering",
  "Cogitating",
  "Puzzling",
  "Tinkering",
  "Brewing",
  "Conjuring",
  "Ruminating",
  "Mulling",
  "Scheming",
  "Wrangling",
  "Finagling",
  "Marinating",
  "Spelunking",
  "Untangling",
  "Whirring",
  "Deliberating",
  "Contemplating",
  "Rummaging",
  "Assembling",
  "Distilling",
  "Unpicking",
  "Chewing",
  "Plotting",
  "Reticulating",
];

/**
 * The word for a given turn at a given step.
 *
 * Indexed rather than drawn at random, so the same turn and step always give
 * the same word: a word picked inside a render would change on every keypress
 * elsewhere in the page, which reads as a glitch rather than as progress.
 * The turn id offsets the sequence so two turns in a row do not open on the
 * same word.
 */
export function workingWord(turnId: string, step: number): string {
  let seed = 0;
  for (const character of turnId) seed = (seed * 31 + character.charCodeAt(0)) % 100_000;
  const index = (seed + step) % WORKING_WORDS.length;
  return WORKING_WORDS[index]!;
}

/** What a turn is waiting for before its first output: its harness, then the model. Null once anything has come. */
export function openingWord(active: { chars: number; connected?: true; reportedTokens?: number }, begun: boolean): string | null {
  if (begun || active.chars > 0 || active.reportedTokens) return null;
  return active.connected ? "Thinking" : "Starting";
}

/** The end of a thought still being thought: its last few lines' worth, from a word's start. */
export function thoughtTail(text: string, max = 400): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  const tail = trimmed.slice(-max);
  const word = tail.search(/\s/);
  return tail.slice(word + 1).trimStart();
}

/** How long a word stays before the next one. */
export const WORD_INTERVAL_MS = 8_000;

/**
 * Elapsed time, in the units a person would say it.
 *
 * Seconds alone below a minute, then minutes and seconds, then hours and
 * minutes -- at which point the seconds are noise. Never negative: a clock
 * that ran backwards for a frame would be more alarming than the wait.
 */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total}s`;

  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m ${total % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * A token count, shortened.
 *
 * Its own rather than the dashboard's, because this one is an estimate and a
 * decimal past a thousand would claim a precision it does not have.
 */
export function formatTokens(tokens: number): string {
  if (tokens < 1000) return String(Math.max(0, Math.round(tokens)));
  const thousands = tokens / 1000;
  return `${thousands < 100 ? thousands.toFixed(1) : Math.round(thousands)}k`;
}

// --- What the turn is doing, and what it has done ------------------------

/**
 * The step a turn is on, said as a person would: "Running npm test",
 * "Editing task-panel.tsx". Null between steps -- the model deciding what
 * to do next -- where the rotating word stands in.
 *
 * Concrete beats clever while someone waits: seeing the work being done is
 * what makes a wait feel like progress rather than a stall, and a long
 * command that names itself reads as busy, not hung.
 */
export interface TurnStep {
  verb: string;
  /** The object of the verb, drawn in code type when `code` is set. */
  detail?: string;
  code?: boolean;
  /** When this step began, for its own clock; absent when unknown. */
  since?: number;
}

export function currentStep(message: ChatMessage | undefined): TurnStep | null {
  if (!message) return null;
  const running = [...message.parts]
    .reverse()
    .find((part): part is ToolPart => part.kind === "tool" && part.result === null && !part.orphan);
  if (running) return describeCall(running);
  const last = message.parts.at(-1);
  if (last?.kind === "text" && last.streaming && last.text.trim()) return { verb: "Writing the reply" };
  return null;
}

function describeCall(call: ToolPart): TurnStep {
  const since = call.startedAt !== undefined ? { since: call.startedAt } : {};
  const view = classifyTool(call);
  switch (view.kind) {
    case "shell":
      return { verb: "Running", detail: clip(firstLine(view.command), 60), code: true, ...since };
    case "edit":
    case "patch":
      return view.path ? { verb: "Editing", detail: baseName(view.path), ...since } : { verb: "Editing files", ...since };
    case "write":
      return { verb: "Writing", detail: baseName(view.path), ...since };
    case "delete":
      return { verb: "Deleting", detail: baseName(view.path), ...since };
    case "files":
      return view.changes.length === 1
        ? { verb: "Editing", detail: baseName(view.changes[0]!.path), ...since }
        : { verb: `Editing ${view.changes.length} files`, ...since };
    case "read": {
      const verb = READ_VERBS[view.verb] ?? "Reading";
      const detail = view.verb === "Read" || view.verb === "List" ? baseName(view.label) : clip(view.label, 48);
      return detail ? { verb, detail, ...since } : { verb, ...since };
    }
    case "todo":
      return { verb: "Updating the plan", ...since };
    case "widget":
      return { verb: "Drawing a widget", ...since };
    default:
      return { verb: "Using", detail: toolName(call.name), ...since };
  }
}

const READ_VERBS: Record<string, string> = {
  Read: "Reading",
  List: "Listing",
  Glob: "Finding",
  Grep: "Searching for",
  Search: "Searching the web for",
  Fetch: "Fetching",
};

/**
 * What the turn has done so far, as short counts: "3 files edited · 5
 * commands · 8 reads". Each finished step adds to it, so a long turn shows
 * its work piling up instead of only its clock.
 */
export function turnTally(message: ChatMessage | undefined): string[] {
  if (!message) return [];
  const edited = new Set<string>();
  const read = new Set<string>();
  let commands = 0;
  let searches = 0;
  for (const part of message.parts) {
    if (part.kind !== "tool" || part.orphan) continue;
    for (const diff of part.diffs ?? []) edited.add(diff.path);
    const view = classifyTool(part);
    switch (view.kind) {
      case "shell":
        commands++;
        break;
      case "edit":
      case "write":
      case "delete":
        edited.add(view.path);
        break;
      case "patch":
        if (!part.diffs?.length) edited.add(view.path ?? `patch:${part.id}`);
        break;
      case "files":
        for (const change of view.changes) edited.add(change.path);
        break;
      case "read":
        if (view.verb === "Read") read.add(view.label || part.id);
        else searches++;
        break;
    }
  }
  const out: string[] = [];
  if (edited.size) out.push(`${edited.size} ${edited.size === 1 ? "file" : "files"} edited`);
  if (commands) out.push(`${commands} ${commands === 1 ? "command" : "commands"}`);
  if (read.size) out.push(`${read.size} ${read.size === 1 ? "file" : "files"} read`);
  if (searches) out.push(`${searches} ${searches === 1 ? "search" : "searches"}`);
  return out;
}

/**
 * The next value of a counter easing toward `target`, a tick at a time: a
 * fifth of the gap, never less than one. A count that lands in chunks --
 * a whole tool call's arguments at once -- climbs instead of jumping, and a
 * steady stream reads as steady. Never runs backwards.
 */
export function easeToward(shown: number, target: number): number {
  if (target <= shown) return shown;
  return Math.min(target, shown + Math.max(1, Math.ceil((target - shown) / 5)));
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function baseName(path: string): string {
  return path.replace(/\/+$/, "").split("/").at(-1) ?? path;
}

/** `mcp__server__tool` as `tool`; anything else as it is. */
function toolName(name: string): string {
  return name.startsWith("mcp__") ? (name.split("__").at(-1) ?? name) : name;
}
