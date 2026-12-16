import { z } from "zod";
import { callCollaboration } from "../spawn.js";
import { tool } from "./tool.js";
import { failure } from "../call.js";

/**
 * The workspace's knowledge -- notes, Resources, knowledge bases -- for
 * Claude Code and Codex: the same five tools a native turn has
 * (`packages/agent/src/tools/knowledge.ts`), each answered by the server
 * over the scheduler socket, bound to this turn's session.
 */
const Ref = z.string().min(3).max(1200);
const Scope = z.enum(["all", "workspace_notes", "project_notes", "resources", "knowledge_bases"]);

const definitions: { name: string; description: string; readOnly: boolean; inputSchema: z.ZodRawShape }[] = [
  {
    name: "knowledge_list",
    readOnly: true,
    description:
      "List what a folder of the workspace knowledge catalog holds: pages under a note (parent = wnote:/pnote: ref), files in a Resources folder (parent = res:<store>/<folder>), or a knowledge base's documents (parent = kb:<base>). No parent lists the scope's top level. Refs and one-line descriptions only.",
    inputSchema: { scope: Scope.exclude(["all"]), parent: Ref.optional(), limit: z.number().int().min(1).max(200).optional() },
  },
  {
    name: "knowledge_search",
    readOnly: true,
    description:
      'Search the workspace\'s knowledge -- shared notes, this project\'s notes, Resources files (PDF and Office text too) and knowledge bases -- for ranked refs with snippets. Words match as prefixes; "phrases", -exclude, tag:#x and path:Folder work on notes.',
    inputSchema: {
      response_format: z.enum(["concise", "detailed"]).optional().describe("Default concise. Detailed adds longer snippets."),
      query: z.string().min(1).max(400),
      scope: Scope.optional(),
      limit: z.number().int().min(1).max(30).optional(),
    },
  },
  {
    name: "knowledge_read",
    readOnly: true,
    description:
      'Read one item by ref: a note as Markdown with links and backlinks, a file or document as text, a slice at a time (offset/max_chars, default 8000; pages:"3-5" for a PDF). info_only returns size, type, pages, description, outline and version only -- use it first on a large file.',
    inputSchema: {
      ref: Ref,
      offset: z.number().int().min(0).optional(),
      max_chars: z.number().int().min(200).max(40_000).optional(),
      pages: z.string().regex(/^\d+(-\d+)?$/).optional(),
      info_only: z.boolean().optional(),
    },
  },
  {
    name: "note_write",
    readOnly: false,
    description:
      "Change a workspace note (wnote:) or project note (pnote:) in Markdown; [[Title]] links a page. op=create (parent, title, markdown; no parent = top level of the workspace notes), append (markdown), edit (old_string once -> new_string), replace (markdown). if_updated_at from knowledge_read refuses a page changed since.",
    inputSchema: {
      op: z.enum(["create", "append", "edit", "replace"]),
      ref: Ref.optional(),
      parent: Ref.optional(),
      title: z.string().max(200).optional(),
      markdown: z.string().max(400_000).optional(),
      old_string: z.string().max(100_000).optional(),
      new_string: z.string().max(100_000).optional(),
      if_updated_at: z.string().max(40).optional(),
    },
  },
  {
    name: "resource_write",
    readOnly: false,
    description:
      "Change a file in the workspace's Resources (ref res:<store>/<path>): op=write a text file with content; edit old_string once -> new_string in a text or Word (.docx/.odt) file, keeping its formatting; mkdir; move to dest; pull copies it into this project at dest. PDFs are read-only. if_match (version from knowledge_read) refuses a file changed since.",
    inputSchema: {
      op: z.enum(["write", "edit", "mkdir", "move", "pull"]),
      ref: Ref,
      content: z.string().max(2_000_000).optional(),
      old_string: z.string().max(100_000).optional(),
      new_string: z.string().max(100_000).optional(),
      dest: z.string().max(1024).optional(),
      if_match: z.string().max(200).optional(),
    },
  },
];

export const knowledgeTools = definitions.map(({ readOnly, ...definition }) =>
  tool({
    ...definition,
    annotations: { readOnlyHint: readOnly, openWorldHint: false },
    run: async (args, ctx) => {
      const outcome = await callCollaboration(ctx.config, definition.name, args);
      return "error" in outcome ? failure(outcome.error) : { content: [{ type: "text" as const, text: outcome.text }] };
    },
  }),
);
