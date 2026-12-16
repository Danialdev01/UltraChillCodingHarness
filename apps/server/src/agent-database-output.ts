import type { OutputStore } from "@ucch/agent";
import { CAPTURE_THRESHOLD_BYTES } from "@ucch/protocol/plain";

/** Headers and statement status lines don't count against the entry limit. */
export async function pageOutput(
  outputs: OutputStore | undefined,
  threadId: string,
  tool: "db_query" | "code_search",
  lines: string[],
  entries: Set<number>,
  limit: number,
  maxBytes = CAPTURE_THRESHOLD_BYTES,
): Promise<string> {
  const full = lines.join("\n");
  const budget = Math.min(maxBytes, CAPTURE_THRESHOLD_BYTES - 1);
  if (entries.size <= limit && Buffer.byteLength(full) <= budget) return full;

  const page: string[] = [];
  let shown = 0;
  let entriesFull = false;
  let remaining = budget - 200;
  for (const [i, line] of lines.entries()) {
    const entry = entries.has(i);
    const bytes = Buffer.byteLength(line) + 1;
    if ((entry && (entriesFull || shown >= limit)) || bytes > remaining) {
      if (entry) entriesFull = true;
      continue;
    }
    remaining -= bytes;
    if (entry) shown++;
    page.push(line);
  }
  const count = entries.size - shown;
  const label = count ? `${count} more ${tool === "db_query" ? "rows" : "hits"}` : "More output";
  if (outputs) {
    try {
      const { id } = await outputs.store({ threadId, turnId: null, tool, title: tool === "db_query" ? "Database results" : "Code search results", text: full });
      return [...page, `${label}: output_search(query, output_id="${id}") or output_read(output_id="${id}", from_line=1)`].join("\n");
    } catch {
      // A completed query, especially a write, must never be retried for a storage failure.
    }
  }
  return [...page, `… ${label} left out: ${tool === "code_search" ? "raise max_tokens or narrow the request" : "narrow the query or use LIMIT/OFFSET"}.`].join("\n");
}
