/**
 * An Obsidian-style search query, parsed.
 *
 *   revenue target          both words, anywhere (prefix match on each)
 *   "yearly target"         the phrase
 *   -draft                  without the word
 *   tag:#finance  tag:finance   pages with the tag (or a nested one under it)
 *   path:Company/Finance    pages under a page of that title path
 *   title:roadmap           the word in the title
 *
 * Shared by the server, which turns it into SQL, and the web app, which
 * highlights the terms in results.
 */

export interface NoteQuery {
  /** Words every result has, in the title or the body. */
  words: string[];
  phrases: string[];
  /** Words or phrases no result has. */
  exclude: string[];
  tags: string[];
  /** Title paths, `/`-separated, lower-cased. */
  paths: string[];
  titleWords: string[];
}

export const NOTE_QUERY_MAX = 400;

export function parseNoteQuery(input: string): NoteQuery {
  const query: NoteQuery = { words: [], phrases: [], exclude: [], tags: [], paths: [], titleWords: [] };
  const text = input.slice(0, NOTE_QUERY_MAX);
  // A token: an optional `-`, an optional `field:`, then a quoted phrase or a bare run.
  const token = /(-)?(?:(tag|path|title|file):)?(?:"([^"]*)"?|(\S*))/gi;
  for (const match of text.matchAll(token)) {
    const negate = !!match[1];
    const field = match[2]?.toLowerCase();
    const quoted = match[3];
    const value = (quoted ?? match[4] ?? "").trim();
    if (!value) continue;
    if (field === "tag") {
      const tag = value.replace(/^#/, "").toLowerCase();
      if (tag) query.tags.push(tag);
    } else if (field === "path") {
      const path = value.split("/").map((part) => part.trim().toLowerCase()).filter(Boolean).join("/");
      if (path) query.paths.push(path);
    } else if (field === "title" || field === "file") {
      query.titleWords.push(...words(value));
    } else if (negate) {
      query.exclude.push(value.toLowerCase());
    } else if (quoted !== undefined) {
      query.phrases.push(value);
    } else if (value.startsWith("#") && value.length > 1) {
      // A bare `#tag` searches the tag, as in Obsidian.
      query.tags.push(value.slice(1).toLowerCase());
    } else {
      query.words.push(...words(value));
    }
  }
  return query;
}

/** Whether the query asks for anything at all. */
export function isEmptyNoteQuery(q: NoteQuery): boolean {
  return !q.words.length && !q.phrases.length && !q.tags.length && !q.paths.length && !q.titleWords.length;
}

/** The terms to highlight in a result: words, phrases and title words. */
export function highlightTerms(q: NoteQuery): string[] {
  return [...q.phrases, ...q.words, ...q.titleWords].filter((t) => t.length > 0);
}

/** Letters and digits only: what `to_tsquery` takes without choking. */
function words(text: string): string[] {
  return text
    .split(/[^\p{L}\p{N}_]+/u)
    .map((w) => w.toLowerCase())
    .filter(Boolean);
}
