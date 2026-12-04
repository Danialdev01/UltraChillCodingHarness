import type { FastifyReply } from "fastify";

/**
 * HTTP byte ranges for downloads and previews (plan10 F3): a video seeks, a
 * cut-off download resumes, and main only ever streams the bytes asked for,
 * from wherever the file is.
 *
 * One range only (`bytes=a-b`, `bytes=a-`, `bytes=-n`): browsers ask for one,
 * and a multipart answer is not worth its complexity here.
 */

export interface ByteRange {
  start: number;
  /** Inclusive, as in the header. */
  end: number;
}

/** The range to serve; null for the whole file; "unsatisfiable" for a 416. */
export function parseRange(header: string | undefined, size: number): ByteRange | null | "unsatisfiable" {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  // Several ranges, or another unit: serve the whole file, as the RFC allows.
  if (!m || (m[1] === "" && m[2] === "")) return null;
  if (size === 0) return "unsatisfiable";
  if (m[1] === "") {
    const suffix = Number(m[2]);
    if (suffix === 0) return "unsatisfiable";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (start >= size || end < start) return "unsatisfiable";
  return { start, end };
}

/** Sets the status and headers for `range` of a `size`-byte file; returns the bytes the body will carry. */
export function applyRange(reply: FastifyReply, range: ByteRange | null, size: number): number {
  reply.header("accept-ranges", "bytes");
  if (!range) {
    reply.header("content-length", size);
    return size;
  }
  const length = range.end - range.start + 1;
  reply.code(206).header("content-range", `bytes ${range.start}-${range.end}/${size}`).header("content-length", length);
  return length;
}

/** The 416 answer for a range past the end. */
export function unsatisfiable(reply: FastifyReply, size: number): FastifyReply {
  return reply.code(416).header("content-range", `bytes */${size}`).send();
}

/** `createReadStream` options for a range. */
export function streamRange(range: ByteRange | null): { start?: number; end?: number } {
  return range ? { start: range.start, end: range.end } : {};
}
