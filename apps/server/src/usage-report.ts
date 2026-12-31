import { and, eq, gte, inArray, lt, sql, type AnyColumn, type SQL } from "drizzle-orm";
import { projects, threads, turns, workspaces, type Database } from "@ucch/db";
import { SUBSCRIPTION_PROVIDERS } from "@ucch/protocol/plain";
import type { UsageBilling, UsageBucket, UsageContextRow, UsageRange, UsageReport } from "@ucch/protocol";

/**
 * Settings → Admin → Usage: one workspace's bill, unit costs and turn health
 * over a range (`today`, the last 7 or 30 days, or this month), in the
 * reader's time zone so "today" and the day buckets are their days.
 *
 * Every figure comes from the turn log: a turn is one request, its `usage`
 * the token split, `ended_at` and the tool counters its health.
 */

/** A time zone Postgres and Intl both know, else UTC. */
export function safeTimeZone(zone: string | undefined): string {
  if (!zone || !/^[A-Za-z0-9_+\-/]{1,64}$/.test(zone)) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return zone;
  } catch {
    return "UTC";
  }
}

const DAY_MS = 86_400_000;

/** Wall-clock `YYYY-MM-DDTHH:MM:SS` stepped by one bucket, without a time zone. */
export function wallSteps(start: string, end: string, bucket: "hour" | "day"): string[] {
  const parse = (wall: string) => {
    const [date, time = "00:00:00"] = wall.split("T");
    const [y, m, d] = date!.split("-").map(Number);
    const [h] = time.split(":").map(Number);
    return Date.UTC(y!, m! - 1, d!, bucket === "hour" ? h! : 0);
  };
  const step = bucket === "hour" ? 3_600_000 : DAY_MS;
  const out: string[] = [];
  // A bound on the loop, whatever the input: 31 days of hours is the most.
  for (let at = parse(start), last = parse(end); at <= last && out.length < 800; at += step) {
    out.push(new Date(at).toISOString().slice(0, 19));
  }
  return out;
}

/**
 * Whose turns a report counts: one workspace's, one person's (the payer of
 * the session, else who started it, else the project's creator), both, or
 * -- with neither -- every turn on the server.
 */
export interface UsageScope {
  workspaceId?: string;
  userId?: string;
}

const tokenSum = (key: string) => sql<number>`coalesce(sum((${turns.usage} ->> ${key})::double precision), 0)`;
const intSum = (column: AnyColumn) => sql<number>`coalesce(sum(${column}), 0)::double precision`;

/**
 * The Context card's rows (plan12 Phase 0): input and tool output per
 * harness and model, for the turns `where` picks. The usage report and
 * `scripts/usage-report.ts` both read it, so their figures match.
 */
export async function usageContext(db: Database, where: SQL | undefined): Promise<UsageContextRow[]> {
  const rows = await db
    .select({
      provider: sql<string>`coalesce(${threads.provider}, 'native')`,
      model: turns.model,
      turns: sql<number>`count(*)::int`,
      inputTokens: tokenSum("inputTokens"),
      cacheReadTokens: tokenSum("cacheReadInputTokens"),
      cacheWriteTokens: tokenSum("cacheCreationInputTokens"),
      outputTokens: tokenSum("outputTokens"),
      costUsd: sql<number>`coalesce(sum(${turns.costUsd})::double precision, 0)`,
      toolResultBytes: intSum(turns.toolResultBytes),
      toolRawBytes: intSum(turns.toolRawBytes),
      capturedOutputs: intSum(turns.capturedOutputs),
      capturedBytes: intSum(turns.capturedBytes),
    })
    .from(turns)
    .innerJoin(threads, eq(turns.threadId, threads.id))
    .innerJoin(projects, eq(threads.projectId, projects.id))
    .where(where)
    .groupBy(sql`1`, turns.model);
  return rows
    .map((row) => ({
      provider: row.provider,
      model: row.model,
      turns: Number(row.turns),
      inputTokens: Number(row.inputTokens),
      cacheReadTokens: Number(row.cacheReadTokens),
      cacheWriteTokens: Number(row.cacheWriteTokens),
      outputTokens: Number(row.outputTokens),
      costUsd: Number(row.costUsd),
      toolResultBytes: Number(row.toolResultBytes),
      toolRawBytes: Number(row.toolRawBytes),
      capturedOutputs: Number(row.capturedOutputs),
      capturedBytes: Number(row.capturedBytes),
    }))
    .sort((a, b) => a.provider.localeCompare(b.provider) || b.turns - a.turns);
}

/** Every turn on the server that started in `[from, to)`: the baseline script's scope. */
export function usageContextBetween(db: Database, from: Date, to: Date): Promise<UsageContextRow[]> {
  return usageContext(db, and(gte(turns.createdAt, from), lt(turns.createdAt, to)));
}

export async function usageReport(
  db: Database,
  scope: UsageScope | string,
  range: UsageRange,
  timeZone: string,
  billing: UsageBilling = "all",
): Promise<UsageReport> {
  const tz = safeTimeZone(timeZone);
  const bucket: "hour" | "day" = range === "today" ? "hour" : "day";

  // The bounds in the database's clock, so they agree with `created_at`.
  const boundsResult = await db.execute<{
    from: Date | string;
    to: Date | string;
    month_start: Date | string;
    month_end: Date | string;
    from_wall: string;
    to_wall: string;
  }>(sql`
    with b as (
      select
        now() as "to",
        case ${range}
          when 'today' then date_trunc('day', now() at time zone ${tz}) at time zone ${tz}
          when '7d' then now() - interval '7 days'
          when '30d' then now() - interval '30 days'
          else date_trunc('month', now() at time zone ${tz}) at time zone ${tz}
        end as "from",
        date_trunc('month', now() at time zone ${tz}) at time zone ${tz} as month_start,
        (date_trunc('month', now() at time zone ${tz}) + interval '1 month') at time zone ${tz} as month_end
    )
    select "from", "to", month_start, month_end,
      to_char(date_trunc(${bucket}, "from" at time zone ${tz}), 'YYYY-MM-DD"T"HH24:MI:SS') as from_wall,
      to_char(date_trunc(${bucket}, "to" at time zone ${tz}), 'YYYY-MM-DD"T"HH24:MI:SS') as to_wall
    from b
  `);
  const bounds = boundsResult[0]!;
  const from = new Date(bounds.from);
  const to = new Date(bounds.to);
  const monthStart = new Date(bounds.month_start);
  const monthEnd = new Date(bounds.month_end);
  const previousFrom = new Date(from.getTime() - (to.getTime() - from.getTime()));

  // A thread's provider says who pays for its turns: Claude Code and Codex
  // run on a subscription, everything else (native, OMP, threads from before
  // the column) on the OpenRouter key.
  const subscription = inArray(threads.provider, [...SUBSCRIPTION_PROVIDERS]);
  const billed: SQL | undefined =
    billing === "subscription"
      ? subscription
      : billing === "api"
        ? sql`(${threads.provider} is null or not ${subscription})`
        : undefined;
  const { workspaceId, userId } = typeof scope === "string" ? { workspaceId: scope, userId: undefined } : scope;
  const inWorkspace = and(
    workspaceId ? eq(projects.workspaceId, workspaceId) : undefined,
    userId ? sql`coalesce(${threads.credentialUserId}, ${threads.createdByUserId}, ${projects.userId}) = ${userId}` : undefined,
    billed,
  );
  const cost = sql<number>`coalesce(sum(${turns.costUsd})::double precision, 0)`;
  const allTokens = sql<number>`${tokenSum("inputTokens")} + ${tokenSum("outputTokens")} + ${tokenSum("cacheReadInputTokens")} + ${tokenSum("cacheCreationInputTokens")}`;
  const where = (start: Date, end: Date) => and(inWorkspace, gte(turns.createdAt, start), lt(turns.createdAt, end));
  const bucketExpr = sql<string>`to_char(date_trunc(${bucket}, ${turns.createdAt} at time zone ${tz}), 'YYYY-MM-DD"T"HH24:MI:SS')`;

  const [modelRows, previousRows, seriesRows, projectRows, healthRows, monthRows, cohortRows, context] = await Promise.all([
    db
      .select({
        model: turns.model,
        costUsd: cost,
        requests: sql<number>`count(*)::int`,
        inputTokens: tokenSum("inputTokens"),
        outputTokens: tokenSum("outputTokens"),
        cacheReadTokens: tokenSum("cacheReadInputTokens"),
        cacheWriteTokens: tokenSum("cacheCreationInputTokens"),
      })
      .from(turns)
      .innerJoin(threads, eq(turns.threadId, threads.id))
      .innerJoin(projects, eq(threads.projectId, projects.id))
      .where(where(from, to))
      .groupBy(turns.model),
    db
      .select({
        costUsd: cost,
        requests: sql<number>`count(*)::int`,
        tokens: allTokens,
        inputTokens: tokenSum("inputTokens"),
        cacheReadTokens: tokenSum("cacheReadInputTokens"),
        cacheWriteTokens: tokenSum("cacheCreationInputTokens"),
      })
      .from(turns)
      .innerJoin(threads, eq(turns.threadId, threads.id))
      .innerJoin(projects, eq(threads.projectId, projects.id))
      .where(where(previousFrom, from)),
    db
      .select({
        t: bucketExpr,
        model: turns.model,
        costUsd: cost,
        requests: sql<number>`count(*)::int`,
        tokens: allTokens,
        inputTokens: tokenSum("inputTokens"),
        cacheReadTokens: tokenSum("cacheReadInputTokens"),
        cacheWriteTokens: tokenSum("cacheCreationInputTokens"),
      })
      .from(turns)
      .innerJoin(threads, eq(turns.threadId, threads.id))
      .innerJoin(projects, eq(threads.projectId, projects.id))
      .where(where(from, to))
      // By position: the bucket's bound parameters make the expression itself differ from the select's.
      .groupBy(sql`1`, turns.model),
    db
      .select({
        id: projects.id,
        hash: projects.hash,
        name: projects.name,
        workspaceHash: workspaces.hash,
        workspaceKind: workspaces.kind,
        costUsd: cost,
        requests: sql<number>`count(*)::int`,
        tokens: allTokens,
        runs: sql<number>`count(distinct ${turns.threadId})::int`,
      })
      .from(turns)
      .innerJoin(threads, eq(turns.threadId, threads.id))
      .innerJoin(projects, eq(threads.projectId, projects.id))
      .innerJoin(workspaces, eq(projects.workspaceId, workspaces.id))
      .where(where(from, to))
      .groupBy(projects.id, projects.hash, projects.name, workspaces.hash, workspaces.kind),
    db
      .select({
        ended: sql<number>`count(*) filter (where ${turns.endedAt} is not null or ${turns.error} is not null or ${turns.usage} is not null)::int`,
        failed: sql<number>`count(*) filter (where ${turns.error} is not null)::int`,
        avgTurnMs: sql<number | null>`avg(extract(epoch from (${turns.endedAt} - ${turns.createdAt})) * 1000) filter (where ${turns.endedAt} is not null)`,
        toolCalls: sql<number>`coalesce(sum(${turns.toolCalls}), 0)::int`,
        toolErrors: sql<number>`coalesce(sum(${turns.toolErrors}), 0)::int`,
        sessions: sql<number>`count(distinct ${turns.threadId})::int`,
        outputTokens: tokenSum("outputTokens"),
        // OMP, Antigravity and a turn checked after its end are sent back by a
        // follow-up turn, which counts its rounds on from the first: the same
        // run, so not another one.
        gateRuns: sql<number>`count(*) filter (where ${turns.gatePassed} is not null and (${turns.gateRounds} = 0 or ${turns.gateAfter} is null and coalesce(${threads.provider}, 'native') not in ('omp', 'antigravity')))::int`,
        gateFirstTry: sql<number>`count(*) filter (where ${turns.gatePassed} and ${turns.gateRounds} = 0)::int`,
        gateFixed: sql<number>`count(*) filter (where ${turns.gatePassed} and ${turns.gateRounds} > 0)::int`,
      })
      .from(turns)
      .innerJoin(threads, eq(turns.threadId, threads.id))
      .innerJoin(projects, eq(threads.projectId, projects.id))
      .where(where(from, to)),
    db
      .select({
        costUsd: sql<number>`coalesce(sum(${turns.costUsd}) filter (where ${turns.createdAt} >= ${monthStart.toISOString()}::timestamptz), 0)::double precision`,
        last7DaysUsd: sql<number>`coalesce(sum(${turns.costUsd}) filter (where ${turns.createdAt} >= now() - interval '7 days'), 0)::double precision`,
        firstAt: sql<Date | string | null>`min(${turns.createdAt}) filter (where ${turns.createdAt} >= ${monthStart.toISOString()}::timestamptz)`,
      })
      .from(turns)
      .innerJoin(threads, eq(turns.threadId, threads.id))
      .innerJoin(projects, eq(threads.projectId, projects.id))
      // The month, plus the seven days before now when they reach back past its start.
      .where(and(inWorkspace, gte(turns.createdAt, new Date(Math.min(monthStart.getTime(), to.getTime() - 7 * DAY_MS))))),
    db
      .select({
        provider: sql<string>`coalesce(${threads.provider}, 'native')`,
        codeIndex: turns.codeIndex,
        turns: sql<number>`count(*)::int`,
        inputTokens: tokenSum("inputTokens"),
        cacheReadTokens: tokenSum("cacheReadInputTokens"),
        outputTokens: tokenSum("outputTokens"),
        toolCalls: sql<number>`coalesce(sum(${turns.toolCalls}), 0)::int`,
        lookupCalls: sql<number>`coalesce(sum(${turns.lookupCalls}), 0)::int`,
        failedTurns: sql<number>`count(*) filter (where ${turns.error} is not null)::int`,
        toolErrors: sql<number>`coalesce(sum(${turns.toolErrors}), 0)::int`,
        costUsd: cost,
      })
      .from(turns)
      .innerJoin(threads, eq(turns.threadId, threads.id))
      .innerJoin(projects, eq(threads.projectId, projects.id))
      .where(where(from, to))
      .groupBy(sql`1`, turns.codeIndex),
    usageContext(db, where(from, to)),
  ]);

  const models = modelRows
    .map((row) => {
      const split = {
        inputTokens: Number(row.inputTokens),
        outputTokens: Number(row.outputTokens),
        cacheReadTokens: Number(row.cacheReadTokens),
        cacheWriteTokens: Number(row.cacheWriteTokens),
      };
      return {
        model: row.model,
        costUsd: Number(row.costUsd),
        requests: Number(row.requests),
        tokens: split.inputTokens + split.outputTokens + split.cacheReadTokens + split.cacheWriteTokens,
        ...split,
      };
    })
    .sort((a, b) => b.costUsd - a.costUsd || b.requests - a.requests);

  const totals = models.reduce(
    (sum, row) => ({
      costUsd: sum.costUsd + row.costUsd,
      requests: sum.requests + row.requests,
      tokens: sum.tokens + row.tokens,
      inputTokens: sum.inputTokens + row.inputTokens,
      outputTokens: sum.outputTokens + row.outputTokens,
      cacheReadTokens: sum.cacheReadTokens + row.cacheReadTokens,
      cacheWriteTokens: sum.cacheWriteTokens + row.cacheWriteTokens,
    }),
    { costUsd: 0, requests: 0, tokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  );

  const byBucket = new Map<string, UsageBucket>();
  for (const step of wallSteps(bounds.from_wall, bounds.to_wall, bucket)) byBucket.set(step, { t: step, byModel: {}, requests: 0, tokens: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
  for (const row of seriesRows) {
    const entry = byBucket.get(row.t) ?? { t: row.t, byModel: {}, requests: 0, tokens: 0 };
    const key = row.model ?? "";
    entry.byModel[key] = (entry.byModel[key] ?? 0) + Number(row.costUsd);
    const tokensByModel = (entry.tokensByModel ??= {});
    tokensByModel[key] = (tokensByModel[key] ?? 0) + Number(row.tokens);
    const requestsByModel = (entry.requestsByModel ??= {});
    requestsByModel[key] = (requestsByModel[key] ?? 0) + Number(row.requests);
    entry.requests += Number(row.requests);
    entry.tokens += Number(row.tokens);
    entry.inputTokens = (entry.inputTokens ?? 0) + Number(row.inputTokens);
    entry.cacheReadTokens = (entry.cacheReadTokens ?? 0) + Number(row.cacheReadTokens);
    entry.cacheWriteTokens = (entry.cacheWriteTokens ?? 0) + Number(row.cacheWriteTokens);
    byBucket.set(row.t, entry);
  }
  const series = [...byBucket.values()].sort((a, b) => a.t.localeCompare(b.t));

  const previous = previousRows[0];
  const health = healthRows[0];
  const month = monthRows[0];
  const firstAt = month?.firstAt ? new Date(month.firstAt) : null;

  return {
    range,
    billing,
    from: from.toISOString(),
    to: to.toISOString(),
    bucket,
    timeZone: tz,
    totals,
    previous: {
      costUsd: Number(previous?.costUsd ?? 0),
      requests: Number(previous?.requests ?? 0),
      tokens: Number(previous?.tokens ?? 0),
      inputTokens: Number(previous?.inputTokens ?? 0),
      cacheReadTokens: Number(previous?.cacheReadTokens ?? 0),
      cacheWriteTokens: Number(previous?.cacheWriteTokens ?? 0),
    },
    models,
    series,
    projects: projectRows
      .map((row) => ({
        id: row.id,
        hash: row.hash,
        name: row.name,
        workspaceHash: row.workspaceHash,
        workspaceKind: (row.workspaceKind === "session" ? "session" : "project") as "project" | "session",
        costUsd: Number(row.costUsd),
        requests: Number(row.requests),
        tokens: Number(row.tokens),
        runs: Number(row.runs),
      }))
      .sort((a, b) => b.costUsd - a.costUsd || b.requests - a.requests),
    health: {
      ended: Number(health?.ended ?? 0),
      failed: Number(health?.failed ?? 0),
      avgTurnMs: health?.avgTurnMs == null ? null : Number(health.avgTurnMs),
      toolCalls: Number(health?.toolCalls ?? 0),
      toolErrors: Number(health?.toolErrors ?? 0),
      sessions: Number(health?.sessions ?? 0),
      outputTokens: Number(health?.outputTokens ?? 0),
      gate: {
        runs: Number(health?.gateRuns ?? 0),
        firstTry: Number(health?.gateFirstTry ?? 0),
        fixed: Number(health?.gateFixed ?? 0),
      },
    },
    codeIndex: cohortRows
      .map((row) => ({
        provider: row.provider,
        codeIndex: row.codeIndex,
        turns: Number(row.turns),
        inputTokens: Number(row.inputTokens),
        cacheReadTokens: Number(row.cacheReadTokens),
        outputTokens: Number(row.outputTokens),
        toolCalls: Number(row.toolCalls),
        lookupCalls: Number(row.lookupCalls),
        failedTurns: Number(row.failedTurns),
        toolErrors: Number(row.toolErrors),
        costUsd: Number(row.costUsd),
      }))
      .sort((a, b) => a.provider.localeCompare(b.provider) || Number(b.codeIndex) - Number(a.codeIndex)),
    context,
    month: {
      costUsd: Number(month?.costUsd ?? 0),
      last7DaysUsd: Number(month?.last7DaysUsd ?? 0),
      daysOfData: firstAt ? Math.max(1, Math.ceil((to.getTime() - firstAt.getTime()) / DAY_MS)) : 0,
      daysLeft: Math.max(0, Math.ceil((monthEnd.getTime() - to.getTime()) / DAY_MS)),
    },
  };
}
