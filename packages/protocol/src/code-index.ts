import { z } from "zod";

/**
 * The code index (plan7): every project's main checkout indexed by
 * codebase-memory-mcp (CBM), queried by the server alone, and offered to
 * every harness -- native, Claude Code, Codex, OMP -- as the same small set
 * of read-only `code_*` tools. Agents never talk to CBM: the server fills in
 * the project, filters every path and edge to the session's own workspace,
 * and renders compact text.
 *
 * This module is what the harnesses and the server share: the tool names,
 * their descriptions and caps, the arguments the server accepts, and the
 * status and link views the web app reads. Each harness presents the
 * arguments in its own schema dialect (`packages/agent/src/tools/code-index.ts`
 * for OpenAI-strict JSON Schema, `packages/omp-bridge/src/tools/code-index.ts`
 * for MCP); the server validates every call against `CodeIndexToolArgs`.
 */

export const CODE_INDEX_TOOL_NAMES = [
  "code_search",
  "code_symbol",
  "code_outline",
  "code_trace",
  "code_architecture",
  "code_impact",
  "code_links",
] as const;
export type CodeIndexToolName = (typeof CODE_INDEX_TOOL_NAMES)[number];

export function isCodeIndexTool(name: string): name is CodeIndexToolName {
  return (CODE_INDEX_TOOL_NAMES as readonly string[]).includes(name);
}

/**
 * The tools that read or search files by hand, on every harness: Claude
 * Code's, the native loop's and OMP's. The usage report counts them per
 * turn (`turns.lookup_calls`), which is what the code index should lower
 * (plan7 §8). Codex reads through its shell, so its count stays zero.
 */
export const FILE_LOOKUP_TOOLS: readonly string[] = [
  "Read",
  "Grep",
  "Glob",
  "LS",
  "read_file",
  "grep",
  "glob",
  "list_dir",
  "read",
  "find",
  "ls",
];

export function isFileLookupTool(name: string): boolean {
  return FILE_LOOKUP_TOOLS.includes(name);
}

/** The most hits any answer lists, and its default. */
export const CODE_INDEX_MAX_HITS = 30;
export const CODE_INDEX_DEFAULT_HITS = 10;
/** The most tokens any answer may take (about 4 bytes each), and its default. */
export const CODE_INDEX_MAX_TOKENS = 6_000;
export const CODE_INDEX_DEFAULT_TOKENS = 2_500;
export const CODE_INDEX_MIN_TOKENS = 200;
/** The deepest a trace goes. */
export const CODE_INDEX_MAX_DEPTH = 5;

/**
 * One line per tool, identical on every harness. Short: they sit in the
 * cached tool block of every turn that has the tools.
 */
export const CODE_INDEX_TOOL_DESCRIPTIONS: Record<CodeIndexToolName, string> = {
  code_search:
    "Search this project's code index for symbols and text by name or pattern: ranked hits as project:path:line, kind, qualified name, optional signature. kind=symbol searches names, text searches file contents, auto (default) both. path narrows to a glob, e.g. src/**. Use it to locate code before reading files.",
  code_symbol:
    "One symbol by qualified or short name: its source, file:line, and its direct callers and callees. Cheaper than reading the whole file.",
  code_outline:
    "The symbols declared in a file (repository-relative path) or under a directory, with their lines, without reading the file.",
  code_trace:
    "The call path from or to a symbol: callers (inbound), callees (outbound) or both, depth 1-5. mode=data_flow follows arguments; cross_service follows HTTP, gRPC and async calls between services.",
  code_architecture:
    "The project's map: languages, packages, entry points, routes and module clusters. path limits it to a directory.",
  code_impact:
    "What a change affects: the callers of the given symbols, or of the symbols in the given files, tests included. With neither, the files this session changed.",
  code_links:
    "Links between this workspace's projects: which project and file calls an endpoint, topic or RPC, and which handler serves it, grouped by contract. contract filters, e.g. /users.",
};

/** CBM's project name for a UCCH project: never anything an agent supplies. */
export function codeIndexProjectName(projectId: string): string {
  return `ucch_${projectId}`;
}

/** The project id behind a CBM project name, or null for a name UCCH did not make. */
export function projectIdOfCodeIndexName(name: string): string | null {
  const match = /^ucch_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(name);
  return match ? match[1]!.toLowerCase() : null;
}

// -- Arguments the server accepts -------------------------------------------

/** Every tool's optional knobs. `project` is a UCCH project name from the workspace, never a CBM name or a path. */
const ProjectName = z.string().trim().min(1).max(200).nullish();
const Limit = z.number().int().min(1).max(CODE_INDEX_MAX_HITS).nullish();
const MaxTokens = z.number().int().min(CODE_INDEX_MIN_TOKENS).max(CODE_INDEX_MAX_TOKENS).nullish();
const Name = z.string().trim().min(1).max(500);
const RepoPath = z.string().trim().min(1).max(1024);

/**
 * The arguments of each tool, as the server validates them. `z.object`
 * strips every key it does not name, so a `repo_path` or a CBM name an
 * agent slips in never reaches CBM: the server builds CBM's arguments
 * itself.
 */
export const CodeIndexToolArgs = {
  code_search: z.object({
    response_format: z.enum(["concise", "detailed"]).nullish(),
    query: z.string().trim().min(1).max(400),
    kind: z.enum(["auto", "symbol", "text"]).nullish(),
    path: z.string().trim().min(1).max(400).nullish(),
    label: z.string().trim().min(1).max(60).nullish(),
    project: ProjectName,
    limit: Limit,
    max_tokens: MaxTokens,
  }),
  code_symbol: z.object({ name: Name, project: ProjectName, max_tokens: MaxTokens }),
  code_outline: z.object({ path: RepoPath, project: ProjectName, limit: Limit, max_tokens: MaxTokens }),
  code_trace: z.object({
    name: Name,
    direction: z.enum(["callers", "callees", "both"]).nullish(),
    mode: z.enum(["calls", "data_flow", "cross_service"]).nullish(),
    depth: z.number().int().min(1).max(CODE_INDEX_MAX_DEPTH).nullish(),
    project: ProjectName,
    limit: Limit,
    max_tokens: MaxTokens,
  }),
  code_architecture: z.object({ path: RepoPath.nullish(), project: ProjectName, max_tokens: MaxTokens }),
  code_impact: z.object({
    files: z.array(RepoPath).max(20).nullish(),
    symbols: z.array(Name).max(20).nullish(),
    depth: z.number().int().min(1).max(3).nullish(),
    project: ProjectName,
    limit: Limit,
    max_tokens: MaxTokens,
  }),
  code_links: z.object({ contract: z.string().trim().min(1).max(300).nullish(), project: ProjectName, limit: Limit, max_tokens: MaxTokens }),
} satisfies Record<CodeIndexToolName, z.ZodTypeAny>;

export type CodeIndexToolArgs = { [K in CodeIndexToolName]: z.infer<(typeof CodeIndexToolArgs)[K]> };

// -- Status ------------------------------------------------------------------

/**
 * A project's index: `none` before its first index, `queued`/`indexing`
 * while a job runs (the previous index, if any, keeps serving), `ready`,
 * `stale` when the checkout moved past what was indexed, `error` when the
 * last job failed for good, `disabled` when its workspace turned the index
 * off.
 */
export const CodeIndexState = z.enum(["none", "queued", "indexing", "ready", "stale", "error", "disabled"]);
export type CodeIndexState = z.infer<typeof CodeIndexState>;

/** A workspace's cross-project linking run. */
export const CodeIndexCrossState = z.enum(["never", "queued", "running", "ready", "error"]);
export type CodeIndexCrossState = z.infer<typeof CodeIndexCrossState>;

/**
 * Whether a project's index can answer: it is ready or stale, or a job is
 * re-indexing it while the previous index keeps serving.
 */
export function codeIndexServes(row: { state: CodeIndexState; indexedAt: string | Date | null }): boolean {
  if (row.state === "ready" || row.state === "stale") return true;
  return (row.state === "queued" || row.state === "indexing") && row.indexedAt !== null;
}

export interface CodeIndexProjectStatus {
  projectId: string;
  name: string;
  hash: string;
  state: CodeIndexState;
  /** Percent done while indexing, when CBM says. */
  progress: number | null;
  indexedSha: string | null;
  indexedAt: string | null;
  nodes: number | null;
  edges: number | null;
  sizeBytes: number | null;
  /** CBM's error as it came, e.g. `{ code: "resource_limit_exceeded", ... }`. */
  lastError: unknown;
}

export interface CodeIndexWorkspaceStatus {
  workspaceId: string;
  /** The server has a working CBM binary and the admin left the index on. */
  available: boolean;
  /** Why it is not available, in a sentence. */
  unavailableReason: string | null;
  /** The workspace's own switches. */
  enabled: boolean;
  linkProjects: boolean;
  /** Whether linking applies: a project workspace with two or more projects. */
  linkable: boolean;
  projects: CodeIndexProjectStatus[];
  cross: {
    state: CodeIndexCrossState;
    ranAt: string | null;
    edges: number | null;
    outcome: unknown;
  };
}

/** One end of a cross-project link. */
export interface CodeLinkEnd {
  projectId: string;
  projectName: string;
  projectHash: string;
  /** Repository-relative. */
  file: string;
  line: number | null;
  symbol: string;
}

/** One cross-project link: a caller in one project, the handler in another. */
export interface CodeLink {
  /** CROSS_HTTP_CALLS, CROSS_GRPC_CALLS, … */
  kind: string;
  /** What ties the two ends: `GET /users/{id}`, a topic, an RPC. */
  contract: string;
  from: CodeLinkEnd;
  to: CodeLinkEnd;
}

export interface CodeLinksView {
  links: CodeLink[];
  /** True when more matched than were returned. */
  truncated: boolean;
}

/** The admin card on Settings → Admin → Usage & resources. */
export interface ServerCodeIndexLive {
  available: boolean;
  version: string | null;
  unavailableReason: string | null;
  /** The bytes under CODE_INDEX_ROOT, or null where it cannot be read. */
  diskBytes: number | null;
  queue: { queued: number; running: number; held: boolean };
  /** Projects per state. */
  states: Partial<Record<CodeIndexState, number>>;
}
