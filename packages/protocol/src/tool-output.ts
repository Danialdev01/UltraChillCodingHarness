/**
 * Large tool output kept out of the context (plan12).
 *
 * A tool result over `CAPTURE_THRESHOLD_BYTES` is stored whole on the server
 * (`tool_outputs`, searchable), and the model is shown its head, a marker
 * naming the handle and what was hidden, and its tail. The marker tells the
 * model how to get the middle back: `output_search` and `output_read`.
 *
 * Shared by the native loop (`packages/agent/src/capture.ts`), the server's
 * store (`apps/server/src/agent-outputs.ts`) and the Claude Code / Codex
 * capture hook and wrapper (`packages/omp-bridge`), so all three show the
 * model the same thing.
 */

/** Output at or under this many bytes is passed through untouched. */
export const CAPTURE_THRESHOLD_BYTES = 8_192;
/** What the model sees of a captured output's start. */
export const CAPTURE_HEAD_BYTES = 3_072;
/** What the model sees of a captured output's end. */
export const CAPTURE_TAIL_BYTES = 2_048;
/** The most one output keeps on the server; the rest is noted, not stored. */
export const OUTPUT_MAX_STORED_BYTES = 5 * 1024 * 1024;
/** The most one thread keeps; over it, its oldest outputs go first. */
export const OUTPUT_THREAD_MAX_BYTES = 50 * 1024 * 1024;

/** The model's way back to what a marker hid. Both read-only. */
export const OUTPUT_TOOL_NAMES: readonly string[] = ["output_search", "output_read"];
/** The bridge's own request to store an output (the capture hook and wrapper): never a model tool. */
export const OUTPUT_STORE_REQUEST = "output_store";

/** `out_` and ten base32 characters. */
export const OUTPUT_HANDLE_PATTERN = /\bout_[a-z2-7]{10}\b/;

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** A new handle. Unique enough per thread; the store retries on a clash. */
export function newOutputHandle(): string {
  const bytes = new Uint8Array(10);
  globalThis.crypto.getRandomValues(bytes);
  let id = "out_";
  for (const byte of bytes) id += BASE32[byte & 31];
  return id;
}

/** The handle a result names, if any. */
export function outputHandleIn(text: string): string | null {
  return OUTPUT_HANDLE_PATTERN.exec(text)?.[0] ?? null;
}

/** Bytes as UTF-8, without Node's Buffer (this module is shared with the browser bundle's types). */
export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** Lines in a text: a trailing newline does not start another. */
export function lineCount(text: string): number {
  if (!text) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++;
  return text.endsWith("\n") ? lines - 1 : lines;
}

/** The marker line between head and tail. */
export function outputMarker(handle: string, hiddenBytes: number, hiddenLines: number): string {
  return (
    `… ${hiddenBytes.toLocaleString("en-US")} bytes (${hiddenLines.toLocaleString("en-US")} lines) hidden: ` +
    `output ${handle} — output_search(query, output_id) or output_read(output_id, from_line) …`
  );
}

export interface OutputExcerpt {
  /** Head, marker and tail: what the model is given. */
  content: string;
  hiddenBytes: number;
  hiddenLines: number;
}

/**
 * Head + marker + tail, cut at line boundaries so no line is split.
 *
 * The head takes whole lines up to `headBytes` and the tail whole lines up
 * to `tailBytes`. A first or last line longer than its budget on its own
 * (a minified bundle, one JSON blob) is the exception: it is cut at the
 * budget, because a line of 3 MB is not something the model can read anyway.
 */
export function outputExcerpt(
  text: string,
  handle: string,
  { headBytes = CAPTURE_HEAD_BYTES, tailBytes = CAPTURE_TAIL_BYTES }: { headBytes?: number; tailBytes?: number } = {},
): OutputExcerpt {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const bytes = encoder.encode(text);
  if (bytes.length <= headBytes + tailBytes) return { content: text, hiddenBytes: 0, hiddenLines: 0 };

  // Head: up to the last newline inside the budget, or the budget itself.
  let headEnd = bytes.lastIndexOf(10, headBytes - 1) + 1;
  if (headEnd <= 0) headEnd = headBytes;
  // Tail: from just after the first newline inside the last `tailBytes`.
  const tailFloor = bytes.length - tailBytes;
  let tailStart = bytes.indexOf(10, tailFloor - 1) + 1;
  if (tailStart <= 0 || tailStart >= bytes.length) tailStart = tailFloor;
  if (tailStart < headEnd) tailStart = headEnd;

  const head = decoder.decode(bytes.subarray(0, headEnd));
  const middle = decoder.decode(bytes.subarray(headEnd, tailStart));
  const tail = decoder.decode(bytes.subarray(tailStart));
  const hiddenBytes = tailStart - headEnd;
  const hiddenLines = lineCount(middle);
  const marker = outputMarker(handle, hiddenBytes, hiddenLines);
  return {
    content: `${head.endsWith("\n") ? head : `${head}\n`}\n${marker}\n\n${tail}`,
    hiddenBytes,
    hiddenLines,
  };
}
