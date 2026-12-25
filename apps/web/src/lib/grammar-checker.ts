/**
 * The spelling and grammar checker that runs in the browser: Harper, in a
 * web worker, English only. About 7.5 MB on the wire, so it is fetched the
 * first time a composer is used and never on a phone or a metered line.
 */

import type { Lint } from "harper.js";
import type { SentenceMarks, WritingMark } from "./writing-ranges";

/** Kinds that are taste, or that nobody minds in a message to an agent. */
const LEFT_ALONE = new Set(["Capitalization", "Style", "Formatting", "Punctuation", "Readability", "Enhancement"]);

/** What a coding prompt says that no dictionary has. */
const KNOWN_WORDS = (
  "pnpm npm npx typecheck typechecks ui ux env envs navbar textbox dockerfile postgres sqlite redis nginx vite vitest turbopack nextjs laravel astro " +
  "claude codex openrouter gemini tsx jsx mdx sso codemirror repro todo todos ok pls thx refactor autocomplete debounce monorepo subagent subagents " +
  "worktree worktrees plaintext favicon popover tooltip config configs auth async middleware webhook webhooks tailwind ucch"
).split(" ");

/** `color` for `colour`: American spelling is not a mistake. */
export function isAmericanSpelling(word: string, british: readonly string[]): boolean {
  const lower = word.toLowerCase();
  return british.some((spelling) => {
    const other = spelling.toLowerCase();
    return [
      other.replace("our", "or"),
      other.replace(/tre(s|d)?$/, "ter$1"),
      other.replace("grey", "gray"),
      other.replace("ogue", "og"),
      other.replace("ys", "yz"),
      other.replace("is", "iz"),
      other.replace("ence", "ense"),
      other.replace(/ll(ed|ing|er|ation)$/, "l$1"),
    ].some((american) => american !== other && american === lower);
  });
}

const squeezed = (word: string) => word.toLowerCase().replace(/(.)\1+/g, "$1");

/** `button` before `baton` for `buton`: a letter not doubled is the likelier slip. */
export function rankSuggestions(wrong: string, suggestions: readonly string[]): string[] {
  const same = (s: string) => squeezed(s) === squeezed(wrong);
  return [...new Set([...suggestions.filter(same), ...suggestions])];
}

/** SuggestionKind.InsertAfter; the enum itself would pull the package in. */
const INSERT_AFTER = 2;

function markOf(lint: Lint, sentence: string): WritingMark | null {
  if (LEFT_ALONE.has(lint.lint_kind())) return null;
  const span = lint.span();
  // UTF-16 offsets, as a textarea's are: an emoji counts two.
  const [from, to] = [span.start, span.end];
  const wrong = sentence.slice(from, to);
  const offered = lint.suggestions().map((s) => (s.kind() === INSERT_AFTER ? wrong + s.get_replacement_text() : s.get_replacement_text()));
  const suggestions = rankSuggestions(wrong, offered.filter((s) => s.toLowerCase() !== wrong.toLowerCase()));
  if (!wrong || !suggestions.length || isAmericanSpelling(wrong, offered)) return null;
  return { from, to, wrong, suggestions: suggestions.slice(0, 3), reason: lint.message().replaceAll("`", ""), source: "browser" };
}

export type SentenceChecker = (sentence: string) => Promise<SentenceMarks>;

function wanted(): boolean {
  const connection = (navigator as { connection?: { saveData?: boolean } }).connection;
  const phone = matchMedia("(pointer: coarse) and (max-width: 820px)").matches;
  return !connection?.saveData && !phone;
}

let checker: Promise<SentenceChecker | null> | null = null;

/** The one checker of this tab; null where it is not wanted or will not start. */
export function loadGrammarChecker(): Promise<SentenceChecker | null> {
  if (!wanted()) return Promise.resolve(null);
  checker ??= start().catch((error: unknown) => {
    console.warn("the browser's grammar checker did not start", error);
    return null;
  });
  return checker;
}

async function start(): Promise<SentenceChecker> {
  const [{ WorkerLinter, Dialect, createBinaryModuleFromUrl }, { slimBinary }] = await Promise.all([import("harper.js"), import("harper.js/slimBinary")]);
  // The bundler's address is relative to the page, which the worker (a blob) cannot read.
  const binary = createBinaryModuleFromUrl(new URL(slimBinary.url, location.href).href, "slim");
  const linter = new WorkerLinter({ binary, dialect: Dialect.British });
  // `buton` is "button" misspelled, not "but on" run together.
  await linter.setLintConfig({ ...(await linter.getDefaultLintConfig()), SplitWords: false });
  await linter.importWords(KNOWN_WORDS);
  return async (sentence) => {
    const lints = await linter.lint(sentence, { language: "plaintext" });
    return lints.flatMap((lint) => {
      const mark = markOf(lint, sentence);
      lint.free();
      return mark ? [mark] : [];
    });
  };
}
