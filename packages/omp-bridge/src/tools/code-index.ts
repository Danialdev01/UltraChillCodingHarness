import { z } from "zod";
import {
  CODE_INDEX_MAX_DEPTH,
  CODE_INDEX_MAX_HITS,
  CODE_INDEX_MAX_TOKENS,
  CODE_INDEX_MIN_TOKENS,
  CODE_INDEX_TOOL_DESCRIPTIONS,
  type CodeIndexToolName,
} from "@ucch/protocol";
import { callCollaboration } from "../spawn.js";
import { tool } from "./tool.js";
import { failure } from "../call.js";

/**
 * The code index (plan7 §5) for Claude Code and Codex: the same seven
 * read-only tools a native turn has (`packages/agent/src/tools/code-index.ts`),
 * with the same descriptions, each answered by the server over the
 * scheduler socket and bound to this turn's session. The server resolves
 * the project and filters every answer; nothing here names a CBM project
 * or a path to index.
 */
const Project = z.string().min(1).max(200).optional().describe("Another project of this workspace, by name. Default: this session's.");
const Limit = z.number().int().min(1).max(CODE_INDEX_MAX_HITS).optional();
const MaxTokens = z.number().int().min(CODE_INDEX_MIN_TOKENS).max(CODE_INDEX_MAX_TOKENS).optional();
const SymbolName = z.string().min(1).max(500).describe("A qualified or short symbol name.");

const shapes: Record<CodeIndexToolName, z.ZodRawShape> = {
  code_search: {
    response_format: z.enum(["concise", "detailed"]).optional().describe("Default concise. Detailed adds signatures and longer matches."),
    query: z.string().min(1).max(400),
    kind: z.enum(["auto", "symbol", "text"]).optional(),
    path: z.string().min(1).max(400).optional(),
    label: z.string().min(1).max(60).optional().describe("Function, Method, Class, Route, ..."),
    project: Project,
    limit: Limit,
    max_tokens: MaxTokens,
  },
  code_symbol: { name: SymbolName, project: Project, max_tokens: MaxTokens },
  code_outline: { path: z.string().min(1).max(1024), project: Project, limit: Limit, max_tokens: MaxTokens },
  code_trace: {
    name: SymbolName,
    direction: z.enum(["callers", "callees", "both"]).optional(),
    mode: z.enum(["calls", "data_flow", "cross_service"]).optional(),
    depth: z.number().int().min(1).max(CODE_INDEX_MAX_DEPTH).optional(),
    project: Project,
    limit: Limit,
    max_tokens: MaxTokens,
  },
  code_architecture: { path: z.string().min(1).max(1024).optional(), project: Project, max_tokens: MaxTokens },
  code_impact: {
    files: z.array(z.string().min(1).max(1024)).max(20).optional(),
    symbols: z.array(SymbolName).max(20).optional(),
    depth: z.number().int().min(1).max(3).optional(),
    project: Project,
    limit: Limit,
    max_tokens: MaxTokens,
  },
  code_links: { contract: z.string().min(1).max(300).optional(), project: Project, limit: Limit, max_tokens: MaxTokens },
};

export const codeIndexTools = (Object.keys(shapes) as CodeIndexToolName[]).map((name) =>
  tool({
    name,
    description: CODE_INDEX_TOOL_DESCRIPTIONS[name],
    inputSchema: shapes[name],
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (args, ctx) => {
      const outcome = await callCollaboration(ctx.config, name, args, "the code index needs a UCCH turn");
      return "error" in outcome ? failure(outcome.error) : { content: [{ type: "text" as const, text: outcome.text }] };
    },
  }),
);
