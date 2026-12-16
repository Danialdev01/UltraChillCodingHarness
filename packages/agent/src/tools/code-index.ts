import { z } from "zod/v4";
import {
  CODE_INDEX_MAX_DEPTH,
  CODE_INDEX_MAX_HITS,
  CODE_INDEX_MAX_TOKENS,
  CODE_INDEX_MIN_TOKENS,
  CODE_INDEX_TOOL_DESCRIPTIONS,
  CODE_INDEX_TOOL_NAMES as NAMES,
} from "@ucch/protocol";
import { defineTool } from "../tool.js";

/**
 * The code index (plan7 §5), as native tools: every project's main
 * checkout indexed by codebase-memory-mcp, asked through the server
 * (`ToolContext.codeIndex`), which binds each call to the session's own
 * workspace, filters every path and renders compact text.
 *
 * The descriptions and caps are shared with the other harnesses from
 * `@ucch/protocol`; this file only states the arguments in the strict
 * dialect -- every field present, null when unset.
 */

export const CODE_INDEX_TOOL_NAMES: readonly string[] = NAMES;

const Project = z.string().min(1).max(200).nullable().describe("Another project of this workspace, by name. Null: this session's.");
const Limit = z.number().int().min(1).max(CODE_INDEX_MAX_HITS).nullable();
const MaxTokens = z.number().int().min(CODE_INDEX_MIN_TOKENS).max(CODE_INDEX_MAX_TOKENS).nullable();
const SymbolName = z.string().min(1).max(500).describe("A qualified or short symbol name.");

export const codeSearch = defineTool({
  name: "code_search",
  description: CODE_INDEX_TOOL_DESCRIPTIONS.code_search,
  permission: "read",
  inputSchema: z.strictObject({
    response_format: z.enum(["concise", "detailed"]).nullable().describe("Default concise. Detailed adds signatures and longer matches."),
    query: z.string().min(1).max(400),
    kind: z.enum(["auto", "symbol", "text"]).nullable(),
    path: z.string().min(1).max(400).nullable(),
    label: z.string().min(1).max(60).nullable().describe("Function, Method, Class, Route, ..."),
    project: Project,
    limit: Limit,
    max_tokens: MaxTokens,
  }),
  run: (args, ctx) => ctx.codeIndex!("code_search", args, ctx),
});

export const codeSymbol = defineTool({
  name: "code_symbol",
  description: CODE_INDEX_TOOL_DESCRIPTIONS.code_symbol,
  permission: "read",
  inputSchema: z.strictObject({ name: SymbolName, project: Project, max_tokens: MaxTokens }),
  run: (args, ctx) => ctx.codeIndex!("code_symbol", args, ctx),
});

export const codeOutline = defineTool({
  name: "code_outline",
  description: CODE_INDEX_TOOL_DESCRIPTIONS.code_outline,
  permission: "read",
  inputSchema: z.strictObject({
    path: z.string().min(1).max(1024),
    project: Project,
    limit: Limit,
    max_tokens: MaxTokens,
  }),
  run: (args, ctx) => ctx.codeIndex!("code_outline", args, ctx),
});

export const codeTrace = defineTool({
  name: "code_trace",
  description: CODE_INDEX_TOOL_DESCRIPTIONS.code_trace,
  permission: "read",
  inputSchema: z.strictObject({
    name: SymbolName,
    direction: z.enum(["callers", "callees", "both"]).nullable(),
    mode: z.enum(["calls", "data_flow", "cross_service"]).nullable(),
    depth: z.number().int().min(1).max(CODE_INDEX_MAX_DEPTH).nullable(),
    project: Project,
    limit: Limit,
    max_tokens: MaxTokens,
  }),
  run: (args, ctx) => ctx.codeIndex!("code_trace", args, ctx),
});

export const codeArchitecture = defineTool({
  name: "code_architecture",
  description: CODE_INDEX_TOOL_DESCRIPTIONS.code_architecture,
  permission: "read",
  inputSchema: z.strictObject({ path: z.string().min(1).max(1024).nullable(), project: Project, max_tokens: MaxTokens }),
  run: (args, ctx) => ctx.codeIndex!("code_architecture", args, ctx),
});

export const codeImpact = defineTool({
  name: "code_impact",
  description: CODE_INDEX_TOOL_DESCRIPTIONS.code_impact,
  permission: "read",
  inputSchema: z.strictObject({
    files: z.array(z.string().min(1).max(1024)).max(20).nullable(),
    symbols: z.array(SymbolName).max(20).nullable(),
    depth: z.number().int().min(1).max(3).nullable(),
    project: Project,
    limit: Limit,
    max_tokens: MaxTokens,
  }),
  run: (args, ctx) => ctx.codeIndex!("code_impact", args, ctx),
});

export const codeLinks = defineTool({
  name: "code_links",
  description: CODE_INDEX_TOOL_DESCRIPTIONS.code_links,
  permission: "read",
  inputSchema: z.strictObject({
    contract: z.string().min(1).max(300).nullable(),
    project: Project,
    limit: Limit,
    max_tokens: MaxTokens,
  }),
  run: (args, ctx) => ctx.codeIndex!("code_links", args, ctx),
});

export const codeIndexTools = [codeSearch, codeSymbol, codeOutline, codeTrace, codeArchitecture, codeImpact, codeLinks] as const;
