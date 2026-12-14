import { CAPTURE_THRESHOLD_BYTES, OUTPUT_TOOL_NAMES, outputExcerpt, utf8Bytes } from "@ucch/protocol/plain";
import type { OutputStore } from "./tool.js";

/**
 * Large tool output kept out of the context (plan12, Phase 2).
 *
 * A result over `CAPTURE_THRESHOLD_BYTES` is stored whole on the server and
 * the model is shown its head, a marker naming the handle, and its tail
 * (`outputExcerpt`, shared with the server and the bridge so every harness
 * shows the same thing). `output_search` and `output_read` get the middle
 * back on demand, so the bulk of a 40 KB test log is paid for once, by the
 * store, rather than on every request for the rest of the session.
 *
 * Done once, by the loop, before the result is appended: the excerpt is what
 * the event log records, so a replay sends exactly the bytes the model saw
 * and the prompt cache holds across turns.
 */

/**
 * Tools whose output is never captured.
 *
 * `read_file` takes line ranges already, so the model has a better way back
 * than a handle; the output tools are that way back themselves, and storing
 * their replies would hide a search result behind another search.
 */
const SKIP: readonly string[] = ["read_file", ...OUTPUT_TOOL_NAMES];

/** Longest title stored with an output: a label for search results, not the call. */
const TITLE_CHARS = 200;

/** What capture reads and writes of a result: a `ToolResult` or the loop's `ToolOutcome`. */
export interface Capturable {
  content: string;
  /** The whole output when `content` was clamped; consumed here. */
  raw?: string;
  images?: readonly unknown[];
  outputId?: string;
  rawBytes?: number;
}

export interface CaptureOptions {
  /** The bound store; absent means nothing is stored and the clamp stands. */
  store?: OutputStore | undefined;
  threadId: string;
  turnId: string | null;
  /** The tool's name, for the skip list and the stored row. */
  tool: string;
  /** The command, URL or path, from `outputTitle`. */
  title: string;
  /** Where a failed store is reported; it is never the model's problem. */
  onError?: (error: unknown) => void;
}

/** Whether a result of this tool, at this size, is stored rather than shown. */
export function shouldCapture(tool: string, result: Pick<Capturable, "images">, bytes: number): boolean {
  if (bytes <= CAPTURE_THRESHOLD_BYTES) return false;
  if (SKIP.includes(tool)) return false;
  // A result carrying pictures is described by its text; cutting that text
  // would leave the picture captioned by a marker.
  if (result.images?.length) return false;
  return true;
}

/**
 * Stores a large result and replaces its content with head + marker + tail.
 *
 * Mutates and returns `result`. Always sets `rawBytes` (the size before any
 * clamp or capture, for the turn's counters) and always deletes `raw`, which
 * must reach neither the model nor the event log. Fails open: when there is
 * no store, or the store throws, `content` is left as the tool's clamp made
 * it, which is exactly what the model got before capture existed.
 */
export async function captureResult<R extends Capturable>(result: R, options: CaptureOptions): Promise<R> {
  const full = result.raw ?? result.content;
  delete result.raw;
  const bytes = utf8Bytes(full);
  result.rawBytes = bytes;
  if (!options.store || !shouldCapture(options.tool, result, bytes)) return result;

  try {
    const stored = await options.store.store({
      threadId: options.threadId,
      turnId: options.turnId,
      tool: options.tool,
      title: options.title,
      text: full,
    });
    result.content = outputExcerpt(full, stored.id).content;
    result.outputId = stored.id;
  } catch (error) {
    options.onError?.(error);
  }
  return result;
}

/**
 * What a stored output is labelled with: the command, URL, path or query the
 * call was made with, else the tool's name. Takes the call's arguments as
 * parsed JSON (or the raw string, which is parsed here).
 */
export function outputTitle(tool: string, args: unknown): string {
  let parsed = args;
  if (typeof args === "string") {
    try {
      parsed = JSON.parse(args);
    } catch {
      parsed = null;
    }
  }
  if (parsed && typeof parsed === "object") {
    const record = parsed as Record<string, unknown>;
    for (const key of ["command", "url", "path", "query", "sql", "pattern", "task"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) return clip(value.trim());
    }
  }
  return tool;
}

function clip(text: string): string {
  const line = text.replace(/\s+/g, " ");
  return line.length <= TITLE_CHARS ? line : `${line.slice(0, TITLE_CHARS - 1)}…`;
}
