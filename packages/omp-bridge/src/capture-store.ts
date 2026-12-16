import { readFile } from "node:fs/promises";
import {
  CAPTURE_THRESHOLD_BYTES, OUTPUT_HANDLE_PATTERN, OUTPUT_MAX_STORED_BYTES,
  OUTPUT_STORE_REQUEST, outputExcerpt, outputMarker, utf8Bytes,
} from "@ucch/protocol/plain";
import { callCollaboration } from "./spawn.js";

/** Undefined means the caller should keep the original output. */
export async function capture(tool: string, title: string, text: string, rawBytes = utf8Bytes(text),
  overflow?: { omitted: number; newlines: number }) {
  const path = process.env.UCCH_BRIDGE_ENV_FILE;
  if (!path || rawBytes <= CAPTURE_THRESHOLD_BYTES) return;
  try {
    const env = JSON.parse(await readFile(path, "utf8"));
    const schedulerSock = env.UCCH_SCHEDULER_SOCK;
    const leaseToken = env.UCCH_BRIDGE_TOKEN;
    if (typeof schedulerSock !== "string" || typeof leaseToken !== "string") return;

    const bytes = Buffer.from(text);
    let limit = Math.min(bytes.length, OUTPUT_MAX_STORED_BYTES);
    const args = { tool, title: title.slice(0, 256), text: "", raw_bytes: rawBytes };
    // Control characters can expand sixfold on the wire. Leave room for the envelope.
    const budget = 12_000_000 - 256 - utf8Bytes(JSON.stringify(leaseToken));
    for (;;) {
      while (limit && (bytes[limit]! & 0xc0) === 0x80) limit--;
      if (!limit) return;
      args.text = bytes.toString("utf8", 0, limit);
      if (utf8Bytes(JSON.stringify(args)) < budget) break;
      limit = Math.floor(limit / 2);
    }
    const result = await callCollaboration({ schedulerSock, leaseToken }, OUTPUT_STORE_REQUEST, args, undefined, 2500);
    if ("error" in result) return;
    const { id } = JSON.parse(result.text);
    if (typeof id !== "string" || id.match(OUTPUT_HANDLE_PATTERN)?.[0] !== id) return;
    const excerpt = outputExcerpt(text, id);
    if (!overflow) return excerpt.content;
    // The wrapper only retained a prefix and tail. Account for the missing middle.
    let missingLines = overflow.newlines;
    for (const byte of bytes) if (byte === 10) missingLines--;
    return excerpt.content.replace(
      outputMarker(id, excerpt.hiddenBytes, excerpt.hiddenLines),
      outputMarker(id, excerpt.hiddenBytes + overflow.omitted, excerpt.hiddenLines + missingLines),
    );
  } catch {
    return;
  }
}
