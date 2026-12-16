import { z } from "zod";

import type { UsageContextRow } from "./usage-context.js";
import { USAGE_BILLING, USAGE_RANGES } from "./usage-ranges.js";

/**
 * Settings → Admin → Usage: what a workspace's agents cost, how well their
 * turns went, over one time range. `GET /api/workspaces/:id/usage-report`.
 */

export const UsageRange = z.enum(USAGE_RANGES);
export type UsageRange = z.infer<typeof UsageRange>;

export const UsageBilling = z.enum(USAGE_BILLING);
export type UsageBilling = z.infer<typeof UsageBilling>;

/** Tokens split the way `TokenUsage` counts them: input is the uncached part only. */
export interface TokenSplit {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface UsageTotals extends TokenSplit {
  costUsd: number;
  /** Turns: one request each. */
  requests: number;
  /** Every token: input, output and both kinds of cache. */
  tokens: number;
}

export interface UsageModelRow extends TokenSplit {
  /** Null on turns recorded before the model was stored with them. */
  model: string | null;
  costUsd: number;
  requests: number;
  tokens: number;
}

export interface UsageBucket {
  /** Start of the bucket, ISO. */
  t: string;
  /** Cost per model in the bucket; the key `""` is the unknown model. */
  byModel: Record<string, number>;
  /**
   * Tokens and requests per model, keyed as `byModel`: subscription turns
   * (Claude Code, Codex) and free routes cost $0, so only these show them.
   */
  tokensByModel?: Record<string, number>;
  requestsByModel?: Record<string, number>;
  requests: number;
  /** Every token in the bucket, as `UsageTotals.tokens`. */
  tokens: number;
  /** The input split, for a per-bucket cache hit rate; absent in older reports. */
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface UsageProjectRow {
  id: string;
  hash: string;
  name: string;
  /** The workspace the project is in: a report can span several. */
  workspaceHash: string;
  workspaceKind: "project" | "session";
  costUsd: number;
  requests: number;
  /** Every token the project's turns used; absent in older reports. */
  tokens?: number;
  /** Sessions with a turn in the range. */
  runs: number;
}

export interface UsageHealth {
  /** Turns that ended in the range, by how. */
  ended: number;
  failed: number;
  /** Mean length of the ended turns that recorded when they ended; null with none. */
  avgTurnMs: number | null;
  toolCalls: number;
  toolErrors: number;
  /** Sessions with a turn in the range. */
  sessions: number;
  outputTokens: number;
  /**
   * How runs came out of the done gate (plan13 Phase B); absent in older
   * reports. A run OMP or Antigravity continues in follow-up turns counts
   * once. Runs the gate did not check are not in here.
   */
  gate?: UsageGate;
}

export interface UsageGate {
  /** Runs the gate checked. */
  runs: number;
  /** Passed without being sent back. */
  firstTry: number;
  /** Passed after one or more rounds. */
  fixed: number;
}

/**
 * One harness's turns, with or without the code index's tools (plan7 §8):
 * the two cohorts the A/B gate compares. Per-turn means are the totals
 * divided by `turns`.
 */
export interface UsageCodeIndexCohort {
  /** The thread's harness; `native` for threads from before the column. */
  provider: string;
  /** The turns were offered the `code_*` tools. */
  codeIndex: boolean;
  turns: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  toolCalls: number;
  /** Of `toolCalls`, the reads and searches by hand (Read, Grep, Glob, ...). */
  lookupCalls: number;
  /** Turns that failed, and tool calls that came back as errors. */
  failedTurns: number;
  toolErrors: number;
  costUsd: number;
}

export interface UsageReport {
  range: UsageRange;
  /** The turns counted, by who pays: every figure below, the month card's too. */
  billing: UsageBilling;
  /** `[from, to)`, ISO. */
  from: string;
  to: string;
  bucket: "hour" | "day";
  timeZone: string;
  totals: UsageTotals;
  /** The same length of time just before `from`. */
  previous: { costUsd: number; requests: number; tokens: number; inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
  models: UsageModelRow[];
  series: UsageBucket[];
  projects: UsageProjectRow[];
  health: UsageHealth;
  /** Turns with and without the code index, per harness, in the range. */
  codeIndex: UsageCodeIndexCohort[];
  /** Input and tool output per harness and model, in the range; absent in older reports. */
  context?: UsageContextRow[];
  /** The month so far and the last seven days, whatever the range: the budget card. */
  month: {
    costUsd: number;
    last7DaysUsd: number;
    /** Days since the first turn this month, at most the days so far. */
    daysOfData: number;
    daysLeft: number;
  };
}
