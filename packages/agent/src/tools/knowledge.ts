import { z } from "zod/v4";
import { defineTool } from "../tool.js";

/**
 * The workspace's knowledge, as tools: its shared notes, this project's
 * notes, its Resources files (PDFs, Office documents, text) and its
 * knowledge bases. The prompt carries only a catalog -- one line per item,
 * by ref -- and these fetch what a task needs, so nothing is read into the
 * context that the task does not use.
 *
 * Every item has one ref:
 *   wnote:<id>             a page of the workspace's shared notes
 *   pnote:<id>             a page of this project's notes
 *   res:<storeId>/<key>    a file in Resources
 *   kb:<baseId>/<docId>    a document in a knowledge base
 *
 * The server does the work (`ToolContext.knowledge`), bound to the session's
 * own workspace: a ref from another workspace is simply not found.
 */

const Ref = z.string().min(3).max(1200).describe("An item's ref from the knowledge catalog or a search, e.g. wnote:<id>, res:<storeId>/<key>.");
const Scope = z.enum(["all", "workspace_notes", "project_notes", "resources", "knowledge_bases"]);

export const KNOWLEDGE_READ_TOOLS = ["knowledge_list", "knowledge_search", "knowledge_read"] as const;
export const KNOWLEDGE_WRITE_TOOLS = ["note_write", "resource_write"] as const;
export const KNOWLEDGE_TOOL_NAMES: readonly string[] = [...KNOWLEDGE_READ_TOOLS, ...KNOWLEDGE_WRITE_TOOLS];

export const knowledgeList = defineTool({
  name: "knowledge_list",
  description:
    "List what is inside a folder the knowledge catalog folded away: the pages under a note (parent = its ref), the files in a Resources folder (parent = res:<storeId>/<folder>), or a knowledge base's documents (parent = kb:<baseId>). Null parent lists the top level of the scope. Returns refs with one-line descriptions, never contents.",
  permission: "read",
  inputSchema: z.strictObject({
    scope: Scope.exclude(["all"]),
    parent: Ref.nullable(),
    limit: z.number().int().min(1).max(200).nullable(),
  }),
  run: (args, ctx) => ctx.knowledge!("knowledge_list", args, ctx),
});

export const knowledgeSearch = defineTool({
  name: "knowledge_search",
  description:
    'Search the workspace\'s knowledge -- shared notes, this project\'s notes, Resources files (text read out of PDFs and Office files too) and knowledge bases -- and get ranked refs with a short snippet each. Words match as prefixes; "quoted phrases", -exclude, tag:#x and path:Folder work on notes. Read a hit with knowledge_read.',
  permission: "read",
  inputSchema: z.strictObject({
    response_format: z.enum(["concise", "detailed"]).nullable().describe("Default concise. Detailed adds longer snippets."),
    query: z.string().min(1).max(400),
    scope: Scope.nullable(),
    limit: z.number().int().min(1).max(30).nullable(),
  }),
  run: (args, ctx) => ctx.knowledge!("knowledge_search", args, ctx),
});

export const knowledgeRead = defineTool({
  name: "knowledge_read",
  description:
    "Read one item by ref. Notes come back as Markdown with their links and backlinks; files and knowledge-base documents as their text, a slice at a time (offset/max_chars, default 8000 characters; pages:\"3-5\" for a PDF). info_only=true returns only size, type, pages, description, heading outline and version -- check that first for a large file.",
  permission: "read",
  inputSchema: z.strictObject({
    ref: Ref,
    offset: z.number().int().min(0).nullable(),
    max_chars: z.number().int().min(200).max(40_000).nullable(),
    pages: z.string().regex(/^\d+(-\d+)?$/).nullable(),
    info_only: z.boolean().nullable(),
  }),
  run: (args, ctx) => ctx.knowledge!("knowledge_read", args, ctx),
});

export const noteWrite = defineTool({
  name: "note_write",
  description:
    "Change a note in the workspace's shared notes (wnote:) or this project's notes (pnote:), in Markdown; [[Title]] links a page. op=create makes a page under parent with title and markdown; append adds markdown at the end; edit replaces old_string (which must occur once) with new_string; replace swaps the whole body. Pass if_updated_at from knowledge_read to refuse when someone changed the page since.",
  permission: "write",
  inputSchema: z.strictObject({
    op: z.enum(["create", "append", "edit", "replace"]),
    ref: Ref.nullable(),
    parent: Ref.nullable(),
    title: z.string().max(200).nullable(),
    markdown: z.string().max(400_000).nullable(),
    old_string: z.string().max(100_000).nullable(),
    new_string: z.string().max(100_000).nullable(),
    if_updated_at: z.string().max(40).nullable(),
  }),
  run: (args, ctx) => ctx.knowledge!("note_write", args, ctx),
});

export const resourceWrite = defineTool({
  name: "resource_write",
  description:
    "Change a file in the workspace's Resources. op=write creates or overwrites a text file (ref res:<storeId>/<key>) with content; edit replaces old_string (once) with new_string in a text file or a Word file (.docx/.odt), keeping its formatting; mkdir makes a folder; move renames ref to dest; pull copies ref into this project at dest (a project path) so other tools can work on it. PDFs are read-only. Pass if_match (the version from knowledge_read) to refuse a file changed since.",
  permission: "write",
  inputSchema: z.strictObject({
    op: z.enum(["write", "edit", "mkdir", "move", "pull"]),
    ref: Ref,
    content: z.string().max(2_000_000).nullable(),
    old_string: z.string().max(100_000).nullable(),
    new_string: z.string().max(100_000).nullable(),
    dest: z.string().max(1024).nullable(),
    if_match: z.string().max(200).nullable(),
  }),
  run: (args, ctx) => ctx.knowledge!("resource_write", args, ctx),
});

export const knowledgeTools = [knowledgeList, knowledgeSearch, knowledgeRead, noteWrite, resourceWrite];
