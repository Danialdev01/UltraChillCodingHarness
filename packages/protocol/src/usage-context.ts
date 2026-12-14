/**
 * The usage report's Context figures (plan12 Phase 0): how much input each
 * turn carried, how much of it came from the prompt cache, and how much tool
 * output reached the model against how much the tools produced. Shared by
 * Admin -> Usage and `scripts/usage-report.ts`, so the two always agree.
 * Plain (no zod): the browser imports it.
 */

/**
 * What filled the context, per harness and model (plan12 Phase 0): the
 * baseline every later saving is measured against. Bytes are tool output.
 */
export interface UsageContextRow {
  /** The thread's harness; `native` for threads from before the column. */
  provider: string;
  /** Null on turns recorded before the model was stored with them. */
  model: string | null;
  turns: number;
  /** Uncached input, input read from the prompt cache, and input written to it. */
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** What the turns wrote and cost: the replay set's token cost. */
  outputTokens: number;
  costUsd: number;
  /** Tool output the model was given. */
  toolResultBytes: number;
  /** Tool output as the tools produced it, before any clamp or capture. */
  toolRawBytes: number;
  /** Outputs stored whole on the server instead of shown, and their size. */
  capturedOutputs: number;
  capturedBytes: number;
}

/** The figures the Context card and `scripts/usage-report.ts` show for a set of turns. */
export interface UsageContextFigures {
  turns: number;
  /** Every input token (uncached, cache read and cache write) per turn; null with no turns. */
  inputPerTurn: number | null;
  /** `cache_read / (input + cache_read)`; null with no input. */
  cacheReadShare: number | null;
  /** Tool output given to the model per turn; null with no turns. */
  toolBytesPerTurn: number | null;
  /** What the tools produced and the model never saw: raw less given. */
  keptOutBytes: number;
}

/** Rows added up, whatever groups them: the totals line, one harness's rows. */
export function sumContextRows(rows: readonly UsageContextRow[]): Omit<UsageContextRow, "provider" | "model"> {
  const sum = { turns: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, costUsd: 0, toolResultBytes: 0, toolRawBytes: 0, capturedOutputs: 0, capturedBytes: 0 };
  for (const row of rows) {
    sum.turns += row.turns;
    sum.inputTokens += row.inputTokens;
    sum.cacheReadTokens += row.cacheReadTokens;
    sum.cacheWriteTokens += row.cacheWriteTokens;
    sum.outputTokens += row.outputTokens;
    sum.costUsd += row.costUsd;
    sum.toolResultBytes += row.toolResultBytes;
    sum.toolRawBytes += row.toolRawBytes;
    sum.capturedOutputs += row.capturedOutputs;
    sum.capturedBytes += row.capturedBytes;
  }
  return sum;
}

export function contextFigures(row: Omit<UsageContextRow, "provider" | "model">): UsageContextFigures {
  // The share as plan12 defines it: cache writes are neither fresh input nor a hit.
  const readable = row.inputTokens + row.cacheReadTokens;
  return {
    turns: row.turns,
    inputPerTurn: row.turns ? (readable + row.cacheWriteTokens) / row.turns : null,
    cacheReadShare: readable ? row.cacheReadTokens / readable : null,
    toolBytesPerTurn: row.turns ? row.toolResultBytes / row.turns : null,
    keptOutBytes: Math.max(0, row.toolRawBytes - row.toolResultBytes),
  };
}
