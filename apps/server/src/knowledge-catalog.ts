import { and, asc, count, eq, isNotNull } from "drizzle-orm";
import { databaseConnections, knowledgeBases, knowledgeDocuments, notes, projects, type Database } from "@ucch/db";
import { connectionLine } from "./agent-database.js";
import type { ResourceIndexer } from "./resource-index.js";

/**
 * The catalog of a workspace's knowledge that every agent in it is handed:
 * one line per item -- a short ref, where it is, and the one-line description
 * -- so the agent knows what exists and calls `knowledge_read` only for what
 * its task needs. Nothing's contents are in it.
 *
 * Byte-stable for the prompt cache: ordered by path, never by time, and
 * holding no timestamps or counts that move on their own. Past its budget,
 * deep folders fold into one line each, which `knowledge_list` expands.
 */

/** The most the catalog may be, in bytes: about 1,500 tokens. */
export const CATALOG_MAX_BYTES = 6_000;
/** How much of an id a ref carries: enough to be unique in any one workspace. */
export const SHORT_ID = 8;

export interface CatalogNote {
  id: string;
  /** Titles from the top level down, the page's own last. */
  path: string[];
  summary: string | null;
}

export interface CatalogResource {
  storeId: string;
  storeName: string;
  key: string;
  mediaType: string;
  size: number;
  pages: number | null;
  summary: string | null;
}

export interface CatalogBase {
  id: string;
  name: string;
  description: string;
  documents: number;
}

export interface CatalogInput {
  notes: CatalogNote[];
  resources: CatalogResource[];
  bases: CatalogBase[];
  /** The workspace's saved database connections, one line each (`connectionLine`): never a host or a credential. */
  databases?: string[];
}

/**
 * How to use the catalog and the tools behind it. Beside the catalog, only
 * where the knowledge tools are offered.
 */
export const KNOWLEDGE_TOOLS_GUIDE = [
  "## Workspace knowledge",
  "<workspace_knowledge> indexes what this workspace keeps: shared notes (wnote:), Resources files (res:) and knowledge bases (kb:), one line each with a description. This project's own notes are pnote: refs, found with knowledge_search. Use the index to decide whether anything bears on the task; only then call knowledge_search (ranked snippets) or knowledge_read (one item), and for a task it shows nothing for, call neither.",
  "Read narrowly: knowledge_read with info_only first for a large file, then just the pages (pages: \"3-5\") or slice (offset, max_chars) you need. Cite the ref you answer from.",
  "note_write changes notes in Markdown ([[Title]] links a page); resource_write writes or edits Resources files in place, or pulls one into the project for other tools. Make the smallest change (op=edit with old_string), passing if_updated_at or if_match from your read so another person's edit is not overwritten.",
].join("\n");

const DATABASE_GUIDE =
  "Databases (db:) are the workspace's saved connections. You never see their credentials: db_schema lists a connection's databases, tables and columns, and db_query runs SQL through the server. Look at the schema before writing SQL. Reads (SELECT, SHOW, EXPLAIN) run at once, read-only; any statement that may change data or structure waits for the person to approve it in the chat, so send one purposeful batch at a time and say what it will do. A denied query did not run.";

export const CATALOG_HEAD =
  "What this workspace keeps, by ref. It is an index, not the contents: call knowledge_search or knowledge_read (info_only first for a large file) only when the task needs one of these, and not otherwise. Folded lines (+N) open with knowledge_list.";

/** A note's ref: `wnote:` and the start of its id. */
export const noteRef = (id: string) => `wnote:${id.slice(0, SHORT_ID)}`;
/** A store's id as a ref carries it: the built-in store's own word, a bucket's id shortened. */
export const storeRef = (storeId: string) => (/^[0-9a-f-]{36}$/i.test(storeId) ? storeId.slice(0, SHORT_ID) : storeId);
export const resourceRef = (storeId: string, key: string) => `res:${storeRef(storeId)}/${key}`;
export const baseRef = (id: string) => `kb:${id.slice(0, SHORT_ID)}`;

/** The catalog's text, or null when the workspace keeps nothing an agent could look up. */
export function renderCatalog(input: CatalogInput, maxBytes = CATALOG_MAX_BYTES): string | null {
  const databases = input.databases ?? [];
  if (!input.notes.length && !input.resources.length && !input.bases.length && !databases.length) return null;
  const bases = input.bases.map(
    (b) => `${baseRef(b.id)} · ${b.name} (${b.documents} ${b.documents === 1 ? "document" : "documents"})${b.description ? ` — ${oneLine(b.description)}` : ""}`,
  );
  const multiStore = new Set(input.resources.map((r) => r.storeId)).size > 1;
  // Fold deeper and deeper until it fits: everything, then three levels, two, one.
  for (const depth of [Infinity, 3, 2, 1]) {
    const noteLines = foldNotes(input.notes, depth);
    const resourceLines = foldResources(input.resources, depth, multiStore);
    const text = assemble(noteLines, resourceLines, bases, databases);
    if (Buffer.byteLength(text) <= maxBytes || depth === 1) return depth === 1 ? truncate(text, maxBytes) : text;
  }
  return null;
}

function assemble(noteLines: string[], resourceLines: string[], baseLines: string[], databaseLines: string[]): string {
  const sections = [
    databaseLines.length ? `## Databases (db_schema, db_query)\n${DATABASE_GUIDE}\n${databaseLines.join("\n")}` : "",
    noteLines.length ? `## Workspace notes\n${noteLines.join("\n")}` : "",
    resourceLines.length ? `## Resources (files)\n${resourceLines.join("\n")}` : "",
    baseLines.length ? `## Knowledge bases\n${baseLines.join("\n")}` : "",
  ].filter(Boolean);
  return `<workspace_knowledge>\n${CATALOG_HEAD}\n${sections.join("\n")}\n</workspace_knowledge>`;
}

/** Notes by path; past `depth`, a page's subtree becomes one line on its ancestor at that depth. */
function foldNotes(list: readonly CatalogNote[], depth: number): string[] {
  const sorted = [...list].sort((a, b) => comparePaths(a.path, b.path));
  const lines: string[] = [];
  const folded = new Map<string, { note: CatalogNote; hidden: number }>();
  const byPath = new Map(sorted.map((n) => [n.path.join("/"), n]));
  for (const note of sorted) {
    if (note.path.length <= depth) {
      lines.push(noteLine(note));
      continue;
    }
    const ancestor = byPath.get(note.path.slice(0, depth).join("/"));
    if (!ancestor) continue;
    const entry = folded.get(ancestor.id) ?? { note: ancestor, hidden: 0 };
    entry.hidden += 1;
    folded.set(ancestor.id, entry);
  }
  return lines.map((line) => {
    const id = sorted.find((n) => line.startsWith(`${noteRef(n.id)} `))?.id;
    const fold = id ? folded.get(id) : undefined;
    return fold ? `${line} (+${fold.hidden} below)` : line;
  });
}

function noteLine(note: CatalogNote): string {
  return `${noteRef(note.id)} · ${note.path.join("/")}${note.summary ? ` — ${oneLine(note.summary)}` : ""}`;
}

/** Files by key; past `depth` folders, a folder's files become one line. */
function foldResources(list: readonly CatalogResource[], depth: number, multiStore: boolean): string[] {
  const sorted = [...list].sort((a, b) => a.storeName.localeCompare(b.storeName) || a.key.localeCompare(b.key));
  const lines: string[] = [];
  const folders = new Map<string, number>();
  for (const r of sorted) {
    const parts = r.key.split("/");
    if (parts.length - 1 < depth) {
      lines.push(resourceLine(r, multiStore));
      continue;
    }
    const folder = `${resourceRef(r.storeId, parts.slice(0, depth).join("/"))}/`;
    if (!folders.has(folder)) lines.push(folder);
    folders.set(folder, (folders.get(folder) ?? 0) + 1);
  }
  return lines.map((line) => (folders.has(line) ? `${line} (+${folders.get(line)} files)` : line));
}

function resourceLine(r: CatalogResource, multiStore: boolean): string {
  const about = [kindOf(r.mediaType, r.key), r.pages ? `${r.pages} p` : "", size(r.size)].filter(Boolean).join(", ");
  const where = multiStore ? ` [${r.storeName}]` : "";
  return `${resourceRef(r.storeId, r.key)}${where} · ${about}${r.summary ? ` — ${oneLine(r.summary)}` : ""}`;
}

function kindOf(mediaType: string, key: string): string {
  const ext = key.includes(".") ? key.slice(key.lastIndexOf(".") + 1).toLowerCase() : "";
  if (mediaType === "application/pdf" || ext === "pdf") return "PDF";
  if (/word|opendocument\.text|rtf/.test(mediaType) || ["doc", "docx", "odt", "rtf"].includes(ext)) return "doc";
  if (/sheet|excel|csv/.test(mediaType) || ["xls", "xlsx", "ods", "csv"].includes(ext)) return "sheet";
  if (/presentation|powerpoint/.test(mediaType) || ["ppt", "pptx", "odp"].includes(ext)) return "slides";
  if (mediaType.startsWith("image/")) return "image";
  return ext || "file";
}

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 140 ? `${flat.slice(0, 139)}…` : flat;
}

function comparePaths(a: readonly string[], b: readonly string[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const c = a[i]!.localeCompare(b[i]!);
    if (c) return c;
  }
  return a.length - b.length;
}

/** Cuts at a line, and says how much is left out. */
function truncate(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  const lines = text.split("\n");
  const tail = lines.pop()!;
  let left = 0;
  while (lines.length && Buffer.byteLength([...lines, "x", tail].join("\n")) > maxBytes - 80) {
    lines.pop();
    left += 1;
  }
  return [...lines, `… ${left} more lines: find them with knowledge_search`, tail].join("\n");
}

/**
 * What changed between two catalogs, as lines an agent reads on its next
 * message: what was added (+) and what was dropped (-). Null when nothing did.
 */
export function catalogDiff(before: string, after: string): string | null {
  if (before === after) return null;
  const was = new Set(before.split("\n"));
  const now = new Set(after.split("\n"));
  const added = [...now].filter((l) => !was.has(l) && !l.startsWith("<") && !l.startsWith("#"));
  const removed = [...was].filter((l) => !now.has(l) && !l.startsWith("<") && !l.startsWith("#"));
  if (!added.length && !removed.length) return null;
  return [
    "<workspace_knowledge_update>",
    "The workspace's knowledge changed since your catalog:",
    ...removed.map((l) => `- ${l}`),
    ...added.map((l) => `+ ${l}`),
    "</workspace_knowledge_update>",
  ].join("\n");
}

/**
 * The catalog for each workspace, built from its notes, Resources index and
 * knowledge bases, cached until something changes (`invalidate`). And the
 * copy each session was first given: a session keeps it, so its system
 * prompt stays byte-identical, and is told what changed since as a note on
 * its newest message instead.
 */
export class KnowledgeCatalog {
  readonly #cache = new Map<string, Promise<string | null>>();
  readonly #frozen = new Map<string, string | null>();

  constructor(
    private readonly db: Database,
    private readonly resources: Pick<ResourceIndexer, "list">,
    private readonly storeNames: (workspaceId: string) => Promise<Map<string, string>>,
  ) {}

  invalidate(workspaceId: string): void {
    this.#cache.delete(workspaceId);
  }

  async current(workspaceId: string): Promise<string | null> {
    let entry = this.#cache.get(workspaceId);
    if (!entry) {
      entry = this.#build(workspaceId).catch((error) => {
        this.#cache.delete(workspaceId);
        throw error;
      });
      this.#cache.set(workspaceId, entry);
    }
    return entry;
  }

  /** The catalog of the workspace a project is in. */
  async forProject(projectId: string): Promise<string | null> {
    const [row] = await this.db.select({ workspaceId: projects.workspaceId }).from(projects).where(eq(projects.id, projectId)).limit(1);
    return row ? this.current(row.workspaceId) : null;
  }

  /**
   * For a native session: the catalog it was first given (its system
   * prompt's), and everything that changed since, for its newest message.
   */
  async forNativeTurn(threadId: string, workspaceId: string): Promise<{ system: string | null; note: string | null }> {
    const now = await this.current(workspaceId);
    if (!this.#frozen.has(threadId)) this.#frozen.set(threadId, now);
    const system = this.#frozen.get(threadId) ?? null;
    const note = system === null ? (now ? now : null) : now === null ? null : catalogDiff(system, now);
    // A session that began with an empty workspace has no catalog in its
    // prompt: the whole of it travels on the message until it is restarted.
    return { system, note };
  }

  /** A session ended: its copies go. */
  forget(threadId: string): void {
    this.#frozen.delete(threadId);
  }

  async #build(workspaceId: string): Promise<string | null> {
    const [noteRows, resources, baseRows, storeNames, databaseRows] = await Promise.all([
      this.db
        .select({ id: notes.id, parentId: notes.parentId, title: notes.title, summary: notes.summary })
        .from(notes)
        .where(eq(notes.workspaceId, workspaceId)),
      this.resources.list(workspaceId, { limit: 5_000 }),
      this.db
        .select({
          id: knowledgeBases.id,
          name: knowledgeBases.name,
          description: knowledgeBases.description,
          documents: count(knowledgeDocuments.id),
        })
        .from(knowledgeBases)
        .leftJoin(knowledgeDocuments, and(eq(knowledgeDocuments.baseId, knowledgeBases.id), isNotNull(knowledgeDocuments.id)))
        .where(eq(knowledgeBases.workspaceId, workspaceId))
        .groupBy(knowledgeBases.id)
        .orderBy(asc(knowledgeBases.name)),
      this.storeNames(workspaceId),
      this.db
        .select({ id: databaseConnections.id, name: databaseConnections.name, engine: databaseConnections.engine, database: databaseConnections.database })
        .from(databaseConnections)
        .where(eq(databaseConnections.workspaceId, workspaceId))
        .orderBy(asc(databaseConnections.createdAt)),
    ]);
    return renderCatalog({
      notes: notePaths(noteRows),
      resources: resources.map((r) => ({
        storeId: r.storeId,
        storeName: storeNames.get(r.storeId) ?? r.storeId,
        key: r.key,
        mediaType: r.mediaType,
        size: r.size,
        pages: r.pages,
        summary: r.summary,
      })),
      bases: baseRows,
      databases: databaseRows.map(connectionLine),
    });
  }
}

/** Every page but the root, with its title path. The root is the tree itself, not a page anyone names. */
export function notePaths(rows: readonly { id: string; parentId: string | null; title: string; summary: string | null }[]): CatalogNote[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const out: CatalogNote[] = [];
  for (const row of rows) {
    if (row.parentId === null) continue;
    const path: string[] = [];
    const seen = new Set<string>();
    let current: typeof row | undefined = row;
    while (current && current.parentId !== null && !seen.has(current.id)) {
      seen.add(current.id);
      path.unshift(current.title.replace(/\//g, "∕") || "Untitled");
      current = byId.get(current.parentId);
    }
    out.push({ id: row.id, path, summary: row.summary });
  }
  return out;
}
