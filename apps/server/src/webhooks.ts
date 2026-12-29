import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { and, asc, count, desc, eq, inArray, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import { projects, threads, users, webhookDeliveries, webhooks, workspaceMembers, workspaces, type Database } from "@ucch/db";
import { BlockedAddressError, isBlocked, isLoopbackAddress, publicRequest } from "@ucch/agent";
import type { DomainEvent } from "@ucch/protocol";
import type { EventBus, Publication } from "./bus.js";
import { decryptSecret, encryptSecret } from "./crypto.js";

/**
 * Webhooks: another application's address, told when something happens in a
 * person's sessions (Settings -> API access, documentation/api.md).
 *
 * A notice names what happened -- ids, status, cost, a link -- and never what
 * was said: no prompt, answer, title, code or error text. The application
 * asks the API for those with its key. Notices wait in the database, so a
 * restart sends what was left; one may arrive twice, with the same id.
 */

export const WEBHOOK_EVENTS = [
  "session.created",
  "turn.started",
  "turn.completed",
  "turn.failed",
  "permission.requested",
  "choice.requested",
  "run.waiting",
  "run.finished",
  "review.completed",
  "review.failed",
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

const WEBHOOKS_PER_USER = 10;
const WEBHOOK_SECRET_PREFIX = "whsec_";
const TIMEOUT_MS = 10_000;
const MINUTE = 60_000;
/** The wait after each failed try: eight tries, over about a day. */
export const RETRY_DELAYS_MS = [1, 5, 30, 120, 300, 480, 480].map((minutes) => minutes * MINUTE);
/** Deliveries in a row that ran out of tries before the webhook is paused. */
export const FAILURES_BEFORE_PAUSE = 20;
const KEEP_DELIVERIES_MS = 14 * 24 * 60 * MINUTE;
const POLL_MS = 15_000;
const MAX_IN_FLIGHT = 20;
/** One slow address must not hold every slot. */
const MAX_IN_FLIGHT_PER_WEBHOOK = 4;

export interface WebhookSummary {
  id: string;
  name: string;
  url: string;
  events: WebhookEvent[];
  workspaceId: string | null;
  enabled: boolean;
  pausedReason: string | null;
  createdAt: string;
}

export interface DeliverySummary {
  id: string;
  event: string;
  status: "pending" | "delivered" | "failed";
  attempts: number;
  responseStatus: number | null;
  error: string | null;
  createdAt: string;
  nextAttemptAt: string | null;
}

export interface WebhookInput {
  name: string;
  url: string;
  events: WebhookEvent[];
  workspaceId: string | null;
}

/** What a notice says of an event besides where it happened, or null for one nobody is told of. */
export function noticeOf(event: DomainEvent): { event: WebhookEvent; data: Record<string, unknown> } | null {
  switch (event.type) {
    case "thread.created":
      return { event: "session.created", data: {} };
    case "turn.started":
      return { event: "turn.started", data: { turnId: event.turnId, model: event.model ?? null } };
    case "agent.turn_completed":
      return { event: "turn.completed", data: { turnId: event.turnId, stopReason: event.stopReason, costUsd: event.costUsd } };
    case "agent.turn_failed":
      return { event: "turn.failed", data: { turnId: event.turnId, usageLimit: event.limit === true } };
    case "agent.permission_requested":
      return { event: "permission.requested", data: { turnId: event.turnId, requestId: event.requestId, toolName: event.toolName } };
    case "agent.choice_requested":
      return { event: "choice.requested", data: { requestId: event.requestId, kind: event.kind } };
    case "run.waiting":
      return { event: "run.waiting", data: { runId: event.runId, reason: event.reason, resumeAt: event.resumeAt ?? null } };
    case "run.finished":
      return { event: "run.finished", data: { runId: event.runId, status: event.status } };
    case "review.completed":
      return {
        event: "review.completed",
        data: { reviewId: event.reviewId, findings: event.findings.length, costUsd: event.costUsd },
      };
    case "review.failed":
      return { event: "review.failed", data: { reviewId: event.reviewId } };
    default:
      return null;
  }
}

/** `UCCH-Signature`: when it was signed, and the HMAC-SHA256 of `<time>.<body>`. */
function signature(secret: string, body: string, seconds: number): string {
  return `t=${seconds},v1=${createHmac("sha256", secret).update(`${seconds}.${body}`).digest("hex")}`;
}

/** Why an address cannot be a webhook's, or null. */
export function webhookUrlRefusal(raw: string, production: boolean): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "enter a full address, such as https://example.com/hooks/ucch";
  }
  if (url.protocol !== "https:" && (production || url.protocol !== "http:")) return "the address must start with https://";
  if (url.username || url.password) return "the address cannot carry a user name or password; check the signature instead";
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && blockedFor(production)(host)) return "the address is private; UCCH sends only to public ones";
  return null;
}

/** Private addresses are refused; in development an application on the same machine may be told. */
const blockedFor = (production: boolean) => (address: string) => isBlocked(address) && (production || !isLoopbackAddress(address));

export interface WebhookOptions {
  /** Encrypts signing secrets; without it no webhook can be made. */
  secretKey: string | undefined;
  production: boolean;
  origin: string;
  onError(error: unknown, message: string): void;
  now?: () => number;
  /** For tests: resolve names without DNS, and say which addresses are refused. */
  resolve?: (host: string) => Promise<string[]>;
  blocked?: (address: string) => boolean;
}

export class WebhookService {
  readonly #inFlight = new Map<string, string>();
  readonly #stopped = new AbortController();
  #timers: NodeJS.Timeout[] = [];
  #untap: (() => void) | null = null;
  /** Notices are written one after another, so they are sent in the order things happened. */
  #writing: Promise<unknown> = Promise.resolve();
  #pumping = false;
  #again = false;

  constructor(
    private readonly db: Database,
    private readonly options: WebhookOptions,
  ) {}

  get #now(): number {
    return this.options.now?.() ?? Date.now();
  }

  get available(): boolean {
    return Boolean(this.options.secretKey);
  }

  start(bus: Pick<EventBus, "tap">): void {
    this.#untap = bus.tap((publication) => {
      if (!noticeOf(publication.event)) return;
      this.#writing = this.#writing
        .then(() => this.enqueue(publication))
        .catch((error: unknown) => this.options.onError(error, "could not queue a webhook notice"));
    });
    const poll = setInterval(() => void this.pump(), POLL_MS);
    const sweep = setInterval(() => void this.sweep().catch((error: unknown) => this.options.onError(error, "could not clear old webhook deliveries")), 60 * MINUTE);
    this.#timers = [poll, sweep];
    for (const timer of this.#timers) timer.unref();
    void this.pump();
  }

  /** What is being sent is left pending, for the next process. */
  async stop(): Promise<void> {
    this.#untap?.();
    for (const timer of this.#timers) clearInterval(timer);
    await this.#writing;
    this.#stopped.abort();
  }

  // -- Settings ---------------------------------------------------------------

  async list(userId: string): Promise<WebhookSummary[]> {
    const rows = await this.db.select().from(webhooks).where(eq(webhooks.userId, userId)).orderBy(asc(webhooks.createdAt));
    return rows.map(summaryOf);
  }

  /** Makes a webhook; its signing secret is in this answer and in no other. */
  async create(userId: string, input: WebhookInput): Promise<{ webhook: WebhookSummary; secret: string } | { error: string }> {
    const refusal = await this.#refusal(userId, input);
    if (refusal) return { error: refusal };
    const [held] = await this.db.select({ n: count() }).from(webhooks).where(eq(webhooks.userId, userId));
    if ((held?.n ?? 0) >= WEBHOOKS_PER_USER) return { error: `at most ${WEBHOOKS_PER_USER} webhooks per account` };
    const secret = newSecret();
    const [row] = await this.db
      .insert(webhooks)
      .values({ userId, ...input, secretEncrypted: encryptSecret(secret, this.options.secretKey!) })
      .returning();
    return { webhook: summaryOf(row!), secret };
  }

  /** Null for a webhook that is not theirs. */
  async update(userId: string, id: string, change: Partial<WebhookInput> & { enabled?: boolean }): Promise<WebhookSummary | { error: string } | null> {
    const refusal = await this.#refusal(userId, change);
    if (refusal) return { error: refusal };
    const [row] = await this.db
      .update(webhooks)
      // Turned on again, it starts with a clean count.
      .set({ ...change, ...(change.enabled === undefined ? {} : { failures: 0, pausedReason: null }) })
      .where(and(eq(webhooks.id, id), eq(webhooks.userId, userId)))
      .returning();
    if (!row) return null;
    if (change.enabled === false) await this.#dropPending(id, "the webhook was turned off");
    return summaryOf(row);
  }

  async remove(userId: string, id: string): Promise<boolean> {
    const rows = await this.db.delete(webhooks).where(and(eq(webhooks.id, id), eq(webhooks.userId, userId))).returning({ id: webhooks.id });
    return rows.length > 0;
  }

  /** A new signing secret; the old one signs nothing from here on. */
  async rotate(userId: string, id: string): Promise<{ secret: string } | { error: string } | null> {
    if (!this.options.secretKey) return { error: NO_SECRET_KEY };
    const secret = newSecret();
    const rows = await this.db
      .update(webhooks)
      .set({ secretEncrypted: encryptSecret(secret, this.options.secretKey) })
      .where(and(eq(webhooks.id, id), eq(webhooks.userId, userId)))
      .returning({ id: webhooks.id });
    return rows.length > 0 ? { secret } : null;
  }

  async deliveries(userId: string, id: string): Promise<DeliverySummary[] | null> {
    if (!(await this.#owned(userId, id))) return null;
    const rows = await this.db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.webhookId, id))
      .orderBy(desc(webhookDeliveries.createdAt))
      .limit(50);
    return rows.map(deliveryOf);
  }

  /** Sends a test notice now, once, whether or not the webhook is on; the outcome is the answer. */
  async test(userId: string, id: string): Promise<DeliverySummary | null> {
    const webhook = await this.#owned(userId, id);
    if (!webhook) return null;
    const deliveryId = randomUUID();
    const payload = JSON.stringify({ id: deliveryId, event: "test", createdAt: new Date(this.#now).toISOString(), data: {} });
    const outcome = await this.#post(webhook, { id: deliveryId, event: "test", payload });
    const [row] = await this.db
      .insert(webhookDeliveries)
      .values({
        id: deliveryId,
        webhookId: id,
        event: "test",
        payload,
        status: outcome.ok ? "delivered" : "failed",
        attempts: 1,
        responseStatus: outcome.status,
        error: outcome.error,
        finishedAt: new Date(this.#now),
      })
      .returning();
    return deliveryOf(row!);
  }

  /** Sends a finished delivery again, under the same id. */
  async resend(userId: string, id: string, deliveryId: string): Promise<DeliverySummary | { error: string } | null> {
    const webhook = await this.#owned(userId, id);
    if (!webhook) return null;
    if (!webhook.enabled) return { error: "turn the webhook on first" };
    const [row] = await this.db
      .update(webhookDeliveries)
      .set({ status: "pending", attempts: 0, nextAttemptAt: new Date(this.#now), responseStatus: null, error: null, finishedAt: null })
      .where(and(eq(webhookDeliveries.id, deliveryId), eq(webhookDeliveries.webhookId, id), ne(webhookDeliveries.status, "pending")))
      .returning();
    if (!row) return null;
    void this.pump();
    return deliveryOf(row);
  }

  // -- Sending ----------------------------------------------------------------

  /** Writes a notice for every webhook that asked for it and whose owner may see the session. */
  async enqueue({ projectId, threadId, event }: Pick<Publication, "projectId" | "threadId" | "event">): Promise<void> {
    const notice = noticeOf(event);
    if (!notice) return;
    const targets = (
      await this.db
        .select({ id: webhooks.id, events: webhooks.events, workspaceId: projects.workspaceId, project: projects.hash, projectName: projects.name, workspace: workspaces.hash })
        .from(webhooks)
        .innerJoin(users, and(eq(users.id, webhooks.userId), isNull(users.suspendedAt)))
        .innerJoin(projects, eq(projects.id, projectId))
        .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
        .innerJoin(workspaceMembers, and(eq(workspaceMembers.workspaceId, projects.workspaceId), eq(workspaceMembers.userId, webhooks.userId)))
        .where(and(eq(webhooks.enabled, true), or(isNull(webhooks.workspaceId), eq(webhooks.workspaceId, projects.workspaceId))))
    ).filter((row) => row.events.includes(notice.event));
    if (targets.length === 0) return;

    const about = threadId ?? ("threadId" in event ? event.threadId : null);
    const [thread] = about
      ? await this.db.select({ id: threads.id, hash: threads.hash, parent: threads.parentThreadId }).from(threads).where(eq(threads.id, about)).limit(1)
      : [];
    // A subagent's work is told as its parent's.
    if (thread?.parent) return;

    const now = new Date(this.#now);
    const origin = this.options.origin.replace(/\/+$/, "");
    await this.db.insert(webhookDeliveries).values(
      targets.map((target) => {
        const id = randomUUID();
        const page = `${origin}/${target.workspace}/p/${target.project}`;
        return {
          id,
          webhookId: target.id,
          event: notice.event,
          projectId,
          nextAttemptAt: now,
          createdAt: now,
          payload: JSON.stringify({
            id,
            event: notice.event,
            createdAt: now.toISOString(),
            workspaceId: target.workspaceId,
            project: { id: projectId, hash: target.project, name: target.projectName },
            session: thread ? { id: thread.id, hash: thread.hash } : null,
            url: thread ? `${page}/${thread.hash}` : page,
            data: notice.data,
          }),
        };
      }),
    );
    void this.pump();
  }

  /** Starts sending what is due, as far as there is room. */
  async pump(): Promise<void> {
    if (this.#pumping) {
      this.#again = true;
      return;
    }
    this.#pumping = true;
    try {
      do {
        this.#again = false;
        if (this.#stopped.signal.aborted || this.#inFlight.size >= MAX_IN_FLIGHT) return;
        const due = await this.db
          .select({ delivery: webhookDeliveries, webhook: webhooks })
          .from(webhookDeliveries)
          .innerJoin(webhooks, and(eq(webhooks.id, webhookDeliveries.webhookId), eq(webhooks.enabled, true)))
          .where(and(eq(webhookDeliveries.status, "pending"), lte(webhookDeliveries.nextAttemptAt, new Date(this.#now))))
          .orderBy(asc(webhookDeliveries.nextAttemptAt), asc(webhookDeliveries.createdAt))
          .limit(500);
        for (const { delivery, webhook } of due) {
          if (this.#inFlight.size >= MAX_IN_FLIGHT) break;
          if (this.#inFlight.has(delivery.id)) continue;
          if ([...this.#inFlight.values()].filter((id) => id === webhook.id).length >= MAX_IN_FLIGHT_PER_WEBHOOK) continue;
          this.#inFlight.set(delivery.id, webhook.id);
          void this.#attempt(webhook, delivery)
            .catch((error: unknown) => {
              if (!this.#stopped.signal.aborted) this.options.onError(error, "a webhook delivery failed");
              return false;
            })
            .then((settled) => {
              this.#inFlight.delete(delivery.id);
              // After an error of our own the row is still due: the next poll takes it, not a tight loop.
              if (settled) void this.pump();
            });
        }
      } while (this.#again);
    } catch (error) {
      this.options.onError(error, "could not read the webhook deliveries that are due");
    } finally {
      this.#pumping = false;
    }
  }

  /** Whether the outcome was written. */
  async #attempt(webhook: WebhookRow, listed: DeliveryRow): Promise<boolean> {
    // Read again now that it is claimed: the list may be from just before its last try was written.
    const [delivery] = await this.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, listed.id)).limit(1);
    if (!delivery || delivery.status !== "pending" || delivery.nextAttemptAt.getTime() > this.#now) return true;
    if (!(await this.#maySee(webhook.userId, delivery.projectId))) {
      await this.#finish(delivery.id, delivery.attempts, { ok: false, status: null, error: "the webhook's owner can no longer open this project" });
      return true;
    }
    const outcome = await this.#post(webhook, delivery);
    if (this.#stopped.signal.aborted && !outcome.ok) return false;
    const attempts = delivery.attempts + 1;
    if (outcome.ok) {
      await this.#finish(delivery.id, attempts, outcome);
      if (webhook.failures > 0) await this.db.update(webhooks).set({ failures: 0 }).where(eq(webhooks.id, webhook.id));
      return true;
    }
    const wait = RETRY_DELAYS_MS[attempts - 1];
    if (wait !== undefined) {
      await this.db
        .update(webhookDeliveries)
        .set({ attempts, responseStatus: outcome.status, error: outcome.error, nextAttemptAt: new Date(this.#now + wait) })
        .where(and(eq(webhookDeliveries.id, delivery.id), eq(webhookDeliveries.status, "pending")));
      return true;
    }
    await this.#finish(delivery.id, attempts, outcome);
    const [row] = await this.db
      .update(webhooks)
      .set({ failures: sql`${webhooks.failures} + 1` })
      .where(eq(webhooks.id, webhook.id))
      .returning({ failures: webhooks.failures });
    if ((row?.failures ?? 0) >= FAILURES_BEFORE_PAUSE) {
      await this.db
        .update(webhooks)
        .set({ enabled: false, pausedReason: `Paused: the last ${FAILURES_BEFORE_PAUSE} deliveries failed after every try.` })
        .where(eq(webhooks.id, webhook.id));
      await this.#dropPending(webhook.id, "the webhook was paused");
    }
    return true;
  }

  async #post(webhook: WebhookRow, delivery: { id: string; event: string; payload: string }): Promise<Outcome> {
    if (!this.options.secretKey) return { ok: false, status: null, error: NO_SECRET_KEY };
    const signal = AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), this.#stopped.signal]);
    try {
      const secret = decryptSecret(webhook.secretEncrypted, this.options.secretKey);
      const response = await publicRequest(new URL(webhook.url), {
        signal,
        body: delivery.payload,
        resolve: this.options.resolve,
        blocked: this.options.blocked ?? blockedFor(this.options.production),
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(delivery.payload),
          "user-agent": "UCCH-Webhooks/1",
          "ucch-event": delivery.event,
          "ucch-delivery": delivery.id,
          "ucch-signature": signature(secret, delivery.payload, Math.floor(this.#now / 1000)),
        },
      });
      // Only the status is read: what the address says is nobody's business here.
      response.on("error", () => {});
      response.destroy();
      const status = response.statusCode ?? 0;
      if (status >= 200 && status < 300) return { ok: true, status, error: null };
      return { ok: false, status, error: status >= 300 && status < 400 ? "it answered with a redirect, which is not followed" : `it answered ${status}` };
    } catch (error) {
      if (error instanceof BlockedAddressError) return { ok: false, status: null, error: "the address is private or does not resolve" };
      if (signal.aborted) return { ok: false, status: null, error: "it took longer than 10 seconds to answer" };
      const code = (error as { code?: unknown }).code;
      return { ok: false, status: null, error: `could not connect${typeof code === "string" ? ` (${code})` : ""}` };
    }
  }

  async #finish(id: string, attempts: number, outcome: Outcome): Promise<void> {
    await this.db
      .update(webhookDeliveries)
      .set({ status: outcome.ok ? "delivered" : "failed", attempts, responseStatus: outcome.status, error: outcome.error, finishedAt: new Date(this.#now) })
      .where(eq(webhookDeliveries.id, id));
  }

  async #dropPending(webhookId: string, error: string): Promise<void> {
    await this.db
      .update(webhookDeliveries)
      .set({ status: "failed", error, finishedAt: new Date(this.#now) })
      .where(and(eq(webhookDeliveries.webhookId, webhookId), eq(webhookDeliveries.status, "pending")));
  }

  /** Forgets deliveries that finished two weeks ago. */
  async sweep(): Promise<void> {
    await this.db
      .delete(webhookDeliveries)
      .where(and(inArray(webhookDeliveries.status, ["delivered", "failed"]), lt(webhookDeliveries.createdAt, new Date(this.#now - KEEP_DELIVERIES_MS))));
  }

  async #maySee(userId: string, projectId: string | null): Promise<boolean> {
    if (!projectId) return true;
    const [row] = await this.db
      .select({ id: users.id })
      .from(projects)
      .innerJoin(workspaceMembers, and(eq(workspaceMembers.workspaceId, projects.workspaceId), eq(workspaceMembers.userId, userId)))
      .innerJoin(users, and(eq(users.id, userId), isNull(users.suspendedAt)))
      .where(eq(projects.id, projectId))
      .limit(1);
    return Boolean(row);
  }

  async #owned(userId: string, id: string): Promise<WebhookRow | null> {
    const [row] = await this.db.select().from(webhooks).where(and(eq(webhooks.id, id), eq(webhooks.userId, userId))).limit(1);
    return row ?? null;
  }

  async #refusal(userId: string, input: Partial<WebhookInput>): Promise<string | null> {
    if (!this.options.secretKey) return NO_SECRET_KEY;
    if (input.url !== undefined) {
      const refusal = webhookUrlRefusal(input.url, this.options.production);
      if (refusal) return refusal;
    }
    if (input.workspaceId) {
      const [member] = await this.db
        .select({ id: workspaceMembers.workspaceId })
        .from(workspaceMembers)
        .where(and(eq(workspaceMembers.workspaceId, input.workspaceId), eq(workspaceMembers.userId, userId)))
        .limit(1);
      if (!member) return "you are not in that workspace";
    }
    return null;
  }
}

const NO_SECRET_KEY = "this server has no SECRET_KEY, so it cannot keep a signing secret; ask its admin to set one";

interface Outcome {
  ok: boolean;
  status: number | null;
  error: string | null;
}
type WebhookRow = typeof webhooks.$inferSelect;
type DeliveryRow = typeof webhookDeliveries.$inferSelect;

const newSecret = (): string => WEBHOOK_SECRET_PREFIX + randomBytes(32).toString("base64url");

function summaryOf(row: WebhookRow): WebhookSummary {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    events: row.events as WebhookEvent[],
    workspaceId: row.workspaceId,
    enabled: row.enabled,
    pausedReason: row.pausedReason,
    createdAt: row.createdAt.toISOString(),
  };
}

function deliveryOf(row: DeliveryRow): DeliverySummary {
  return {
    id: row.id,
    event: row.event,
    status: row.status,
    attempts: row.attempts,
    responseStatus: row.responseStatus,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    nextAttemptAt: row.status === "pending" ? row.nextAttemptAt.toISOString() : null,
  };
}
