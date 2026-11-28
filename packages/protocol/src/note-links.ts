/**
 * The links and tags written in a note's body, read out of its ProseMirror
 * JSON. Shared by the server, which keeps them in `note_links` / `note_tags`
 * for the graph and backlinks, and the web app, which highlights tags.
 *
 * Two kinds of link: an inline `[[wiki link]]` (node `wikiLink`, which holds
 * the target's id once resolved and always the title it was written with),
 * and a page block (node `pageLink`, id only).
 */

import type { NoteDoc } from "./notes.js";

export interface NoteLinkRef {
  kind: "wiki" | "page";
  /** Null for a `[[link]]` to a title no page has yet. */
  targetId: string | null;
  /** The title as written; "" for a page block, which has only the id. */
  targetTitle: string;
}

export interface NoteOutline {
  links: NoteLinkRef[];
  /** Lower-cased, without the `#`, each once, in the order first seen. */
  tags: string[];
}

/**
 * A tag: `#` after a space or the line start, then letters, digits, `_`, `-`
 * or `/` (nested tags, `#finance/2026`), starting with a letter or `_` so
 * `#1` and colours like `#fff` in prose... still match `#fff`, which is fine:
 * Obsidian treats it as a tag too.
 */
export const TAG_PATTERN = /(^|[\s(])#([\p{L}_][\p{L}\p{N}_\-/]*)/gu;

/** The most links or tags one page contributes; a page past it is a list, not prose. */
const MAX_REFS = 500;

interface JsonNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  content?: unknown[];
  marks?: { type?: string }[];
}

export function noteOutline(doc: NoteDoc): NoteOutline {
  const links: NoteLinkRef[] = [];
  const seenLinks = new Set<string>();
  const tags: string[] = [];
  const seenTags = new Set<string>();

  const addLink = (link: NoteLinkRef) => {
    const key = `${link.kind}\0${link.targetId ?? ""}\0${link.targetId ? "" : link.targetTitle.toLowerCase()}`;
    if (seenLinks.has(key) || links.length >= MAX_REFS) return;
    seenLinks.add(key);
    links.push(link);
  };

  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    const n = node as JsonNode;
    if (n.type === "wikiLink") {
      const targetId = typeof n.attrs?.noteId === "string" && n.attrs.noteId ? n.attrs.noteId : null;
      const targetTitle = typeof n.attrs?.title === "string" ? n.attrs.title.trim() : "";
      if (targetId || targetTitle) addLink({ kind: "wiki", targetId, targetTitle });
      return;
    }
    if (n.type === "pageLink") {
      const targetId = typeof n.attrs?.noteId === "string" && n.attrs.noteId ? n.attrs.noteId : null;
      if (targetId) addLink({ kind: "page", targetId, targetTitle: "" });
      return;
    }
    // Code is not prose: `#include` in a snippet is not a tag.
    if (n.type === "codeBlock" || n.type === "mermaid") return;
    if (typeof n.text === "string") {
      if (n.marks?.some((m) => m.type === "code" || m.type === "link")) return;
      for (const tag of tagsIn(n.text)) {
        if (seenTags.has(tag) || tags.length >= MAX_REFS) continue;
        seenTags.add(tag);
        tags.push(tag);
      }
      return;
    }
    if (Array.isArray(n.content)) for (const child of n.content) walk(child);
  };
  walk(doc);
  return { links, tags };
}

/** The tags in a run of text, lower-cased, without the `#`. */
export function tagsIn(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(TAG_PATTERN)) {
    const tag = match[2]!.replace(/[/\-]+$/, "").toLowerCase();
    if (tag) found.push(tag);
  }
  return found;
}
