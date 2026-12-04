import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "@ucch/workspace-fs/fs";
import { join } from "node:path";
import { and, asc, desc, eq, inArray, like, or, sql, type SQL } from "drizzle-orm";
import { resourceIndex, type Database, type ResourceIndexRow } from "@ucch/db";
import { mediaTypeFor } from "@ucch/protocol";
import { extractDocument } from "./extract.js";
import { readAll, versionOf, type ResourceStoreService, type WalkedFile } from "./resource-stores.js";

/** The largest file whose text is read out; past it a file is listed with its name and size only. */
export const RESOURCE_INDEX_MAX_BYTES = 60 * 1024 * 1024;
/** The most text kept from one file. */
const MAX_TEXT_CHARS = 2_000_000;
/** The start of the text kept in the row, for full-text search. */
const SEARCH_CHARS = 200_000;
/** The most files of one store the index follows. */
const MAX_FILES_PER_STORE = 5_000;

/** A file in a workspace's Resources, as the agents' index knows it. */
export interface IndexedResource {
  storeId: string;
  key: string;
  size: number;
  mediaType: string;
  status: string;
  pages: number | null;
  textChars: number;
  summary: string | null;
  summarySource: string | null;
  version: string;
  error: string | null;
}

export interface ResourceSearchHit extends IndexedResource {
  snippet: string;
}

export interface ResourceIndexerOptions {
  db: Database;
  stores: ResourceStoreService;
  /** Where extracted text is cached: `<dir>/<workspaceId>/<hash>.txt`. */
  cacheDir: string;
  /** A file's text was read out (or failed to be): its description is due. */
  onIndexed?(workspaceId: string, id: string): void;
  onError?(error: unknown, context: Record<string, unknown>): void;
}

/**
 * What the agents know of each workspace's Resources: every file's name,
 * size and type, and the text inside it, read out once (PDFs, Office files
 * and the rest that `extractDocument` reads) and cached on disk, so reading
 * a 40-page PDF twice costs one extraction. The files stay in their store;
 * this follows them.
 *
 * Work is a queue run one file at a time: the Resources routes enqueue the
 * files they change, and `reconcile` walks a store to catch what changed
 * elsewhere (a bucket written by another tool). A row whose `version` (mtime
 * or ETag) still matches is left as it is.
 */
export class ResourceIndexer {
  readonly #db: Database;
  readonly #stores: ResourceStoreService;
  readonly #cacheDir: string;
  readonly #options: ResourceIndexerOptions;
  readonly #queue: { workspaceId: string; storeId: string; key: string; file?: WalkedFile }[] = [];
  readonly #queued = new Set<string>();
  #running: Promise<void> | null = null;

  constructor(options: ResourceIndexerOptions) {
    this.#db = options.db;
    this.#stores = options.stores;
    this.#cacheDir = options.cacheDir;
    this.#options = options;
  }

  /** A file was written or moved here: read it again. */
  enqueue(workspaceId: string, storeId: string, key: string, file?: WalkedFile): void {
    const id = `${workspaceId}\0${storeId}\0${key}`;
    if (this.#queued.has(id)) return;
    this.#queued.add(id);
    this.#queue.push({ workspaceId, storeId, key, ...(file ? { file } : {}) });
    this.#running ??= this.#drain().finally(() => (this.#running = null));
  }

  /** Resolves once everything queued so far is indexed. For tests and the tools' first read. */
  async idle(): Promise<void> {
    while (this.#running) await this.#running;
  }

  /** A file, or a folder and everything under it, is gone. */
  async removed(workspaceId: string, storeId: string, key: string): Promise<void> {
    const rows = await this.#db
      .delete(resourceIndex)
      .where(
        and(
          eq(resourceIndex.workspaceId, workspaceId),
          eq(resourceIndex.storeId, storeId),
          or(eq(resourceIndex.key, key), like(resourceIndex.key, `${escapeLike(key)}/%`)),
        ),
      )
      .returning({ storeId: resourceIndex.storeId, key: resourceIndex.key });
    await Promise.all(rows.map((r) => rm(this.#textPath(workspaceId, r.storeId, r.key), { force: true })));
  }

  /**
   * Brings one workspace's index in line with its stores: new and changed
   * files are queued, rows for files that are gone are dropped. A store that
   * cannot be reached is left as it was indexed.
   */
  async reconcile(workspaceId: string): Promise<void> {
    const stores = await this.#stores.list(workspaceId);
    const known = await this.#db
      .select({ storeId: resourceIndex.storeId, key: resourceIndex.key, version: resourceIndex.version, status: resourceIndex.status })
      .from(resourceIndex)
      .where(eq(resourceIndex.workspaceId, workspaceId));
    for (const store of stores) {
      const backend = await this.#stores.backend(workspaceId, store.id).catch(() => null);
      if (!backend) continue;
      let files: WalkedFile[];
      try {
        files = (await backend.walk("", MAX_FILES_PER_STORE)).slice(0, MAX_FILES_PER_STORE);
      } catch (error) {
        this.#options.onError?.(error, { workspaceId, storeId: store.id, step: "walk" });
        continue;
      }
      const present = new Set(files.map((f) => f.key));
      const indexed = new Map(known.filter((k) => k.storeId === store.id).map((k) => [k.key, k]));
      for (const file of files) {
        const row = indexed.get(file.key);
        if (!row || row.version !== (file.version ?? "") || row.status === "pending") {
          this.enqueue(workspaceId, store.id, file.key, file);
        }
      }
      const gone = [...indexed.keys()].filter((key) => !present.has(key));
      if (gone.length) {
        await this.#db
          .delete(resourceIndex)
          .where(and(eq(resourceIndex.workspaceId, workspaceId), eq(resourceIndex.storeId, store.id), inArray(resourceIndex.key, gone)));
        await Promise.all(gone.map((key) => rm(this.#textPath(workspaceId, store.id, key), { force: true })));
      }
    }
  }

  /** Every file the index knows in a workspace, optionally one store and folder, by key. */
  async list(workspaceId: string, filter: { storeId?: string; prefix?: string; limit?: number } = {}): Promise<IndexedResource[]> {
    const conditions: SQL[] = [eq(resourceIndex.workspaceId, workspaceId)];
    if (filter.storeId) conditions.push(eq(resourceIndex.storeId, filter.storeId));
    if (filter.prefix) conditions.push(like(resourceIndex.key, `${escapeLike(filter.prefix.replace(/\/+$/, ""))}/%`));
    const rows = await this.#db
      .select(columns)
      .from(resourceIndex)
      .where(and(...conditions))
      .orderBy(asc(resourceIndex.storeId), asc(resourceIndex.key))
      .limit(filter.limit ?? 1000);
    return rows.map(shape);
  }

  async get(workspaceId: string, storeId: string, key: string): Promise<IndexedResource | null> {
    const [row] = await this.#db
      .select(columns)
      .from(resourceIndex)
      .where(and(eq(resourceIndex.workspaceId, workspaceId), eq(resourceIndex.storeId, storeId), eq(resourceIndex.key, key)))
      .limit(1);
    return row ? shape(row) : null;
  }

  /**
   * A file's text, read out now if the index has not got to it yet. Null when
   * there is no such file, or nothing in it can be read as text.
   */
  async text(workspaceId: string, storeId: string, key: string): Promise<{ resource: IndexedResource; text: string } | null> {
    let resource = await this.get(workspaceId, storeId, key);
    if (!resource || resource.status === "pending") {
      await this.#index(workspaceId, storeId, key);
      resource = await this.get(workspaceId, storeId, key);
    }
    if (!resource) return null;
    if (resource.status !== "ready") return { resource, text: "" };
    const text = await readFile(this.#textPath(workspaceId, storeId, key), "utf8").catch(() => null);
    if (text !== null) return { resource, text };
    // The cache was cleared under the row: read the file again.
    await this.#index(workspaceId, storeId, key, undefined, true);
    const again = await readFile(this.#textPath(workspaceId, storeId, key), "utf8").catch(() => "");
    return { resource, text: again };
  }

  /** Files whose name, description or text match, ranked; with the words around the first match. */
  async search(workspaceId: string, words: readonly string[], limit = 20): Promise<ResourceSearchHit[]> {
    const terms = words.map((w) => w.replace(/[^\p{L}\p{N}_]/gu, "")).filter(Boolean);
    if (!terms.length) return [];
    const tsquery = terms.map((t) => `${t}:*`).join(" & ");
    const rank = sql`ts_rank(${resourceIndex.searchVector}, to_tsquery('simple', ${tsquery}))`;
    const rows = await this.#db
      .select({ ...columns, searchText: resourceIndex.searchText })
      .from(resourceIndex)
      .where(
        and(
          eq(resourceIndex.workspaceId, workspaceId),
          or(sql`${resourceIndex.searchVector} @@ to_tsquery('simple', ${tsquery})`, like(sql`lower(${resourceIndex.key})`, `%${escapeLike(terms.join(" ").toLowerCase())}%`)),
        ),
      )
      .orderBy(desc(rank))
      .limit(limit);
    return rows.map((row) => ({ ...shape(row), snippet: snippetOf(row.searchText, terms) }));
  }

  /** A person's line on what the file is; null hands it back to the summariser. */
  async setSummary(workspaceId: string, storeId: string, key: string, summary: string | null): Promise<boolean> {
    const line = summary?.replace(/\s+/g, " ").trim().slice(0, 160) || null;
    const rows = await this.#db
      .update(resourceIndex)
      .set({ summary: line, summarySource: line ? "user" : null, summaryHash: null })
      .where(and(eq(resourceIndex.workspaceId, workspaceId), eq(resourceIndex.storeId, storeId), eq(resourceIndex.key, key)))
      .returning({ id: resourceIndex.id });
    return rows.length > 0;
  }

  async #drain(): Promise<void> {
    while (this.#queue.length) {
      const next = this.#queue.shift()!;
      this.#queued.delete(`${next.workspaceId}\0${next.storeId}\0${next.key}`);
      await this.#index(next.workspaceId, next.storeId, next.key, next.file).catch((error) =>
        this.#options.onError?.(error, { workspaceId: next.workspaceId, storeId: next.storeId, key: next.key }),
      );
    }
  }

  /** Reads one file's text into the cache and its row. A file that is gone loses its row. */
  async #index(workspaceId: string, storeId: string, key: string, file?: WalkedFile, force = false): Promise<void> {
    const backend = await this.#stores.backend(workspaceId, storeId);
    if (!backend) return;
    const read = await backend.read(key);
    if (!read) {
      await this.removed(workspaceId, storeId, key);
      return;
    }
    // Without a walk's entry, the folder listing gives the same version a walk would.
    const parent = key.includes("/") ? key.slice(0, key.lastIndexOf("/")) : "";
    const listed = file ? null : (await backend.list(parent).catch(() => [])).find((e) => e.key === key);
    const version = file?.version ?? versionOf(listed?.size ?? read.size, listed?.modifiedAt);
    const existing = await this.get(workspaceId, storeId, key);
    if (!force && existing && existing.version === version && existing.status !== "pending") {
      read.stream.destroy();
      return;
    }
    const mediaType = mediaTypeFor(key) ?? typeOfDocument(key);
    const base = { workspaceId, storeId, key, size: read.size, version, mediaType, indexedAt: new Date() };
    if (read.size > RESOURCE_INDEX_MAX_BYTES) {
      read.stream.destroy();
      await this.#upsert({ ...base, status: "skipped", error: "too large to read", textChars: 0, pages: null, searchText: "" });
      return;
    }
    const bytes = await readAll(read.stream, RESOURCE_INDEX_MAX_BYTES);
    const extraction = await extractDocument(key, mediaType, bytes, { maxChars: MAX_TEXT_CHARS, maxPageImages: 0 }).catch(
      (error: unknown) => {
        this.#options.onError?.(error, { workspaceId, storeId, key, step: "extract" });
        return null;
      },
    );
    const text = extraction?.text ?? "";
    if (!text) {
      await this.#upsert({
        ...base,
        status: "skipped",
        error: extraction?.warning ?? "no text to read",
        textChars: 0,
        pages: null,
        searchText: "",
      });
      this.#options.onIndexed?.(workspaceId, await this.#idOf(workspaceId, storeId, key));
      return;
    }
    const path = this.#textPath(workspaceId, storeId, key);
    await mkdir(join(this.#cacheDir, workspaceId), { recursive: true });
    await writeFile(path, text);
    const pages = [...text.matchAll(/^--- Page \d+/gm)].length || null;
    await this.#upsert({
      ...base,
      status: "ready",
      error: extraction?.warning ?? null,
      textChars: text.length,
      pages,
      searchText: text.slice(0, SEARCH_CHARS),
    });
    this.#options.onIndexed?.(workspaceId, await this.#idOf(workspaceId, storeId, key));
  }

  async #upsert(row: typeof resourceIndex.$inferInsert): Promise<void> {
    await this.#db
      .insert(resourceIndex)
      .values(row)
      .onConflictDoUpdate({
        target: [resourceIndex.workspaceId, resourceIndex.storeId, resourceIndex.key],
        set: {
          size: row.size,
          version: row.version,
          mediaType: row.mediaType,
          status: row.status,
          error: row.error,
          textChars: row.textChars,
          pages: row.pages,
          searchText: row.searchText,
          indexedAt: row.indexedAt,
        },
      });
  }

  async #idOf(workspaceId: string, storeId: string, key: string): Promise<string> {
    const [row] = await this.#db
      .select({ id: resourceIndex.id })
      .from(resourceIndex)
      .where(and(eq(resourceIndex.workspaceId, workspaceId), eq(resourceIndex.storeId, storeId), eq(resourceIndex.key, key)))
      .limit(1);
    return row?.id ?? "";
  }

  #textPath(workspaceId: string, storeId: string, key: string): string {
    const name = createHash("sha256").update(`${storeId}\0${key}`).digest("hex").slice(0, 40);
    return join(this.#cacheDir, workspaceId, `${name}.txt`);
  }
}

const columns = {
  storeId: resourceIndex.storeId,
  key: resourceIndex.key,
  size: resourceIndex.size,
  mediaType: resourceIndex.mediaType,
  status: resourceIndex.status,
  pages: resourceIndex.pages,
  textChars: resourceIndex.textChars,
  summary: resourceIndex.summary,
  summarySource: resourceIndex.summarySource,
  version: resourceIndex.version,
  error: resourceIndex.error,
};

function shape(row: Pick<ResourceIndexRow, keyof typeof columns>): IndexedResource {
  return { ...row };
}

/** Types for the documents `mediaTypeFor` (an inline-preview allow-list) does not name. */
const DOCUMENT_TYPES: Record<string, string> = {
  md: "text/markdown",
  markdown: "text/markdown",
  txt: "text/plain",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  json: "application/json",
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  doc: "application/msword",
  xls: "application/vnd.ms-excel",
  ppt: "application/vnd.ms-powerpoint",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  rtf: "application/rtf",
  html: "text/html",
};

export function typeOfDocument(key: string): string {
  const ext = key.slice(key.lastIndexOf(".") + 1).toLowerCase();
  return key.includes(".") ? (DOCUMENT_TYPES[ext] ?? "application/octet-stream") : "application/octet-stream";
}

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** The words around the first term found, on one line. */
export function snippetOf(text: string, terms: readonly string[], radius = 110): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const lower = flat.toLowerCase();
  let at = -1;
  for (const term of terms) {
    const i = lower.indexOf(term.toLowerCase());
    if (i !== -1 && (at === -1 || i < at)) at = i;
  }
  if (at === -1) return flat.slice(0, radius * 2) + (flat.length > radius * 2 ? "…" : "");
  const start = Math.max(0, at - radius);
  const end = Math.min(flat.length, at + radius);
  return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
}
