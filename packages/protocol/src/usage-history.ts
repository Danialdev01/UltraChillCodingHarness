import type { TokenSplit } from "./usage-report.js";

/**
 * Usage history: each person's AI usage, one record per UTC day, written by
 * the server's daily job (`apps/server/src/usage-history.ts`) and kept after
 * the sessions it counts are deleted -- the turn log goes with its session,
 * this does not. Settings → Usage shows one's own, Admin → Usage anyone's,
 * and each person's records download as one JSON file for later reference.
 */

/** The shape of `UsageDay.breakdown` and the export; bump when it changes. */
export const USAGE_HISTORY_VERSION = 2;

/** How many days back the pages and the export read by default, and at most. */
export const USAGE_HISTORY_DEFAULT_DAYS = 30;
export const USAGE_HISTORY_MAX_DAYS = 366;

/** What a group of turns came to. */
export interface UsageDayFigures extends TokenSplit {
  /** Turns: one request each. */
  requests: number;
  /** Every token: input, output and both kinds of cache. */
  tokens: number;
  costUsd: number;
  /** Time the agent spent working: each ended turn's start to end. */
  timeSpentMs: number;
  /** Turns that ended in an error. */
  failed: number;
  toolCalls: number;
  toolErrors: number;
  /**
   * Tool output in bytes (plan12 Phase 0): what the model was given, and what
   * the tools produced before any clamp or capture; their difference is what
   * was kept out of the context. Records written before these were counted
   * read them as 0.
   */
  toolResultBytes: number;
  toolRawBytes: number;
  /** Outputs stored whole on the server instead of shown, and their size. */
  capturedOutputs: number;
  capturedBytes: number;
}

export interface UsageDayModel extends UsageDayFigures {
  /** As the provider names it; null for turns from before the model was recorded. */
  model: string | null;
}

export interface UsageDayProject extends UsageDayFigures {
  id: string;
  name: string;
  hash: string;
  workspaceId: string;
  workspaceName: string;
  /** Sessions that ran turns that day. */
  sessions: number;
}

export interface UsageDaySession extends UsageDayFigures {
  /** The thread's id: gone from the app once the session is deleted, kept here. */
  id: string;
  title: string;
  projectId: string;
  /** The harness: claude, codex, omp, native; null before it was recorded. */
  provider: string | null;
  /**
   * Its figures per model that day. The record's models, projects and totals
   * are sums of its sessions, so a session deleted later in the day is kept
   * whole when the day is written again.
   */
  models: UsageDayModel[];
  /** The day's first turn started, and its last one ended (or started, if it never ended). */
  firstAt: string;
  lastAt: string;
}

export interface UsageDayBreakdown {
  models: UsageDayModel[];
  projects: UsageDayProject[];
  sessions: UsageDaySession[];
}

/** Who the record is about, as they were when it was written. */
export interface UsageDayMeta {
  version: number;
  userEmail: string | null;
  userName: string | null;
  /** Always UTC: the day is a UTC calendar day. */
  timeZone: "UTC";
  generatedAt: string;
}

/** One person's usage on one day. */
export interface UsageDay {
  userId: string;
  /** `YYYY-MM-DD`, UTC. */
  day: string;
  /** False while the day is still running: today's record is refreshed hourly. */
  complete: boolean;
  totals: UsageDayFigures & { sessions: number; projects: number };
  breakdown: UsageDayBreakdown;
  meta: UsageDayMeta;
  updatedAt: string;
}

/** `GET /api/me/usage-history`, `GET /api/usage-history`: newest day first. */
export interface UsageHistoryResponse {
  days: UsageDay[];
  /** Who each record is about, for the admin view of every user. */
  users: { id: string; email: string | null; name: string | null }[];
  /** When the job last ran, null before its first run since the server started. */
  lastRunAt: string | null;
}

/** The per-person file: `GET .../usage-history/export`. */
export interface UsageHistoryExport {
  version: number;
  user: { id: string; email: string | null; name: string | null };
  exportedAt: string;
  from: string;
  to: string;
  days: UsageDay[];
}
