/**
 * What kind of failure ended a turn, from what the provider or its CLI said.
 * It decides whether the turn is tried again by itself (`turn-retry.ts` in
 * the server), so a message that matches nothing is `unknown` and is not.
 */
export const FAILURE_CATEGORIES = ["transient", "limit", "auth", "request", "crash", "unknown"] as const;
export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];

/** The kinds worth trying again: a short outage, or an agent program that died. */
export function isRetryableFailure(category: FailureCategory): boolean {
  return category === "transient" || category === "crash";
}

/** A model request the provider refused or dropped, with what it said about trying again. */
export class ProviderRequestError extends Error {
  /** The HTTP status; null when the connection itself failed or broke. */
  readonly status: number | null;
  /** How long the provider asked to wait (`Retry-After`), in ms. */
  readonly retryAfterMs: number | null;

  constructor(message: string, options: { status?: number | null; retryAfterMs?: number | null; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ProviderRequestError";
    this.status = options.status ?? null;
    this.retryAfterMs = options.retryAfterMs ?? null;
  }
}

/** A `Retry-After` header in ms: seconds, or an HTTP date. Null for neither, and for a time gone by. */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | null {
  const text = value?.trim();
  if (!text) return null;
  if (/^\d+(?:\.\d+)?$/.test(text)) return Math.ceil(Number(text) * 1_000);
  const at = Date.parse(text);
  return Number.isFinite(at) && at > now ? at - now : null;
}

const LIMIT = /usage limit|spend(?:ing)? (?:limit|cap)|quota exceeded|insufficient[_ ](?:quota|credits)|out of credits|requires more credits|credit limit|key limit|billing|payment required/i;
const AUTH =
  /sign-in has expired|sign in (?:again|to)|session expired|token (?:has )?expired|could not be refreshed|invalid_grant|authentication|unauthori[sz]ed|permission_error|forbidden|invalid api key|run \/login|not logged in/i;
const REQUEST =
  /invalid_request|bad request|context (?:length|window)|prompt is too long|too full for this message|model[^\n]{0,60}(?:not found|not supported|does not exist|not available)|unknown (?:option|argument|model)|unexpected argument|content policy|\bENOENT\b|command not found/i;
const TRANSIENT =
  /\blink closed\b|overloaded|rate.?limit|too many requests|timed? ?out|timeout|\bECONN(?:RESET|REFUSED|ABORTED)\b|\bEPIPE\b|\bEAI_AGAIN\b|\bENETUNREACH\b|\bEHOSTUNREACH\b|\bENOTFOUND\b|CONNECTION_(?:CLOSED|ENDED|DESTROYED)|CONNECT_TIMEOUT|socket hang up|connection (?:was |has been )?(?:reset|closed|error|refused|terminated|lost|failed)|terminated|fetch failed|network error|error sending request|stream (?:disconnected|error|closed|ended)|disconnected before completion|premature close|other side closed|internal server error|server[_ ]error|api_error|bad gateway|service unavailable|gateway time|temporarily unavailable|at capacity|high demand|exceeded retry limit/i;
const CRASH = /\b(?:claude|codex|omp|agy|antigravity)\b[^\n]{0,40}\b(?:exited|crashed|stopped unexpectedly)|\bexited (?:with|on) (?:signal|SIG|code)/i;

/** The HTTP status a message names, only where it reads as one: never any three digits. */
function statusIn(message: string): number | null {
  const match =
    /\b(?:api error|error code|status(?: code)?|http|openrouter|anonrouter|error)\b["']?\s*[:=(]?\s*(?:http\s*)?([45]\d\d)\b/i.exec(message) ??
    /\b([45]\d\d)\s+(?:too many requests|unauthori[sz]ed|forbidden|bad request|not found|payment required|internal server error|bad gateway|service unavailable|gateway time)/i.exec(message) ??
    /\bhttp_([45]\d\d)\b/i.exec(message);
  return match ? Number(match[1]) : null;
}

function byStatus(status: number): FailureCategory | null {
  if (status === 401 || status === 403) return "auth";
  if (status === 402) return "limit";
  if (status === 408 || status === 409 || status === 425 || status === 429 || status >= 500) return "transient";
  if (status >= 400) return "request";
  return null;
}

/**
 * The category of a failed turn. `limit` is the provider's own word that its
 * usage limit was reached; `status` the response's, when there was one.
 */
export function classifyFailure(message: string, known: { limit?: boolean | undefined; status?: number | null | undefined } = {}): FailureCategory {
  if (known.limit) return "limit";
  if (known.status) {
    // A provider says "out of credits" under more statuses than 402.
    if (LIMIT.test(message) && known.status !== 429) return "limit";
    const category = byStatus(known.status);
    if (category) return category;
  }
  if (LIMIT.test(message)) return "limit";
  if (AUTH.test(message)) return "auth";
  const status = statusIn(message);
  const category = status ? byStatus(status) : null;
  if (category) return category;
  if (REQUEST.test(message)) return "request";
  if (TRANSIENT.test(message)) return "transient";
  if (CRASH.test(message)) return "crash";
  return "unknown";
}
