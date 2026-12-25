"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import { loadGrammarChecker } from "@/lib/grammar-checker";
import { buildWordModel, guessWord, learnable, readRecentPrompts, rememberPrompt } from "@/lib/next-word";
import {
  locateFix,
  looksMalay,
  moveMarks,
  resolveMarks,
  sentencesOf,
  wordCount,
  type MarkSource,
  type SentenceMarks,
  type WritingMark,
} from "@/lib/writing-ranges";
import { ignoreWord, readIgnoredWords, useWritingAssistSettings } from "@/lib/writing-assist-settings";

const BROWSER_PAUSE_MS = 300;
const AI_PAUSE_MS = 2_000;
/** After a refusal or a failure the model is left alone for a while. */
const AI_REST_MS = 60_000;
const AI_MIN_WORDS = 3;
const AI_MAX_SENTENCES = 20;
const AI_MAX_CHARS = 4_000;
/** A session flicked past asks for nothing. */
const GUESS_DELAY_MS = 1_000;
const CACHED = 2_000;

/** Answers by sentence, shared by the tab's sessions: the same words are checked once. */
const answers: Record<MarkSource, Map<string, SentenceMarks>> = { browser: new Map(), ai: new Map() };
const guesses = new Map<string, Promise<string | null>>();

function keep<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > CACHED) map.delete(map.keys().next().value!);
}

async function post(path: string, body: unknown): Promise<unknown> {
  const response = await fetch(path, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${response.status}`);
  return response.json();
}

function guessAfter(threadId: string, turn: string): Promise<string | null> {
  const key = `${threadId}:${turn}`;
  let guess = guesses.get(key);
  if (!guess) {
    guess = post(`/api/threads/${threadId}/next-prompt`, { turn }).then(
      (body) => (body as { text: string | null }).text,
      () => null,
    );
    keep(guesses, key, guess);
  }
  return guess;
}

/** True once the model has been asked about these; throws when it could not answer. */
async function askModel(threadId: string, sentences: string[]): Promise<void> {
  const body = (await post(`/api/threads/${threadId}/check-text`, { sentences })) as {
    checked: boolean;
    fixes: { sentence: number; wrong: string; suggestion: string; reason: string }[];
  };
  if (!body.checked) throw new Error("not checked");
  sentences.forEach((sentence, i) =>
    keep(answers.ai, sentence, body.fixes.filter((fix) => fix.sentence === i).flatMap((fix) => locateFix(sentence, fix))),
  );
}

export interface OpenMark {
  mark: WritingMark;
  left: number;
  bottom: number;
}

/**
 * The project chat's writing help over a plain textarea: red underlines,
 * the next word, and what may be asked next. What it shows is drawn by
 * `WritingLayer`; nothing reaches the (shared) draft until it is accepted.
 */
export function useWritingAssist({
  threadId,
  userId,
  draft,
  onReplace,
  box,
  prompts,
  turn,
  quiet,
}: {
  threadId: string | null;
  userId: string | null;
  draft: string;
  /** Sets the draft where the browser will not type into the box itself. */
  onReplace: (text: string) => void;
  box: RefObject<HTMLTextAreaElement | null>;
  /** This session's own prompts, learned from beside the kept ones. */
  prompts: readonly string[];
  /** The finished turn to guess after; null while there is none. */
  turn: string | null;
  /** Something else has the keys, or the box says something already. */
  quiet: boolean;
}) {
  const settings = useWritingAssistSettings();
  const layerRef = useRef<HTMLDivElement | null>(null);
  /** The draft as this person last typed it: recalled, dictated and synced text is not. */
  const [typed, setTyped] = useState<string | null>(null);
  const [focused, setFocused] = useState(false);
  const [used, setUsed] = useState(false);
  const [composing, setComposing] = useState(false);
  const [caret, setCaret] = useState<number | null>(null);
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion((v) => v + 1), []);
  const [ignored, setIgnored] = useState<ReadonlySet<string>>(new Set());
  const [open, setOpen] = useState<OpenMark | null>(null);
  /** The suggestion Escape hid: a draft, or a turn. */
  const [dismissed, setDismissed] = useState<string | null>(null);

  useEffect(() => setIgnored(new Set(readIgnoredWords())), []);
  useEffect(() => setOpen(null), [draft]);

  const mine = typed === draft && draft !== "";
  const command = draft.startsWith("/");

  // The browser's checker.
  useEffect(() => {
    if (!settings.grammar || !used || !draft.trim() || command) return;
    let live = true;
    const timer = setTimeout(async () => {
      const check = await loadGrammarChecker();
      if (!check) return;
      for (const { text } of sentencesOf(draft)) {
        if (!live) return;
        if (answers.browser.has(text)) continue;
        keep(answers.browser, text, looksMalay(text) ? [] : await check(text).catch(() => []));
      }
      if (live) refresh();
    }, BROWSER_PAUSE_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [settings.grammar, used, draft, command, refresh]);

  // The model, once the typing rests: only sentences it has not seen.
  const asking = useRef(false);
  const restUntil = useRef(0);
  useEffect(() => {
    if (!settings.grammar || !threadId || !mine || command) return;
    const timer = setTimeout(() => {
      if (asking.current) return;
      const sentences: string[] = [];
      let chars = 0;
      for (const { text } of sentencesOf(draft)) {
        if (answers.ai.has(text) || sentences.includes(text) || wordCount(text) < AI_MIN_WORDS) continue;
        if (sentences.length === AI_MAX_SENTENCES || chars + text.length > AI_MAX_CHARS) continue;
        sentences.push(text);
        chars += text.length;
      }
      if (!sentences.length) return;
      asking.current = true;
      askModel(threadId, sentences)
        .catch(() => {
          restUntil.current = Date.now() + AI_REST_MS;
        })
        .finally(() => {
          asking.current = false;
          refresh();
        });
    }, Math.max(AI_PAUSE_MS, restUntil.current - Date.now()));
    return () => clearTimeout(timer);
    // `version`: what was typed while an answer was on its way is asked about after it.
  }, [settings.grammar, threadId, mine, command, draft, version, refresh]);

  const standing = useRef<{ text: string; marks: WritingMark[] }>({ text: "", marks: [] });
  const marks = useMemo(() => {
    void version;
    if (!settings.grammar || command) return [];
    const moved = moveMarks(standing.current.marks, standing.current.text, draft);
    return resolveMarks(draft, (source, sentence) => answers[source].get(sentence), moved, ignored);
  }, [settings.grammar, command, draft, version, ignored]);
  useLayoutEffect(() => {
    standing.current = { text: draft, marks };
  }, [draft, marks]);
  // The word still being typed is not wrong yet.
  const shown = useMemo(
    () => (focused && caret === draft.length ? marks.filter((mark) => mark.to !== caret) : marks),
    [marks, focused, caret, draft],
  );

  // The next word.
  const [recent, setRecent] = useState<readonly string[]>([]);
  useEffect(() => {
    if (used && userId) setRecent(readRecentPrompts(userId));
  }, [used, userId, prompts]);
  const model = useMemo(
    () => (settings.nextWord && used ? buildWordModel([...recent, ...prompts.map(learnable)]) : null),
    [settings.nextWord, used, recent, prompts],
  );
  const atEnd = focused && !composing && caret === draft.length;
  const word = model && mine && atEnd && !quiet && !command && dismissed !== draft ? guessWord(model, draft) : "";

  // What may be asked next.
  const [guess, setGuess] = useState<{ turn: string; text: string } | null>(null);
  const blank = draft === "";
  useEffect(() => {
    if (!settings.nextPrompt || !threadId || !turn || !blank || quiet) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = () => {
      clearTimeout(timer);
      if (document.visibilityState !== "visible") return;
      timer = setTimeout(async () => {
        const text = await guessAfter(threadId, turn);
        if (live && text) setGuess({ turn, text });
      }, GUESS_DELAY_MS);
    };
    ask();
    document.addEventListener("visibilitychange", ask);
    return () => {
      live = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", ask);
    };
  }, [settings.nextPrompt, threadId, turn, blank, quiet]);
  const prompt =
    settings.nextPrompt && blank && !quiet && !composing && turn && guess?.turn === turn && dismissed !== turn ? guess.text : "";

  /** Types into the box as the person would, so Ctrl+Z takes it back. */
  const type = useCallback(
    (from: number, to: number, text: string) => {
      const el = box.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      el.setSelectionRange(from, to);
      const done = text ? document.execCommand("insertText", false, text) : document.execCommand("delete");
      if (!done) onReplace(el.value.slice(0, from) + text + el.value.slice(to));
    },
    [box, onReplace],
  );

  const fix = useCallback(
    (mark: WritingMark, suggestion = mark.suggestions[0]) => {
      setOpen(null);
      if (suggestion === undefined || box.current?.value.slice(mark.from, mark.to) !== mark.wrong) return;
      // Taking a word out takes one of the spaces around it too.
      const extra = suggestion === "" && box.current.value[mark.to] === " " ? 1 : 0;
      type(mark.from, mark.to + extra, suggestion);
    },
    [box, type],
  );

  const ignore = useCallback((mark: WritingMark) => {
    setOpen(null);
    setIgnored(new Set(ignoreWord(mark.wrong)));
  }, []);

  const accept = useCallback(() => {
    const text = prompt || word;
    if (text) type(draft.length, draft.length, text);
  }, [prompt, word, type, draft]);

  /** True when the key was the writing help's. */
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (e.nativeEvent.isComposing) return false;
    if (e.key === "Tab" && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && (prompt || word)) {
      e.preventDefault();
      accept();
      return true;
    }
    if (e.key === "Escape" && (open || prompt || word)) {
      e.preventDefault();
      setOpen(null);
      if (prompt || word) setDismissed(prompt ? turn : draft);
      return true;
    }
    if (e.key === "Enter" && e.altKey) {
      const at = e.currentTarget.selectionStart;
      const mark = marks.find((m) => m.from <= at && at <= m.to);
      if (!mark) return false;
      e.preventDefault();
      fix(mark);
      return true;
    }
    return false;
  };

  /** The mark under the pointer: the layer is behind the box and gets no events. */
  const markAt = (x: number, y: number): OpenMark | null => {
    const layer = layerRef.current;
    if (!layer) return null;
    for (const el of layer.querySelectorAll<HTMLElement>("[data-mark]")) {
      for (const rect of el.getClientRects()) {
        if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) continue;
        const mark = shown[Number(el.dataset.mark)];
        const frame = layer.getBoundingClientRect();
        return mark ? { mark, left: Math.max(0, Math.min(rect.left - frame.left, frame.width - 240)), bottom: frame.bottom - rect.top + 4 } : null;
      }
    }
    return null;
  };
  const closing = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** Leaves time to reach the popover, which sits above the word. */
  const closeSoon = () => {
    clearTimeout(closing.current);
    closing.current = setTimeout(() => setOpen(null), 250);
  };
  const stay = () => clearTimeout(closing.current);
  useEffect(() => () => clearTimeout(closing.current), []);
  const pointer = useRef("mouse");

  const syncCaret = () => {
    const el = box.current;
    setCaret(el && el.selectionStart === el.selectionEnd ? el.selectionStart : null);
  };
  useEffect(() => {
    const el = box.current;
    if (el) setCaret(el.selectionStart === el.selectionEnd ? el.selectionStart : null);
  }, [box, draft]);

  const learns = settings.nextWord ? userId : null;
  /** A message went out: the next word learns from it. */
  const onSent = useCallback(
    (text: string) => {
      if (learns) rememberPrompt(learns, text);
    },
    [learns],
  );

  return {
    onKeyDown,
    onSent,
    /** The next prompt is showing, in the placeholder's place. */
    guessing: prompt !== "",
    onTyped: setTyped,
    onSelect: syncCaret,
    onBlur: () => {
      setFocused(false);
      closeSoon();
    },
    boxProps: {
      ...(settings.grammar ? { spellCheck: false } : {}),
      onFocus: () => {
        setFocused(true);
        setUsed(true);
      },
      onCompositionStart: () => setComposing(true),
      onCompositionEnd: () => setComposing(false),
      onPointerDown: (e: PointerEvent) => {
        pointer.current = e.pointerType;
      },
      onPointerMove: (e: PointerEvent) => {
        if (e.pointerType !== "mouse" || !shown.length) return;
        const at = e.buttons ? null : markAt(e.clientX, e.clientY);
        e.currentTarget.classList.toggle("cursor-pointer", at !== null);
        if (!at) {
          if (open) closeSoon();
          return;
        }
        stay();
        if (open?.mark !== at.mark) setOpen(at);
      },
      onPointerLeave: () => {
        if (open) closeSoon();
      },
      onClick: (e: { clientX: number; clientY: number }) => {
        const el = box.current;
        if (!el || el.selectionStart !== el.selectionEnd) return;
        const at = markAt(e.clientX, e.clientY);
        if (!at) setOpen(null);
        else if (pointer.current === "mouse") fix(at.mark);
        else setOpen(at);
      },
    },
    layer: { layerRef, text: draft, marks: shown, word, prompt, open, onFix: fix, onIgnore: ignore, onAccept: accept, onStay: stay, onLeave: closeSoon },
  };
}
