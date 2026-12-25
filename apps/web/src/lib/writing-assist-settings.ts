/**
 * Which writing help the project chat's composer gives, and the words the
 * reader told it to leave alone.
 *
 * Per-browser preferences, like the chat view mode: kept in `localStorage`,
 * announced on the document when they change, and every access guarded.
 */

import * as React from "react";

export interface WritingAssistSettings {
  /** Red underlines: this browser's checker, then the session's model. */
  grammar: boolean;
  /** The next word, from past prompts. */
  nextWord: boolean;
  /** What may be asked next, from the session's model. */
  nextPrompt: boolean;
}

export const DEFAULT_WRITING_ASSIST: WritingAssistSettings = { grammar: true, nextWord: true, nextPrompt: true };
const WRITING_ASSIST_STORAGE_KEY = "ucch:writing-assist";
const IGNORED_WORDS_STORAGE_KEY = "ucch:writing-ignored";
const EVENT = "ucch:writing-assist";
const IGNORED_MAX = 1_000;

/** Each switch as stored, on where it was never set. */
export function parseWritingAssist(raw: string | null | undefined): WritingAssistSettings {
  try {
    const value = JSON.parse(raw ?? "null") as Partial<Record<keyof WritingAssistSettings, unknown>> | null;
    return {
      grammar: value?.grammar !== false,
      nextWord: value?.nextWord !== false,
      nextPrompt: value?.nextPrompt !== false,
    };
  } catch {
    return DEFAULT_WRITING_ASSIST;
  }
}

function read(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    globalThis.localStorage?.setItem(key, value);
  } catch {
    /* not remembered, still applied in this tab */
  }
}

export function readWritingAssist(): WritingAssistSettings {
  return parseWritingAssist(read(WRITING_ASSIST_STORAGE_KEY));
}

export function writeWritingAssist(value: WritingAssistSettings): void {
  write(WRITING_ASSIST_STORAGE_KEY, JSON.stringify(value));
  globalThis.document?.dispatchEvent(new CustomEvent(EVENT, { detail: value }));
}

export function watchWritingAssist(listener: (value: WritingAssistSettings) => void): () => void {
  const doc = globalThis.document;
  if (!doc) return () => {};
  const onLocal = (event: Event) => listener((event as CustomEvent<WritingAssistSettings>).detail);
  const onStorage = (event: StorageEvent) => {
    if (event.key === WRITING_ASSIST_STORAGE_KEY) listener(parseWritingAssist(event.newValue));
  };
  doc.addEventListener(EVENT, onLocal);
  globalThis.addEventListener?.("storage", onStorage);
  return () => {
    doc.removeEventListener(EVENT, onLocal);
    globalThis.removeEventListener?.("storage", onStorage);
  };
}

const OFF: WritingAssistSettings = { grammar: false, nextWord: false, nextPrompt: false };

/** Off until the browser's own choice is read, so nothing asks before it is known. */
export function useWritingAssistSettings(): WritingAssistSettings {
  const [value, setValue] = React.useState(OFF);
  React.useEffect(() => {
    setValue(readWritingAssist());
    return watchWritingAssist(setValue);
  }, []);
  return value;
}

/** Lower case, oldest first. */
export function readIgnoredWords(): string[] {
  try {
    const value: unknown = JSON.parse(read(IGNORED_WORDS_STORAGE_KEY) ?? "[]");
    return Array.isArray(value) ? value.filter((word): word is string => typeof word === "string") : [];
  } catch {
    return [];
  }
}

export function ignoreWord(word: string): string[] {
  const key = word.toLowerCase();
  const next = [...readIgnoredWords().filter((known) => known !== key), key].slice(-IGNORED_MAX);
  write(IGNORED_WORDS_STORAGE_KEY, JSON.stringify(next));
  return next;
}
