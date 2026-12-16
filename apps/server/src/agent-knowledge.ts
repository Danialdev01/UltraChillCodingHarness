import { execFile } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { readFile, rm, writeFile, mkdir, stat } from "@ucch/workspace-fs/fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { and, asc, eq, sql } from "drizzle-orm";
import { knowledgeBases, knowledgeDocuments, notes, projects, threads, type Database } from "@ucch/db";
import {
  normalizeResourceKey,
  parseNoteQuery,
  type NoteDoc,
  type WorkspacePermission,
} from "@ucch/protocol";
import type { ToolResult } from "@ucch/agent";
import { noteToMarkdown } from "./agent-notes.js";
import { baseRef, noteRef, resourceRef, SHORT_ID, storeRef } from "./knowledge-catalog.js";
import type { KnowledgeService } from "./knowledge.js";
import { markdownToNote, richMarkdown } from "./note-markdown.js";
import type { NoteOwner, NotesService, NoteSummary } from "./notes.js";
import type { NoteChangedEvent } from "./notes-routes.js";
import type { IndexedResource, ResourceIndexer } from "./resource-index.js";
import { versionOf, type ResourceBackend, type ResourceStoreService } from "./resource-stores.js";
import { writeOwnedNote } from "./workspace-notes-routes.js";

const run = promisify(execFile);

/** What a read returns by default, and at most. */
const READ_DEFAULT = 8_000;
const READ_MAX = 40_000;
/** The most a list or a search answers with. */
const LIST_DEFAULT = 50;
const SEARCH_DEFAULT = 10;
/** A Resources file the agent may write or edit as text, by extension. */
const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|ya?ml|xml|html?|css|js|ts|tsx|jsx|py|sql|ini|toml|log|env|sh|rtf?)$/i;
/** Word-family files `doc_edit.py` edits in place. */
const WORD_EXT = /\.(docx|doc|odt|rtf)$/i;
/** The most a Resources file read into memory for an edit or a pull may be. */
const FILE_MAX_BYTES = 50 * 1024 * 1024;
const PULL_MAX_FILES = 200;

export interface AgentKnowledgeDeps {
  db: Database;
  notes: NotesService;
  knowledge: Pick<KnowledgeService, "list" | "documents" | "search" | "documentText">;
  resources: Pick<ResourceIndexer, "list" | "get" | "text" | "search">;
  stores: Pick<ResourceStoreService, "list" | "backend">;
  workspaceAllows(workspaceId: string, userId: string, permission: WorkspacePermission): Promise<boolean>;
  /**
   * The cap a server admin set on the session's person (`account-access.ts`):
   * an agent reaches no further into knowledge or resources than they may.
   */
  accountAllows?(userId: string, area: "knowledge" | "resources", need: "view" | "full"): Promise<boolean>;
  /** The root page's title for a workspace that has no notes yet. */
  workspaceName(workspaceId: string): Promise<string | null>;
  /** Replaces a body through the collab service, so open editors see it live. */
  writeContent?(noteId: string, content: NoteDoc): Promise<boolean>;
  projectNoteChanged(event: NoteChangedEvent): Promise<void>;
  workspaceNoteChanged(workspaceId: string, noteId: string): void;
  resourceChanged(workspaceId: string, storeId: string, change: { kind: "written" | "removed"; key: string }): void;
  /** The session's own working tree, for `pull`. */
  worktreeFor(threadId: string): Promise<string | null>;
  /** The doc kit, for editing a Word file in place; null leaves those edits refused. */
  documents: { kitDir: string; python: string } | null;
}

interface Source {
  threadId: string;
  projectId: string;
  workspaceId: string;
  userId: string;
  readOnly: boolean;
}

type Args = Record<string, unknown>;

class Refusal extends Error {}

const str = (v: unknown): string | null => (typeof v === "string" && v.length ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/**
 * The server's half of the agents' knowledge tools: one session's calls,
 * against its own workspace. The workspace, project and person come from
 * the session -- never from an argument -- so a ref from another workspace
 * is not found, and a session whose person can no longer see the workspace
 * gets nothing.
 */
export class AgentKnowledge {
  constructor(private readonly deps: AgentKnowledgeDeps) {}

  async call(threadId: string, name: string, args: Args): Promise<ToolResult> {
    try {
      const source = await this.#source(threadId);
      const write = name === "note_write" || name === "resource_write";
      if (write && source.readOnly) throw new Refusal("This session is read-only: it cannot change notes or files. Use knowledge_read instead.");
      const permission: WorkspacePermission = write ? "project.write" : "workspace.view";
      if (!(await this.deps.workspaceAllows(source.workspaceId, source.userId, permission))) {
        throw new Refusal(write ? "This session's person may not change this workspace's knowledge. Ask the owner about access." : "This session's person cannot see this workspace's knowledge. Ask the owner about access.");
      }
      const area = name === "resource_write" ? "resources" : "knowledge";
      if (this.deps.accountAllows && !(await this.deps.accountAllows(source.userId, area, write ? "full" : "view"))) {
        throw new Refusal(
          write
            ? `This session's person may not change the ${area === "resources" ? "resource files" : "knowledge base"}: a server admin limited their account. Ask the admin about access.`
            : "This session's person has no access to the knowledge base: a server admin limited their account. Ask the admin about access.",
        );
      }
      const content = await this.#dispatch(source, name, args);
      return { content, isError: false };
    } catch (error) {
      if (error instanceof Refusal) return { content: error.message, isError: true };
      throw error;
    }
  }

  #dispatch(source: Source, name: string, args: Args): Promise<string> {
    switch (name) {
      case "knowledge_list":
        return this.#list(source, args);
      case "knowledge_search":
        return this.#search(source, args);
      case "knowledge_read":
        return this.#read(source, args);
      case "note_write":
        return this.#noteWrite(source, args);
      case "resource_write":
        return this.#resourceWrite(source, args);
      default:
        throw new Refusal(`Unknown knowledge tool: ${name}`);
    }
  }

  async #source(threadId: string): Promise<Source> {
    const [row] = await this.deps.db
      .select({
        projectId: threads.projectId,
        readOnly: threads.readOnly,
        createdBy: threads.createdByUserId,
        creator: projects.userId,
        workspaceId: projects.workspaceId,
      })
      .from(threads)
      .innerJoin(projects, eq(projects.id, threads.projectId))
      .where(eq(threads.id, threadId))
      .limit(1);
    if (!row) throw new Refusal("This session is gone. Open a new session.");
    return {
      threadId,
      projectId: row.projectId,
      workspaceId: row.workspaceId,
      userId: row.createdBy ?? row.creator,
      readOnly: row.readOnly,
    };
  }

  // ---- refs -------------------------------------------------------------

  async #note(source: Source, ref: string): Promise<{ owner: NoteOwner; id: string; kind: "wnote" | "pnote" }> {
    const match = /^(wnote|pnote):([0-9a-f-]{4,36})$/i.exec(ref.trim());
    if (!match) throw new Refusal(`Not a note ref: ${ref}. Notes are wnote:<id> (workspace) or pnote:<id> (project).`);
    const kind = match[1]!.toLowerCase() as "wnote" | "pnote";
    const owner: NoteOwner = kind === "wnote" ? { workspaceId: source.workspaceId } : source.projectId;
    const prefix = match[2]!.toLowerCase();
    const rows = await this.deps.db
      .select({ id: notes.id })
      .from(notes)
      .where(
        and(
          kind === "wnote" ? eq(notes.workspaceId, source.workspaceId) : eq(notes.projectId, source.projectId),
          sql`${notes.id}::text like ${`${prefix}%`}`,
        ),
      )
      .limit(2);
    if (rows.length === 0) throw new Refusal(`No such note: ${ref}. Use knowledge_search to find its current ref.`);
    if (rows.length > 1) throw new Refusal(`${ref} matches more than one note; use more of its id.`);
    return { owner, id: rows[0]!.id, kind };
  }

  async #store(source: Source, ref: string): Promise<{ storeId: string; storeName: string }> {
    const stores = await this.deps.stores.list(source.workspaceId);
    const lower = ref.toLowerCase();
    const found = stores.filter((s) => s.id.toLowerCase() === lower || (lower.length >= 4 && s.id.toLowerCase().startsWith(lower)));
    if (found.length !== 1) throw new Refusal(found.length ? `Store ${ref} is ambiguous.` : `No Resources store ${ref} in this workspace.`);
    return { storeId: found[0]!.id, storeName: found[0]!.name };
  }

  async #resource(source: Source, ref: string, allowRoot = false): Promise<{ storeId: string; key: string; backend: ResourceBackend }> {
    const match = /^res:([^/]+)(?:\/(.*))?$/i.exec(ref.trim());
    if (!match) throw new Refusal(`Not a Resources ref: ${ref}. Files are res:<store>/<path>.`);
    const { storeId } = await this.#store(source, match[1]!);
    const raw = (match[2] ?? "").replace(/\/+$/, "");
    const key = raw === "" ? "" : normalizeResourceKey(raw);
    if (key === null || (key === "" && !allowRoot)) throw new Refusal(`Not a valid Resources path: ${ref}`);
    const backend = await this.deps.stores.backend(source.workspaceId, storeId);
    if (!backend) throw new Refusal(`The Resources store of ${ref} is not available.`);
    return { storeId, key, backend };
  }

  async #base(source: Source, ref: string): Promise<{ baseId: string; docId: string | null; name: string }> {
    const match = /^kb:([0-9a-f-]{4,36})(?:\/([0-9a-f-]{4,36}))?$/i.exec(ref.trim());
    if (!match) throw new Refusal(`Not a knowledge-base ref: ${ref}. Bases are kb:<base>, documents kb:<base>/<doc>.`);
    const bases = (await this.deps.knowledge.list(source.workspaceId)).filter((b) => b.id.startsWith(match[1]!.toLowerCase()));
    if (bases.length !== 1) throw new Refusal(bases.length ? `${ref} is ambiguous.` : `No such knowledge base: ${ref}. Check knowledge_list for available bases.`);
    const base = bases[0]!;
    if (!match[2]) return { baseId: base.id, docId: null, name: base.name };
    const docs = (await this.deps.knowledge.documents(source.workspaceId, base.id)) ?? [];
    const doc = docs.filter((d) => d.id.startsWith(match[2]!.toLowerCase()));
    if (doc.length !== 1) throw new Refusal(doc.length ? `${ref} is ambiguous.` : `No such document: ${ref}. Use knowledge_list on the base.`);
    return { baseId: base.id, docId: doc[0]!.id, name: doc[0]!.name };
  }

  // ---- knowledge_list ---------------------------------------------------

  async #list(source: Source, args: Args): Promise<string> {
    const scope = str(args.scope) ?? "workspace_notes";
    const parent = str(args.parent);
    const limit = Math.min(num(args.limit) ?? LIST_DEFAULT, 200);
    if (scope === "workspace_notes" || scope === "project_notes") {
      const owner: NoteOwner = scope === "workspace_notes" ? { workspaceId: source.workspaceId } : source.projectId;
      const prefix = scope === "workspace_notes" ? "wnote" : "pnote";
      const all = await this.deps.notes.list(owner);
      const parentId = parent ? (await this.#note(source, parent)).id : all.find((n) => n.parentId === null)?.id;
      if (!parentId) return "No pages yet.";
      const children = all.filter((n) => n.parentId === parentId);
      if (!children.length) return "No pages under it.";
      const below = (id: string): number => all.filter((n) => n.parentId === id).reduce((sum, n) => sum + 1 + below(n.id), 0);
      return clip(
        children.map((n) => {
          const count = below(n.id);
          return `${prefix}:${n.id.slice(0, SHORT_ID)} · ${n.title}${n.summary ? ` — ${n.summary}` : ""}${count ? ` (+${count} below)` : ""}`;
        }),
        limit,
      );
    }
    if (scope === "resources") {
      const stores = await this.deps.stores.list(source.workspaceId);
      let storeId: string | undefined;
      let folder = "";
      if (parent) {
        const target = await this.#resource(source, parent, true);
        storeId = target.storeId;
        folder = target.key;
      }
      const files = await this.deps.resources.list(source.workspaceId, {
        ...(storeId ? { storeId } : {}),
        ...(folder ? { prefix: folder } : {}),
        limit: 5_000,
      });
      const lines: string[] = [];
      const folders = new Map<string, number>();
      for (const f of files) {
        const rest = folder ? f.key.slice(folder.length + 1) : f.key;
        const slash = rest.indexOf("/");
        if (slash === -1) lines.push(resourceLine(f, stores.length > 1 ? stores.find((s) => s.id === f.storeId)?.name : undefined));
        else {
          const sub = `${resourceRef(f.storeId, folder ? `${folder}/${rest.slice(0, slash)}` : rest.slice(0, slash))}/`;
          folders.set(sub, (folders.get(sub) ?? 0) + 1);
        }
      }
      const folderLines = [...folders].map(([ref, n]) => `${ref} (${n} files)`);
      if (!lines.length && !folderLines.length) return parent ? "Nothing in that folder (or it is still being indexed)." : "No files in Resources.";
      return clip([...folderLines, ...lines], limit);
    }
    if (scope === "knowledge_bases") {
      if (!parent) {
        const bases = await this.deps.knowledge.list(source.workspaceId);
        if (!bases.length) return "No knowledge bases.";
        return clip(bases.map((b) => `${baseRef(b.id)} · ${b.name}${b.description ? ` — ${b.description}` : ""}`), limit);
      }
      const base = await this.#base(source, parent);
      const docs = (await this.deps.knowledge.documents(source.workspaceId, base.baseId)) ?? [];
      if (!docs.length) return "No documents in that base.";
      return clip(
        docs.map((d) => `${baseRef(base.baseId)}/${d.id.slice(0, SHORT_ID)} · ${d.name} (${d.status}, ${d.textLength} chars)`),
        limit,
      );
    }
    throw new Refusal(`Unknown scope: ${scope}. Choose workspace_notes, project_notes, resources or knowledge_bases.`);
  }

  // ---- knowledge_search -------------------------------------------------

  async #search(source: Source, args: Args): Promise<string> {
    const query = (str(args.query) ?? "").slice(0, 400).trim();
    if (!query) throw new Refusal("Pass a nonempty query to knowledge_search.");
    const scope = str(args.scope) ?? "all";
    const limit = Math.min(num(args.limit) ?? SEARCH_DEFAULT, 30);
    const snippet = (text: string) => {
      const value = flat(text);
      const max = args.response_format === "detailed" ? 240 : 80;
      return value.length > max ? value.slice(0, max) + "…" : value;
    };
    if (!["all", "workspace_notes", "project_notes", "resources", "knowledge_bases"].includes(scope)) {
      throw new Refusal("Unknown search scope. Use all, workspace_notes, project_notes, resources or knowledge_bases.");
    }
    const want = (s: string) => scope === "all" || scope === s;
    const parsed = parseNoteQuery(query);
    const plainWords = [...parsed.words, ...parsed.titleWords, ...parsed.phrases.flatMap((p) => p.split(/\s+/))].filter(Boolean);

    const groups: string[][] = await Promise.all([
      want("workspace_notes")
        ? this.deps.notes.search({ workspaceId: source.workspaceId }, parsed, limit).then((hits) =>
            hits.filter((h) => h.parentId !== null).map((h) => `${noteRef(h.id)} · ${h.title}${h.snippet ? ` — ${snippet(h.snippet)}` : ""}`),
          )
        : [],
      want("project_notes")
        ? this.deps.notes.search(source.projectId, parsed, limit).then((hits) =>
            hits.filter((h) => h.parentId !== null).map((h) => `pnote:${h.id.slice(0, SHORT_ID)} · ${h.title}${h.snippet ? ` — ${snippet(h.snippet)}` : ""}`),
          )
        : [],
      want("resources") && plainWords.length
        ? this.deps.resources.search(source.workspaceId, plainWords, limit).then((hits) => hits.map((h) => `${resourceLine(h)}${h.snippet ? ` | ${snippet(h.snippet)}` : ""}`))
        : [],
      want("knowledge_bases") && plainWords.length
        ? this.deps.knowledge.list(source.workspaceId).then(async (bases) =>
            bases.length
              ? (await this.deps.knowledge.search(source.workspaceId, bases.map((b) => b.id), plainWords.join(" "), limit)).map(
                  (h) => `${baseRef(h.baseId)}/${h.documentId.slice(0, SHORT_ID)} · ${h.baseName} › ${h.documentName} — ${snippet(h.text)}`,
                )
              : [],
          )
        : [],
    ]);
    // Interleaved by rank in each source: their scores are not on one scale,
    // and the best of each is more use than the tenth of one.
    const merged: string[] = [];
    for (let i = 0; merged.length < limit && groups.some((g) => i < g.length); i++) {
      for (const g of groups) if (i < g.length && merged.length < limit) merged.push(g[i]!);
    }
    if (!merged.length) return `Nothing matches "${query}". Try fewer words or scope=all.`;
    if (merged.length === limit) merged.push(`Limit ${limit}. ${limit < 30 ? "Raise limit up to 30 or narrow scope." : "Narrow scope or query."}`);
    return merged.join("\n");
  }

  // ---- knowledge_read ---------------------------------------------------

  async #read(source: Source, args: Args): Promise<string> {
    const ref = str(args.ref) ?? "";
    const offset = Math.max(0, num(args.offset) ?? 0);
    const max = Math.min(Math.max(200, num(args.max_chars) ?? READ_DEFAULT), READ_MAX);
    const infoOnly = args.info_only === true;
    const pages = str(args.pages);

    if (/^[wp]note:/i.test(ref)) {
      const { owner, id, kind } = await this.#note(source, ref);
      const [note, tree] = await Promise.all([this.deps.notes.get(owner, id), this.deps.notes.list(owner)]);
      if (!note) throw new Refusal(`No such note: ${ref}`);
      const byId = new Map(tree.map((n) => [n.id, n]));
      const markdown = noteToMarkdown(note.content, (noteId) => {
        const target = byId.get(noteId);
        return target ? { href: `${kind}:${noteId.slice(0, SHORT_ID)}`, title: target.title } : null;
      });
      const links = await this.deps.notes.backlinks(owner, id);
      const head = [
        `# ${note.title}`,
        `ref: ${kind}:${id.slice(0, SHORT_ID)} · path: ${pathOf(byId, id).join("/")} · updated_at: ${note.updatedAt} · ${markdown.length} chars`,
        ...(note.summary ? [`description: ${note.summary}`] : []),
        ...(links?.linked.length ? [`linked from: ${links.linked.map((b) => `${kind}:${b.id.slice(0, SHORT_ID)} ${b.title}`).join("; ")}`] : []),
        ...(tree.some((n) => n.parentId === id) ? [`children: ${tree.filter((n) => n.parentId === id).map((n) => `${kind}:${n.id.slice(0, SHORT_ID)} ${n.title}`).join("; ")}`] : []),
      ];
      if (infoOnly) return [...head, `outline: ${outline(markdown) || "(no headings)"}`].join("\n");
      return [...head, "", slice(markdown, offset, max)].join("\n");
    }

    if (/^res:/i.test(ref)) {
      const { storeId, key, backend } = await this.#resource(source, ref);
      const kind = await backend.kindOf(key);
      if (kind === "folder") return this.#list(source, { scope: "resources", parent: ref, limit: LIST_DEFAULT });
      if (!kind) throw new Refusal(`No such file: ${ref}`);
      const found = infoOnly ? null : await this.deps.resources.text(source.workspaceId, storeId, key);
      const meta = found?.resource ?? (await this.deps.resources.get(source.workspaceId, storeId, key));
      const head = [
        `# ${key}`,
        `ref: ${resourceRef(storeId, key)} · ${meta ? `${meta.mediaType}, ${meta.size} bytes${meta.pages ? `, ${meta.pages} pages` : ""}, ${meta.textChars} chars of text, version: ${meta.version}` : "not indexed yet"}`,
        ...(meta?.summary ? [`description: ${meta.summary}`] : []),
      ];
      if (infoOnly) {
        const text = (await this.deps.resources.text(source.workspaceId, storeId, key))?.text ?? "";
        return [...head, `outline: ${outline(text) || "(no headings)"}`].join("\n");
      }
      if (!found || !found.text) {
        const why = meta?.status === "skipped" || meta?.status === "failed" ? (meta.error ?? "no text could be read out of it") : "no text could be read out of it";
        return [...head, "", `(No text: ${why}. resource_write op=pull copies it into the project for other tools.)`].join("\n");
      }
      const text = pages ? pageRange(found.text, pages) : found.text;
      return [...head, "", slice(text, offset, max)].join("\n");
    }

    if (/^kb:/i.test(ref)) {
      const base = await this.#base(source, ref);
      if (!base.docId) return this.#list(source, { scope: "knowledge_bases", parent: ref, limit: LIST_DEFAULT });
      // Through the knowledge service: the text is a blob on the workspace's server (plan10 F1).
      const doc = await this.deps.knowledge.documentText(source.workspaceId, base.docId);
      if (!doc) throw new Refusal(`No such document: ${ref}. Use knowledge_list on the base.`);
      const text = doc.text ?? "";
      const head = [`# ${doc.name}`, `ref: ${baseRef(base.baseId)}/${base.docId.slice(0, SHORT_ID)} · ${doc.mediaType}, ${doc.size} bytes, ${text.length} chars`];
      if (infoOnly) return [...head, `outline: ${outline(text) || "(no headings)"}`].join("\n");
      return [...head, "", slice(pages ? pageRange(text, pages) : text, offset, max)].join("\n");
    }
    throw new Refusal(`Not a knowledge ref: ${ref}. Use wnote:, pnote:, res: or kb:.`);
  }

  // ---- note_write -------------------------------------------------------

  async #noteWrite(source: Source, args: Args): Promise<string> {
    const op = str(args.op);
    const markdown = typeof args.markdown === "string" ? args.markdown : null;
    const ifUpdatedAt = str(args.if_updated_at) ?? undefined;
    const deps = { notes: this.deps.notes, ...(this.deps.writeContent ? { writeContent: this.deps.writeContent } : {}) };

    if (op === "create") {
      const parentRef = str(args.parent);
      let owner: NoteOwner;
      let parentId: string;
      let kind: "wnote" | "pnote";
      if (parentRef) {
        ({ owner, id: parentId, kind } = await this.#note(source, parentRef));
      } else {
        // No parent: a top-level page of the workspace's shared notes.
        owner = { workspaceId: source.workspaceId };
        kind = "wnote";
        const root = await this.deps.notes.ensureRoot(owner, (await this.deps.workspaceName(source.workspaceId)) ?? "Workspace notes");
        parentId = root.id;
      }
      const title = (str(args.title) ?? "Untitled").slice(0, 200);
      const note = await this.deps.notes.create(owner, { parentId, title });
      if (!note) throw new Refusal("That parent page is gone.");
      if (markdown?.trim()) await writeOwnedNote(deps, owner, note.id, { content: markdownToNote(markdown) });
      await this.#changed(source, owner, note.id, "created");
      return `Created ${kind}:${note.id.slice(0, SHORT_ID)} "${title}".`;
    }

    const ref = str(args.ref);
    if (!ref) throw new Refusal(`op=${op} needs the note's ref.`);
    const { owner, id, kind } = await this.#note(source, ref);
    const current = await this.deps.notes.get(owner, id);
    if (!current) throw new Refusal(`No such note: ${ref}`);
    if (ifUpdatedAt && current.updatedAt !== new Date(ifUpdatedAt).toISOString()) {
      throw new Refusal(`${ref} changed since ${ifUpdatedAt} (now ${current.updatedAt}). Read it again before writing.`);
    }
    let content: NoteDoc;
    if (op === "append") {
      if (!markdown?.trim()) throw new Refusal("op=append needs markdown.");
      content = { ...current.content, content: [...(current.content.content ?? []), ...(markdownToNote(markdown).content ?? [])] };
    } else if (op === "replace") {
      content = markdownToNote(markdown ?? "");
    } else if (op === "edit") {
      const oldString = typeof args.old_string === "string" ? args.old_string : "";
      const newString = typeof args.new_string === "string" ? args.new_string : "";
      if (!oldString) throw new Refusal("op=edit needs old_string.");
      // On the lossless form: blocks Markdown cannot hold travel as snapshots
      // and come back as they were; only the text the agent named changes.
      const rich = richMarkdown(current.content, (doc) => noteToMarkdown(doc));
      const at = rich.indexOf(oldString);
      if (at === -1) throw new Refusal(`old_string was not found in ${ref}. Read the note again and copy the text exactly.`);
      if (rich.indexOf(oldString, at + 1) !== -1) throw new Refusal("old_string occurs more than once; include more of the text around it.");
      content = markdownToNote(rich.slice(0, at) + newString + rich.slice(at + oldString.length));
    } else {
      throw new Refusal(`Unknown op: ${op}`);
    }
    const outcome = await writeOwnedNote(deps, owner, id, { content, ...(ifUpdatedAt ? { ifUpdatedAt } : {}) });
    if (!outcome) throw new Refusal(`No such note: ${ref}`);
    if ("conflict" in outcome) throw new Refusal(`${ref} changed while writing (now ${outcome.conflict.updatedAt}). Read it again.`);
    await this.#changed(source, owner, id, "updated");
    return `Updated ${kind}:${id.slice(0, SHORT_ID)} "${outcome.note.title}" (updated_at ${outcome.note.updatedAt}).`;
  }

  async #changed(source: Source, owner: NoteOwner, noteId: string, change: "created" | "updated"): Promise<void> {
    if (typeof owner === "string") {
      const note = await this.deps.notes.get(owner, noteId);
      await this.deps.projectNoteChanged({
        type: "note.changed",
        projectId: source.projectId,
        noteId,
        change,
        updatedAt: note?.updatedAt ?? new Date().toISOString(),
      } as NoteChangedEvent);
    } else {
      this.deps.workspaceNoteChanged(source.workspaceId, noteId);
    }
  }

  // ---- resource_write ---------------------------------------------------

  async #resourceWrite(source: Source, args: Args): Promise<string> {
    const op = str(args.op);
    const ref = str(args.ref) ?? "";
    const { storeId, key, backend } = await this.#resource(source, ref, op === "mkdir");
    const ifMatch = str(args.if_match);
    const written = (k: string) => this.deps.resourceChanged(source.workspaceId, storeId, { kind: "written", key: k });

    const checkVersion = async () => {
      if (!ifMatch) return;
      const now = await currentVersion(backend, key);
      if (now !== null && now !== ifMatch) throw new Refusal(`${ref} changed since version ${ifMatch} (now ${now}). Read it again before writing.`);
    };

    switch (op) {
      case "write": {
        if (!TEXT_EXT.test(key)) throw new Refusal("op=write writes text files (.md, .txt, .csv, .json, …). Use edit for a Word file.");
        if (typeof args.content !== "string") throw new Refusal("op=write needs content.");
        if ((await backend.kindOf(key)) === "folder") throw new Refusal(`${ref} is a folder.`);
        await checkVersion();
        await backend.write(key, Buffer.from(args.content, "utf8"), mediaTypeOf(key), true);
        written(key);
        return `Wrote ${resourceRef(storeId, key)} (${Buffer.byteLength(args.content)} bytes).`;
      }
      case "edit": {
        const oldString = typeof args.old_string === "string" ? args.old_string : "";
        const newString = typeof args.new_string === "string" ? args.new_string : "";
        if (!oldString) throw new Refusal("op=edit needs old_string.");
        if (/\.pdf$/i.test(key)) throw new Refusal("A PDF is read-only here. Write a new document instead and say so.");
        if ((await backend.kindOf(key)) !== "file") throw new Refusal(`No such file: ${ref}`);
        await checkVersion();
        const bytes = await readBytes(backend, key);
        if (WORD_EXT.test(key)) {
          const out = await this.#editWord(key, bytes, oldString, newString);
          await backend.write(key, out, mediaTypeOf(key), true);
          written(key);
          return `Edited ${resourceRef(storeId, key)}: replaced the text, keeping the document's formatting.`;
        }
        if (!TEXT_EXT.test(key)) throw new Refusal("op=edit works on text files and .docx/.doc/.odt files. Pull other files into the project to change them.");
        const text = bytes.toString("utf8");
        const at = text.indexOf(oldString);
        if (at === -1) throw new Refusal(`old_string was not found in ${ref}. Read it again and copy the text exactly.`);
        if (text.indexOf(oldString, at + 1) !== -1) throw new Refusal("old_string occurs more than once; include more of the text around it.");
        const next = text.slice(0, at) + newString + text.slice(at + oldString.length);
        await backend.write(key, Buffer.from(next, "utf8"), mediaTypeOf(key), true);
        written(key);
        return `Edited ${resourceRef(storeId, key)}.`;
      }
      case "mkdir": {
        if (!key) throw new Refusal("Name the folder: res:<store>/<folder>.");
        await backend.mkdir(key);
        return `Made the folder ${resourceRef(storeId, key)}/.`;
      }
      case "move": {
        const destRaw = str(args.dest);
        if (!destRaw) throw new Refusal("op=move needs dest: the new path in the same store.");
        const dest = normalizeResourceKey(destRaw.replace(/^res:[^/]+\//i, ""));
        if (!dest) throw new Refusal(`Not a valid Resources path: ${destRaw}`);
        if (!(await backend.kindOf(key))) throw new Refusal(`No such file: ${ref}`);
        if (await backend.kindOf(dest)) throw new Refusal(`${dest} already exists.`);
        await checkVersion();
        await backend.move(key, dest);
        this.deps.resourceChanged(source.workspaceId, storeId, { kind: "removed", key });
        written(dest);
        return `Moved ${resourceRef(storeId, key)} to ${resourceRef(storeId, dest)}.`;
      }
      case "pull":
        return this.#pull(source, storeId, key, backend, str(args.dest));
      default:
        throw new Refusal(`Unknown op: ${op}`);
    }
  }

  async #pull(source: Source, storeId: string, key: string, backend: ResourceBackend, destRaw: string | null): Promise<string> {
    const tree = await this.deps.worktreeFor(source.threadId);
    if (!tree) throw new Refusal("This session has no working tree to pull into.");
    const kind = await backend.kindOf(key);
    if (!kind) throw new Refusal(`No such file: ${resourceRef(storeId, key)}`);
    const name = key.split("/").pop()!;
    const dest = (destRaw ?? name).replace(/^\/+/, "");
    const target = resolve(tree, dest);
    if (target !== tree && !target.startsWith(tree + sep)) throw new Refusal("dest must be inside the project.");
    if (await exists(target)) throw new Refusal(`${dest} already exists in the project; pick another dest.`);
    const files = kind === "file" ? [{ key, path: target }] : (await backend.walk(key, PULL_MAX_FILES + 1)).map((f) => ({ key: f.key, path: join(target, f.key.slice(key.length + 1)) }));
    if (files.length > PULL_MAX_FILES) throw new Refusal(`That folder holds more than ${PULL_MAX_FILES} files; pull a smaller one.`);
    let total = 0;
    for (const f of files) {
      const bytes = await readBytes(backend, f.key);
      total += bytes.length;
      if (total > FILE_MAX_BYTES * 4) throw new Refusal("That is too much to pull at once. Pull smaller folders separately.");
      await mkdir(dirname(f.path), { recursive: true });
      await writeFile(f.path, bytes, { flag: "wx" });
    }
    if (kind === "folder" && files.length === 0) await mkdir(target, { recursive: true });
    return `Pulled ${resourceRef(storeId, key)} into the project at ${relative(tree, target) || "."} (${files.length} ${files.length === 1 ? "file" : "files"}, ${total} bytes).`;
  }

  /** A Word file's text replaced in place by the doc kit, on a copy in a temp folder. */
  async #editWord(key: string, bytes: Buffer, find: string, text: string): Promise<Buffer> {
    const kit = this.deps.documents;
    if (!kit) throw new Refusal("Editing Word files is not set up on this server.");
    const dir = await mkdtemp(join(tmpdir(), "ucch-res-edit-"));
    try {
      const ext = key.slice(key.lastIndexOf("."));
      const file = join(dir, `doc${ext}`);
      await writeFile(file, bytes);
      const ops = JSON.stringify([{ op: "replace_text", find, text }]);
      let stdout: string;
      try {
        ({ stdout } = await run(kit.python, [join(kit.kitDir, "scripts", "doc_edit.py"), file, "--ops", ops, "--workspace", dir], {
          timeout: 120_000,
          maxBuffer: 4 * 1024 * 1024,
        }));
      } catch (error) {
        const e = error as { stderr?: string; message?: string };
        throw new Refusal(`The edit failed: ${(e.stderr || e.message || "").trim().split("\n").slice(-3).join(" ").slice(0, 500)}`);
      }
      let out = file;
      try {
        const parsed = JSON.parse(stdout) as { path?: string };
        if (typeof parsed.path === "string") out = resolve(dir, parsed.path);
      } catch (error) {
        if (error instanceof Refusal) throw error;
      }
      if (out !== file && /\.doc$/i.test(key)) throw new Refusal("A .doc is saved as .docx when edited; convert it first (pull, edit, upload).");
      return await readFile(out);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

// ---- helpers ------------------------------------------------------------

function resourceLine(r: IndexedResource, storeName?: string): string {
  const about = [r.mediaType, r.pages ? `${r.pages} p` : "", `${r.size} B`].filter(Boolean).join(", ");
  return `${resourceRef(r.storeId, r.key)}${storeName ? ` [${storeName}]` : ""} · ${about}${r.summary ? ` — ${r.summary}` : ""}`;
}

function clip(lines: string[], limit: number): string {
  if (lines.length <= limit) return lines.join("\n");
  return [...lines.slice(0, limit), `… ${lines.length - limit} more; narrow it with knowledge_search.`].join("\n");
}

function flat(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function pathOf(byId: Map<string, NoteSummary>, id: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  let current = byId.get(id);
  while (current && current.parentId !== null && !seen.has(current.id)) {
    seen.add(current.id);
    out.unshift(current.title);
    current = byId.get(current.parentId);
  }
  return out;
}

/** The slice asked for, and where the next one starts when there is more. */
export function slice(text: string, offset: number, max: number): string {
  if (offset >= text.length && text.length > 0) return `(offset ${offset} is past the end: ${text.length} chars)`;
  const part = text.slice(offset, offset + max);
  const end = offset + part.length;
  return end < text.length ? `${part}\n\n[… ${text.length - end} more chars: offset=${end}]` : part;
}

/** Headings, from Markdown `#` lines or the short title-like lines of extracted text. */
export function outline(text: string): string {
  const headings = text
    .split("\n")
    .filter((l) => /^#{1,4}\s+\S/.test(l))
    .map((l) => l.replace(/^#+\s*/, "").trim())
    .slice(0, 40);
  return headings.join(" | ");
}

/** `--- Page N` sections of extracted text, for `pages: "3-5"`. */
export function pageRange(text: string, range: string): string {
  const [from, to] = range.split("-").map(Number) as [number, number | undefined];
  const parts = text.split(/(?=^--- Page \d+)/m);
  if (parts.length <= 1) return text;
  const picked = parts.filter((p) => {
    const n = Number(/^--- Page (\d+)/.exec(p)?.[1]);
    return Number.isFinite(n) && n >= from && n <= (to ?? from);
  });
  return picked.length ? picked.join("") : `(No pages ${range}: the file has ${parts.filter((p) => p.startsWith("--- Page")).length})`;
}

async function currentVersion(backend: ResourceBackend, key: string): Promise<string | null> {
  const parent = key.includes("/") ? key.slice(0, key.lastIndexOf("/")) : "";
  const entry = (await backend.list(parent)).find((e) => e.key === key && e.kind === "file");
  return entry ? versionOf(entry.size ?? 0, entry.modifiedAt) : null;
}

async function readBytes(backend: ResourceBackend, key: string): Promise<Buffer> {
  const read = await backend.read(key);
  if (!read) throw new Refusal(`No such file: ${key}`);
  if (read.size > FILE_MAX_BYTES) {
    read.stream.destroy();
    throw new Refusal(`${key} is larger than ${FILE_MAX_BYTES / (1024 * 1024)} MB.`);
  }
  const chunks: Buffer[] = [];
  for await (const chunk of read.stream) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks);
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

const MEDIA: Record<string, string> = {
  md: "text/markdown",
  markdown: "text/markdown",
  txt: "text/plain",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  json: "application/json",
  html: "text/html",
  htm: "text/html",
  xml: "application/xml",
  yaml: "application/yaml",
  yml: "application/yaml",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  doc: "application/msword",
  odt: "application/vnd.oasis.opendocument.text",
  rtf: "application/rtf",
};

function mediaTypeOf(key: string): string {
  return MEDIA[key.slice(key.lastIndexOf(".") + 1).toLowerCase()] ?? "text/plain";
}

export { storeRef };
