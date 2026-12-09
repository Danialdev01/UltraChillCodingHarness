import type { FastifyInstance, FastifyReply } from "fastify";
import type { Database } from "@ucch/db";
import {
  USAGE_HISTORY_DEFAULT_DAYS,
  USAGE_HISTORY_MAX_DAYS,
  USAGE_HISTORY_VERSION,
  type UsageHistoryExport,
  type UsageHistoryResponse,
} from "@ucch/protocol/plain";
import { contentDisposition } from "./uploads.js";
import { addDays, listUsageDays, usersOf, utcDay, type UsageHistoryJob } from "./usage-history.js";

type AnyRequest = { cookies: Record<string, string | undefined>; headers: Record<string, string | string[] | undefined> };

export interface UsageHistoryRouteDeps {
  db: Database;
  job: Pick<UsageHistoryJob, "run" | "lastRunAt">;
  userFor(request: AnyRequest): Promise<string | null>;
  isServerAdmin(userId: string): Promise<boolean>;
  now?: () => Date;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `?days=`: 1 to the maximum, the default when absent or not a number. */
export function parseDays(raw: string | undefined): number {
  const n = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(n) || n < 1) return USAGE_HISTORY_DEFAULT_DAYS;
  return Math.min(n, USAGE_HISTORY_MAX_DAYS);
}

/**
 * Usage history (`usage-history.ts`): one's own daily records under
 * `/api/me/usage-history`, anyone's for an admin of the server under
 * `/api/usage-history`, and each person's records as one JSON file.
 */
export function registerUsageHistoryRoutes(app: FastifyInstance, deps: UsageHistoryRouteDeps): void {
  const today = () => utcDay(deps.now ? deps.now() : new Date());

  async function history(userId: string | undefined, days: number): Promise<UsageHistoryResponse> {
    const records = await listUsageDays(deps.db, userId ? { userId } : {}, days, today());
    const people = await usersOf(deps.db, [...new Set(records.map((r) => r.userId))]);
    return { days: records, users: people, lastRunAt: deps.job.lastRunAt?.toISOString() ?? null };
  }

  async function exportFile(reply: FastifyReply, userId: string, days: number) {
    const [user] = await usersOf(deps.db, [userId]);
    if (!user) return reply.code(404).send({ error: "user not found" });
    const to = today();
    const body: UsageHistoryExport = {
      version: USAGE_HISTORY_VERSION,
      user,
      exportedAt: new Date().toISOString(),
      from: addDays(to, -(days - 1)),
      to,
      days: await listUsageDays(deps.db, { userId }, days, to),
    };
    return reply
      .header("content-type", "application/json; charset=utf-8")
      .header("content-disposition", contentDisposition(`usage-history-${user.email ?? userId}-${to}.json`))
      .send(JSON.stringify(body, null, 2));
  }

  /** The caller when they are an admin of the server; otherwise the reply is sent. */
  async function admin(request: AnyRequest, reply: FastifyReply): Promise<string | null> {
    const userId = await deps.userFor(request);
    if (!userId) {
      await reply.code(401).send({ error: "unauthorized" });
      return null;
    }
    if (!(await deps.isServerAdmin(userId))) {
      await reply.code(403).send({ error: "only an admin of the server can see this" });
      return null;
    }
    return userId;
  }

  app.get<{ Querystring: { days?: string } }>("/api/me/usage-history", async (request, reply) => {
    const userId = await deps.userFor(request);
    if (!userId) return reply.code(401).send({ error: "unauthorized" });
    return history(userId, parseDays(request.query.days));
  });

  app.get<{ Querystring: { days?: string } }>("/api/me/usage-history/export", async (request, reply) => {
    const userId = await deps.userFor(request);
    if (!userId) return reply.code(401).send({ error: "unauthorized" });
    return exportFile(reply, userId, parseDays(request.query.days));
  });

  /** Everyone's records, or one person's with `?userId=`. */
  app.get<{ Querystring: { days?: string; userId?: string } }>("/api/usage-history", async (request, reply) => {
    if (!(await admin(request, reply))) return reply;
    const userId = request.query.userId || undefined;
    if (userId && !UUID.test(userId)) return reply.code(400).send({ error: "bad user id" });
    return history(userId, parseDays(request.query.days));
  });

  app.get<{ Querystring: { days?: string; userId?: string } }>("/api/usage-history/export", async (request, reply) => {
    if (!(await admin(request, reply))) return reply;
    const userId = request.query.userId ?? "";
    if (!UUID.test(userId)) return reply.code(400).send({ error: "pick a user to export" });
    return exportFile(reply, userId, parseDays(request.query.days));
  });

  /** Runs the job now, rather than waiting for the hour: today's records, and yesterday's. */
  app.post("/api/usage-history/run", async (request, reply) => {
    if (!(await admin(request, reply))) return reply;
    await deps.job.run();
    return { lastRunAt: deps.job.lastRunAt?.toISOString() ?? null };
  });
}
