import type { BrowserImage, BrowserProvider } from "@ucch/browser/tools";
import type { DomainEvent } from "@ucch/protocol";
import type { z } from "zod/v4";
import type { Complete } from "./completion.js";
import type { Executor } from "./executor.js";
import type { DocumentsProvider } from "./documents.js";
import type { ResearchProvider } from "./research.js";
import type { UploadStaging } from "./uploads.js";
import type { WebProvider } from "./web.js";

/**
 * What a tool is and what it is given.
 *
 * Separate from the registry so the two can refer to each other without a
 * cycle: every tool module imports `defineTool` from here, and the registry
 * imports the tools. Putting both halves in one file made the registry
 * import its own importers, which is fragile even where it happens to work.
 */

/**
 * Large tool output kept out of the context (plan12): the server's
 * `tool_outputs` store, bound per turn. `store` keeps a whole output and
 * returns its handle; `call` answers `output_search` and `output_read`,
 * scoped to the calling thread (another thread's handle reads as not found).
 */
export interface OutputStore {
  store(input: {
    threadId: string;
    turnId: string | null;
    /** The tool that produced it, e.g. `bash`. */
    tool: string;
    /** The command, URL or path, for the search results' labels. */
    title: string;
    text: string;
  }): Promise<{ id: string; bytes: number; lines: number }>;
  call(name: string, args: Record<string, unknown>, context: Pick<ToolContext, "threadId" | "turnId" | "toolUseId" | "signal">): Promise<ToolResult>;
}

/** What a tool is given when it runs. */
export interface ToolContext {
  /** The hidden-output store (plan12); absent in headless runs and tests without a database. */
  outputs?: OutputStore;
  coordination?: (name: string, args: Record<string, unknown>, context: Pick<ToolContext, "threadId" | "turnId" | "toolUseId" | "signal">) => Promise<ToolResult>;
  /**
   * The workspace's knowledge -- notes, Resources, knowledge bases -- for the
   * `knowledge_*`, `note_write` and `resource_write` tools. Bound by the
   * server to the session's own workspace, like `coordination`.
   */
  knowledge?: (name: string, args: Record<string, unknown>, context: Pick<ToolContext, "threadId" | "turnId" | "toolUseId" | "signal">) => Promise<ToolResult>;
  /**
   * The workspace's saved database connections, for `db_*`. Bound by the
   * server, which holds the credentials and asks a person before any
   * statement that may write.
   */
  database?: (name: string, args: Record<string, unknown>, context: Pick<ToolContext, "threadId" | "turnId" | "toolUseId" | "signal">) => Promise<ToolResult>;
  /**
   * The code index, for the `code_*` tools (plan7 §5). Bound by the server
   * to the session's own workspace, like `knowledge`.
   */
  codeIndex?: (name: string, args: Record<string, unknown>, context: Pick<ToolContext, "threadId" | "turnId" | "toolUseId" | "signal">) => Promise<ToolResult>;
  /**
   * Image generation, for `image_generate`. Bound by the server, which holds
   * the key that pays and knows the session's worktree; `onProgress` reports
   * how far the one call has got. Absent withholds the tool.
   */
  images?: ImageGenerator;
  /**
   * The turn owner's enabled skills, for `use_skill`: a skill's
   * instructions by name, null when there is no such enabled skill, or why
   * it may not be loaded (the person did not allow it).
   * Bound by the server to the turn's owner. Absent withholds the tool.
   */
  skills?: (name: string) => Promise<string | null | { error: string }>;
  /**
   * The project's environment variables, for `env_*`. Bound by the server,
   * which holds the values and asks a person before every use. Absent
   * withholds the tools.
   */
  env?: (name: string, args: Record<string, unknown>, context: Pick<ToolContext, "threadId" | "turnId" | "toolUseId" | "signal">) => Promise<ToolResult>;
  projectId: string;
  threadId: string;
  turnId: string;
  toolUseId: string;
  executor: Executor;
  /** Aborted when the turn is cancelled. Threaded into every subprocess. */
  signal: AbortSignal;
  /** For `file.changed` and `terminal.output`, which tools produce as they act. */
  emit(event: DomainEvent): Promise<void>;
  /** For `web_search`, which is a sub-call to the same provider. */
  apiKey: string;
  model: string;
  /**
   * The model call itself, injected rather than imported: the provider's
   * HTTP client lives on the server side of the package boundary.
   */
  complete: Complete;
  /** Sub-calls run with no tools, so this can never recurse past 1. */
  depth: number;
  /**
   * How `web_search` reaches the web. Injected so the backend can be swapped
   * without touching the tool's schema, which is in the cached prefix.
   */
  web: WebProvider;
  /**
   * The research pipeline -- search, read, browse -- bound to this turn's
   * key. Present only on a research turn; the research tools say so when it
   * is not, which cannot happen through the registry but can through a test.
   */
  research?: ResearchProvider;
  /**
   * The document toolchain and its vision call, bound to this turn's key.
   * Present only on a documentation turn; the document tools say so when
   * it is not.
   */
  documents?: DocumentsProvider;
  /**
   * Files the person attached, staged outside the workspace until placed.
   * Absent when the harness has no staging configured, which `attach_upload`
   * reports rather than assuming.
   */
  uploads?: UploadStaging;
  /**
   * The project's shared headless Chromium, bound to this agent's session
   * (`@ucch/browser`). Absent when the server has no browser or the
   * workspace turned it off; the registry then offers no browser tools.
   */
  browser?: BrowserProvider;
}

/** What `image_generate` asks the server for. */
export interface ImageRequest {
  prompt: string;
  /** "1:1", "16:9", ...; null leaves it to the model. */
  aspectRatio: string | null;
  /** A picture in the workspace to edit or restyle, relative to its root. */
  referenceImage: string | null;
}

export type ImageGenerator = (
  request: ImageRequest,
  context: Pick<ToolContext, "threadId" | "turnId" | "toolUseId" | "signal"> & {
    onProgress?: (progress: number, stage: string) => void;
  },
) => Promise<ToolResult>;

/** A picture a tool produced, shown to a model that can see (`TurnInput.supportsImages`). */
export type ToolImage = BrowserImage;

export interface ToolResult {
  /** Native loop only. Never serialized into tool events. */
  fileRead?: { key: string; fingerprint: string };
  /** Exactly what the model sees. Never empty -- several providers reject that. */
  content: string;
  isError?: boolean;
  /** For the chat UI only. Never sent to the model. */
  display?: { title?: string; path?: string; language?: string };
  /**
   * Pictures for the model, beside `content`: a tool message carries text
   * only, so the loop follows the results with one user message holding
   * them. `content` must still say what each is and where it was saved.
   */
  images?: ToolImage[];
  /**
   * The tool's whole output before it was clamped, when it was (plan12):
   * the loop decides whether to store it out of the context. Never sent to
   * the model, never persisted in the event log.
   */
  raw?: string;
  /** Set by the loop when the output was captured: its `out_…` handle. */
  outputId?: string;
  /** Set by the loop: the raw output's size in bytes, for the turn's counters. */
  rawBytes?: number;
}

/**
 * Whether a call may overlap its siblings.
 *
 * The model asks for several tools at once and the loop has always run them
 * all together, which is right for reads and wrong for everything else: two
 * `edit_file` calls on one path interleave, and the file that lands is
 * whichever finished second. `exclusive` drains the in-flight pool, runs
 * alone, and holds the barrier until its result is committed.
 */
export type ExecutionMode = "safe" | "exclusive";

export interface Tool<I> {
  name: string;
  description: string;
  inputSchema: z.ZodType<I>;
  permission: "read" | "write" | "exec";
  /**
   * Defaults from `permission`: reads overlap, writes and shell commands do
   * not. Set it only where a tool contradicts its own permission -- a read
   * that mutates a cache, a write that is genuinely independent.
   */
  executionMode?: ExecutionMode;
  timeoutMs?: number;
  run(input: I, ctx: ToolContext): Promise<ToolResult>;
}

/** A tool's mode, or the conservative answer for a tool that is not there. */
export function executionModeOf(tool: Tool<unknown> | undefined): ExecutionMode {
  if (!tool) return "exclusive";
  return tool.executionMode ?? (tool.permission === "read" ? "safe" : "exclusive");
}

/**
 * A tool whose input type is not known at the use site.
 *
 * The loop parses arguments as `unknown` and hands them to the tool's own
 * schema, so `Tool<unknown>` would be wrong in the other direction: the tool
 * body legitimately knows its input type. `any` is confined to this alias.
 */
export type AnyTool = Tool<any>;

/** Identity, but it infers `I` from the schema so `run` is typed for free. */
export function defineTool<I>(tool: Tool<I>): Tool<I> {
  return tool;
}

