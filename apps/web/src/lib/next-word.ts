/**
 * The next word, guessed from what this person has asked before: the word
 * that most often followed the last two, or the last one. Counts in memory,
 * no model and no request; it says nothing unless the past is clear.
 */

import { sentencesOf, skippedRanges } from "./writing-ranges";

const STORAGE_PREFIX = "ucch:recent-prompts:";
const KEPT = 500;
const KEPT_CHARS = 200_000;
const PROMPT_CHARS = 1_000;

type Counts = Map<string, number>;

export interface WordModel {
  words: Counts;
  /** What followed a word, and what followed two (joined by a space). */
  after: Map<string, Counts>;
}

/** A prompt as it is kept: its words, with code, links, paths and names of things cut out. */
export function learnable(prompt: string): string {
  let out = "";
  let at = 0;
  for (const range of skippedRanges(prompt).sort((a, b) => a.from - b.from)) {
    if (range.from < at) {
      at = Math.max(at, range.to);
      continue;
    }
    out += `${prompt.slice(at, range.from)}\n`;
    at = range.to;
  }
  return (out + prompt.slice(at)).replace(/[^\S\n]+/g, " ").replace(/ ?\n[ \n]*/g, "\n").trim().slice(0, PROMPT_CHARS);
}

const WORD = /\p{L}[\p{L}'’-]*/gu;

function bump(counts: Counts, word: string): void {
  counts.set(word, (counts.get(word) ?? 0) + 1);
}

function follow(model: WordModel, before: string, word: string): void {
  let counts = model.after.get(before);
  if (!counts) model.after.set(before, (counts = new Map()));
  bump(counts, word);
}

/** From prompts already through `learnable`; the same one twice counts once. */
export function buildWordModel(prompts: Iterable<string>): WordModel {
  const model: WordModel = { words: new Map(), after: new Map() };
  for (const prompt of new Set(prompts)) {
    for (const { text } of sentencesOf(prompt)) {
      for (const clause of text.split(/[,;:()"]+/)) {
        const words = (clause.match(WORD) ?? []).map((word) => word.toLowerCase());
        words.forEach((word, i) => {
          bump(model.words, word);
          if (i > 0) follow(model, words[i - 1]!, word);
          if (i > 1) follow(model, `${words[i - 2]} ${words[i - 1]}`, word);
        });
      }
    }
  }
  return model;
}

/** The commonest word, if it was seen `least` times and is `share` of the rest. */
function clear(counts: Counts | undefined, least: number, share: number, prefix = ""): string | null {
  let best: string | null = null;
  let most = 0;
  let total = 0;
  for (const [word, count] of counts ?? []) {
    if (!word.startsWith(prefix) || word === prefix) continue;
    total += count;
    if (count > most) [best, most] = [word, count];
  }
  return best && most >= least && most / total >= share ? best : null;
}

function following(model: WordModel, before: readonly string[], prefix = ""): string | null {
  const [one, two] = [before.at(-1), before.at(-2)];
  if (!one) return null;
  return (
    (two ? clear(model.after.get(`${two} ${one}`), 2, 0.34, prefix) : null) ??
    clear(model.after.get(one), prefix ? 2 : 3, prefix ? 0.34 : 0.25, prefix)
  );
}

/** What Tab would add at the end of `text`, with the space before it if it needs one; "" for nothing. */
export function guessWord(model: WordModel, text: string): string {
  const clause = /[^\n.!?,;:()"]*$/.exec(text)![0];
  const words = clause.match(WORD) ?? [];
  if (!words.length || !clause.trimEnd().endsWith(words.at(-1)!)) return "";
  const lower = words.map((word) => word.toLowerCase());
  if (/\s$/.test(clause)) return following(model, lower) ?? "";

  // Nothing after code or a name the words were cut from.
  if (!new RegExp(`(?:^|\\s)${words.at(-1)}$`, "u").test(clause)) return "";
  const typing = lower.at(-1)!;
  if ((model.words.get(typing) ?? 0) >= 2) {
    const next = following(model, lower);
    if (next) return ` ${next}`;
  }
  if (typing.length < 2) return "";
  const whole = following(model, lower.slice(0, -1), typing) ?? (typing.length > 2 ? clear(model.words, 2, 0.5, typing) : null);
  return whole ? whole.slice(typing.length) : "";
}

export function readRecentPrompts(userId: string): string[] {
  try {
    const value: unknown = JSON.parse(globalThis.localStorage?.getItem(STORAGE_PREFIX + userId) ?? "[]");
    return Array.isArray(value) ? value.filter((prompt): prompt is string => typeof prompt === "string") : [];
  } catch {
    return [];
  }
}

/** Adds one, newest last, dropping the oldest past the limits. */
export function withRecentPrompt(prompts: readonly string[], prompt: string): string[] {
  const kept = learnable(prompt);
  if (!kept) return [...prompts];
  const next = [...prompts.filter((known) => known !== kept), kept].slice(-KEPT);
  let chars = next.reduce((sum, text) => sum + text.length, 0);
  while (chars > KEPT_CHARS) chars -= next.shift()!.length;
  return next;
}

export function rememberPrompt(userId: string, prompt: string): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_PREFIX + userId, JSON.stringify(withRecentPrompt(readRecentPrompts(userId), prompt)));
  } catch {
    /* storage full or closed: this one is not learned from */
  }
}
