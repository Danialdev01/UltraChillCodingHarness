import { describe, expect, it } from "vitest";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { projectStats, reviews, threads, turns, type Database, type Transaction } from "@ucch/db";
import { LIMIT_STOP_REASONS, type DomainEvent } from "@ucch/protocol";
import { applyProjection, OrchestrationEngine, ProjectionConflict } from "./engine.js";
import type { EventStore } from "./eventstore.js";
import { decide, type DecisionContext } from "./decide.js";

const USER = "11111111-1111-1111-1111-111111111111";
const PROJECT = "33333333-3333-3333-3333-333333333333";
const THREAD = "44444444-4444-4444-4444-444444444444";
const TURN = "55555555-5555-5555-5555-555555555555";

/**
 * A transaction double that records statements instead of issuing them.
 *
 * There is no Postgres in the test environment, and standing one up would
 * make the suite unrunnable on a laptop for the sake of three assertions.
 * What matters here is which statements the projection issues for which
 * event, and that is exactly what this records.
 */
function recorder({ claimed = true }: { claimed?: boolean } = {}) {
  const statements: Statement[] = [];

  const name = (table: unknown): string =>
    table === turns
      ? "turns"
      : table === threads
        ? "threads"
        : table === projectStats
          ? "project_stats"
          : table === reviews
            ? "reviews"
            : "other";

  // `.values()` and `.where()` are awaited at the call site, and inserts
  // chain `.onConflictDoNothing()` or `.onConflictDoUpdate()` onto the
  // promise, so the double returns a thenable that carries those methods.
  const settled = (statement?: Statement) => {
    const promise = Promise.resolve([]) as Promise<never[]> & {
      onConflictDoNothing(): unknown;
      onConflictDoUpdate(config: { set: Record<string, unknown> }): unknown;
      returning(): Promise<{ id: string }[]>;
    };
    promise.onConflictDoNothing = () => promise;
    promise.onConflictDoUpdate = (config) => {
      if (statement) statement.onConflict = config.set;
      return promise;
    };
    // The rows an update claimed: one, or none when `claimed` is false --
    // the row had already moved on.
    promise.returning = () => Promise.resolve(claimed ? [{ id: THREAD }] : []);
    return promise;
  };

  const tx = {
    // The thread's open asks (`projectAsks`): no row, so nothing to write.
    select: () => ({ from: () => ({ where: () => ({ for: () => Promise.resolve([]) }) }) }),
    insert: (table: unknown) => ({
      values: (values: Record<string, unknown>) => {
        const statement: Statement = { op: "insert", table: name(table), values };
        statements.push(statement);
        return settled(statement);
      },
    }),
    update: (table: unknown) => ({
      set: (values: Record<string, unknown>) => ({
        where: (where: unknown) => {
          statements.push({ op: "update", table: name(table), values });
          wheres.set(statements.at(-1)!, where as SQL);
          return settled();
        },
      }),
    }),
  };

  return { statements, tx: tx as unknown as Transaction };
}

interface Statement {
  op: "insert" | "update";
  table: string;
  values: Record<string, unknown>;
  /** What an upsert sets on conflict. */
  onConflict?: Record<string, unknown>;
}

/** Each update's `where`, kept off the statement so the tests' `toEqual`s stay as they are. */
const wheres = new WeakMap<Statement, SQL>();

/** A SQL value as Postgres would receive it: text and parameters. */
const dialect = new PgDialect();
const rendered = (value: unknown) => {
  const { sql, params } = dialect.sqlToQuery(value as SQL);
  return { sql, params };
};

const apply = async (batch: DomainEvent[], options?: { claimed?: boolean }) => {
  const { statements, tx } = recorder(options);
  await applyProjection(tx, batch, { userId: USER });
  return statements;
};

const ctx: DecisionContext = {
  userId: USER,
  now: new Date("2026-09-04T00:00:00Z"),
  newId: () => TURN,
  newHash: () => "abcdef123456",
};

const project = {
  id: PROJECT,
  hash: "abcdef123456",
  workspaceId: "77777777-7777-7777-7777-777777777777",
  containerState: "running" as const,
  defaultBranch: "main",
};

const workspace = {
  id: "77777777-7777-7777-7777-777777777777",
  credentialPolicy: "member" as const,
  membership: { role: "owner" as const, canCreateProject: null, canCreateSession: null },
};

describe("turn.started", () => {
  // The events one `thread.send` produces: the command's, then the reactor's.
  const send: DomainEvent[] = [
    { type: "user.message", threadId: THREAD, text: "hello" },
    { type: "turn.started", threadId: THREAD, turnId: TURN },
  ];

  it("opens exactly one turn and moves the thread to running", async () => {
    const statements = await apply(send);

    const inserted = statements.filter((s) => s.op === "insert" && s.table === "turns");
    expect(inserted).toHaveLength(1);
    expect(inserted[0]!.values).toMatchObject({ id: TURN, threadId: THREAD });
    // The ordinal is a sub-select rather than a literal, so it is computed in
    // the same statement that inserts.
    expect(inserted[0]!.values.seq).toBeTruthy();

    // The message claims the thread (and names it); the turn moves it on.
    expect(statements.filter((s) => s.table === "threads")).toEqual([
      { op: "update", table: "threads", values: { status: "queued", scheduledResume: null, lastActivityAt: expect.anything(), agentMessagesPaused: false } },
      { op: "update", table: "threads", values: { title: "Hello" } },
      { op: "update", table: "threads", values: { status: "running", idleCompactAt: null, queuedCredentialUserId: null } },
    ]);
  });

  it("is what makes the one-turn-at-a-time guard fire", async () => {
    // The two halves of the bug in one test: the projection sets `running`,
    // and `running` is the state the send guard has always been looking for
    // and never once found.
    const status = (await apply(send)).findLast((s) => s.table === "threads")!.values.status;

    const second = decide(
      {
        project,
        workspace,
        thread: { id: THREAD, projectId: PROJECT, status: status as "running", provider: null, credentialSource: null },
      },
      { type: "thread.send", threadId: THREAD, text: "again" },
      ctx,
    );

    expect(second).toMatchObject({ ok: false, error: { code: "conflict" } });
  });

  it("lets a cancel through, which it never did before", async () => {
    const status = (await apply(send)).findLast((s) => s.table === "threads")!.values.status;

    const cancel = decide(
      {
        project,
        workspace,
        thread: { id: THREAD, projectId: PROJECT, status: status as "running", provider: null, credentialSource: null },
      },
      { type: "thread.cancel", threadId: THREAD },
      ctx,
    );

    expect(cancel).toMatchObject({
      ok: true,
      events: [{ type: "thread.cancel_requested", threadId: THREAD }],
    });
  });
});

describe("thread status", () => {
  it("is claimed by a message, only from idle or error", async () => {
    const statements = await apply([{ type: "user.message", threadId: THREAD, text: "hello" }]);
    expect(statements[0]).toEqual({ op: "update", table: "threads", values: { status: "queued", scheduledResume: null, lastActivityAt: expect.anything(), agentMessagesPaused: false } });
    const where = rendered(wheres.get(statements[0]!));
    expect(where.sql).toMatch(/"threads"\."id" = \$1 and "threads"\."status" in \(\$2, \$3\)/);
    expect(where.params).toEqual([THREAD, "idle", "error"]);
  });

  it("names a placeholder-titled session from its first message, and never a named one", async () => {
    const statements = await apply([{ type: "user.message", threadId: THREAD, text: "identify project purpose\nmore" }]);
    const title = statements.find((s) => s.table === "threads" && "title" in s.values)!;
    expect(title.values).toEqual({ title: "Identify project purpose" });
    expect(rendered(wheres.get(title)!).params).toEqual([THREAD, "Untitled", "New session"]);
    // A session workspace's card is named with it.
    expect(statements.find((s) => s.table === "other")?.values).toEqual({ name: "Identify project purpose" });
    // Nothing to name it by: no title written.
    const quiet = await apply([{ type: "user.message", threadId: THREAD, text: "```\ncode\n```" }]);
    expect(quiet.filter((s) => "title" in s.values)).toEqual([]);
  });

  it("records a hand-made rename, pin and archive", async () => {
    const [update] = await apply([{ type: "thread.updated", threadId: THREAD, title: "Mine", pinned: true, archived: true }]);
    expect(update!.values).toEqual({ title: "Mine", pinned: true, archivedAt: expect.any(Date) });
    const [restored] = await apply([{ type: "thread.updated", threadId: THREAD, archived: false }]);
    expect(restored!.values).toEqual({ archivedAt: null });
  });

  it("refuses a message when another one claimed the thread first", async () => {
    // Both sends read `idle`; the second finds the row already queued, and
    // its transaction rolls back with a conflict the engine reports.
    await expect(
      apply([{ type: "user.message", threadId: THREAD, text: "again" }], { claimed: false }),
    ).rejects.toBeInstanceOf(ProjectionConflict);
  });

  it("goes back to idle when a queued message is dequeued, and only then", async () => {
    const statements = await apply([{ type: "turn.dequeued", threadId: THREAD, reason: "cancelled" }]);
    expect(statements).toEqual([{ op: "update", table: "threads", values: { status: "idle", queuedCredentialUserId: null } }]);
    // Never a running turn's thread: a stray dequeue must not free it.
    expect(rendered(wheres.get(statements[0]!)).params).toEqual([THREAD, "queued", "cancelling"]);
  });

  it("is claimed by a compaction, running so a stop reaches it, only from idle or error", async () => {
    const statements = await apply([{ type: "thread.compaction_requested", threadId: THREAD, method: "compact" }]);
    expect(statements).toEqual([{ op: "update", table: "threads", values: { status: "running" } }]);
    expect(rendered(wheres.get(statements[0]!)).params).toEqual([THREAD, "idle", "error"]);
    await expect(
      apply([{ type: "thread.compaction_requested", threadId: THREAD, method: "handoff" }], { claimed: false }),
    ).rejects.toBeInstanceOf(ProjectionConflict);
  });

  it("is freed when the compaction finishes, and only from what it left", async () => {
    const statements = await apply([{ type: "thread.compaction_finished", threadId: THREAD, method: "compact" }]);
    expect(statements).toEqual([{ op: "update", table: "threads", values: { status: "idle" } }]);
    expect(rendered(wheres.get(statements[0]!)).params).toEqual([THREAD, "running", "cancelling"]);
  });

  it("is claimed by a handoff while its brief is written, only from idle or error", async () => {
    const statements = await apply([{ type: "thread.handoff_requested", threadId: THREAD, targetProvider: "codex" }]);
    expect(statements).toEqual([{ op: "update", table: "threads", values: { status: "running" } }]);
    expect(rendered(wheres.get(statements[0]!)).params).toEqual([THREAD, "idle", "error"]);
    await expect(
      apply([{ type: "thread.handoff_requested", threadId: THREAD, targetProvider: "codex" }], { claimed: false }),
    ).rejects.toBeInstanceOf(ProjectionConflict);
  });

  it("is freed by its handoff's end, and the new thread records where it came from", async () => {
    const OTHER = "88888888-8888-8888-8888-888888888888";
    const handed = {
      type: "thread.handed_off" as const,
      fromThreadId: THREAD,
      fromHash: "s0urce0hash0",
      toThreadId: OTHER,
      toHash: "abcdef123456",
      targetProvider: "claude" as const,
      brief: "## Goal",
    };
    const source = await apply([{ ...handed, threadId: THREAD }]);
    expect(source).toEqual([{ op: "update", table: "threads", values: { status: "idle" } }]);
    expect(rendered(wheres.get(source[0]!)).params).toEqual([THREAD, "running", "cancelling"]);

    const target = await apply([{ ...handed, threadId: OTHER }]);
    expect(target).toEqual([{ op: "update", table: "threads", values: { handoffFromThreadId: THREAD } }]);
    expect(rendered(wheres.get(target[0]!)).params).toEqual([OTHER]);

    const failed = await apply([{ type: "thread.handoff_failed", threadId: THREAD, error: "no key" }]);
    expect(failed).toEqual([{ op: "update", table: "threads", values: { status: "idle" } }]);
    expect(rendered(wheres.get(failed[0]!)).params).toEqual([THREAD, "running", "cancelling"]);
  });

  it("makes a thread in another's worktree ready at once, in that folder", async () => {
    const [insert] = await apply([
      {
        type: "thread.created",
        threadId: THREAD,
        projectId: PROJECT,
        title: "Continued: x",
        hash: "abcdef123456",
        worktreeOf: TURN,
        baseBranch: "main",
        branch: "ucch/s0urce0hash0",
        treeHash: "s0urce0hash0",
      },
    ]);
    expect(insert!.values).toMatchObject({ branch: "ucch/s0urce0hash0", worktreeState: "ready", treeHash: "s0urce0hash0" });
    // A session of its own is still made.
    const [own] = await apply([{ type: "thread.created", threadId: THREAD, projectId: PROJECT, title: "t", baseBranch: "main", branch: "ucch/abcdef123456" }]);
    expect(own!.values).toMatchObject({ worktreeState: "creating", treeHash: null });
  });

  it("moves to cancelling on a cancel request, not straight to idle", async () => {
    const statements = await apply([{ type: "thread.cancel_requested", threadId: THREAD }]);
    expect(statements).toEqual([
      { op: "update", table: "threads", values: { agentMessagesPaused: true } },
      { op: "update", table: "threads", values: { status: "cancelling" } },
    ]);
    // Only while a turn is waiting or running: one that already ended would
    // leave the thread cancelling for good.
    expect(rendered(wheres.get(statements[1]!)).params).toEqual([THREAD, "queued", "running", "paused"]);
  });

  it("pauses only a running turn, and resumes only a paused one", async () => {
    const paused = await apply([{ type: "turn.paused", threadId: THREAD, turnId: TURN, reason: "cpu" }]);
    expect(paused).toEqual([{ op: "update", table: "threads", values: { status: "paused" } }]);
    expect(rendered(wheres.get(paused[0]!)).params).toEqual([THREAD, "running"]);
    const resumed = await apply([{ type: "turn.resumed", threadId: THREAD, turnId: TURN }]);
    expect(resumed).toEqual([{ op: "update", table: "threads", values: { status: "running" } }]);
    expect(rendered(wheres.get(resumed[0]!)).params).toEqual([THREAD, "paused"]);
  });

  it("returns to idle when the turn completes", async () => {
    const statements = await apply([
      {
        type: "agent.turn_completed",
        threadId: THREAD,
        turnId: TURN,
        stopReason: "cancelled",
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
        },
        costUsd: 0,
      },
    ]);

    // A cancellation is not a failure: the thread goes back to idle, so the
    // next message is accepted rather than blocked behind an error state.
    expect(statements.filter((s) => s.table !== "project_stats")).toEqual([
      { op: "update", table: "turns", values: expect.objectContaining({ stopReason: "cancelled" }) },
      { op: "update", table: "threads", values: { status: "idle", lastActivityAt: expect.anything() } },
    ]);
  });

  it("binds the thread to the turn's provider without overwriting one", async () => {
    const statements = await apply([
      { type: "turn.started", threadId: THREAD, turnId: TURN, provider: "claude" },
    ]);
    const updates = statements.filter((s) => s.table === "threads");
    expect(updates[0]).toEqual({ op: "update", table: "threads", values: { status: "running", idleCompactAt: null, queuedCredentialUserId: null } });
    // A coalesce, not a literal: an already-bound thread keeps its provider.
    expect(updates[1]?.values.provider).toBeTruthy();
    expect(updates[1]?.values.provider).not.toBe("claude");
  });

  it("stores the CLI session id the moment it is reported", async () => {
    const statements = await apply([
      {
        type: "agent.session_started",
        threadId: THREAD,
        turnId: TURN,
        provider: "codex",
        sessionId: "thread-abc",
      },
    ]);
    expect(statements).toEqual([
      {
        op: "update",
        table: "threads",
        values: { provider: "codex", providerSessionId: "thread-abc" },
      },
    ]);
  });

  it("goes to error when the turn fails", async () => {
    const statements = await apply([
      { type: "agent.turn_failed", threadId: THREAD, turnId: TURN, error: "boom" },
    ]);
    expect(statements.filter((s) => s.table !== "project_stats").at(-1)).toEqual({
      op: "update",
      table: "threads",
      values: { status: "error", lastActivityAt: expect.anything() },
    });
  });
});

describe("applyProjection", () => {
  it("refuses to own a new project when there is no actor", async () => {
    const { tx } = recorder();
    await expect(
      applyProjection(
        tx,
        [
          {
            type: "project.created",
            projectId: PROJECT,
            workspaceId: "77777777-7777-7777-7777-777777777777",
            hash: "abcdef123456",
            name: "x",
            repoUrl: "https://example.com/x.git",
            defaultBranch: "main",
          },
        ],
        null,
      ),
    ).rejects.toThrow(/actor/);
  });

  it("ignores events that have no read model", async () => {
    expect(
      await apply([{ type: "agent.text_delta", threadId: THREAD, turnId: TURN, text: "hi" }]),
    ).toEqual([]);
  });
});

describe("project_stats", () => {
  const completed: DomainEvent = {
    type: "agent.turn_completed",
    threadId: THREAD,
    turnId: TURN,
    stopReason: "end_turn",
    usage: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4 },
    costUsd: 0.25,
  };
  const stats = (statements: Statement[]) => statements.filter((s) => s.table === "project_stats");
  const whereOf = (statement: Statement) => rendered(wheres.get(statement));

  it("starts a project's row at zero", async () => {
    const statements = await apply([
      {
        type: "project.created",
        projectId: PROJECT,
        workspaceId: "77777777-7777-7777-7777-777777777777",
        hash: "abcdef123456",
        name: "x",
        repoUrl: null,
        defaultBranch: "main",
      },
    ]);
    expect(stats(statements)).toEqual([{ op: "insert", table: "project_stats", values: { projectId: PROJECT } }]);
  });

  it("counts a new thread with an upsert that adds one", async () => {
    const [upsert] = stats(await apply([{ type: "thread.created", threadId: THREAD, projectId: PROJECT, title: "t" }]));
    expect(upsert!.values).toEqual({ projectId: PROJECT, threadCount: 1 });
    expect(rendered(upsert!.onConflict!.threadCount).sql).toBe('"project_stats"."thread_count" + 1');
  });

  it("makes a started turn the project's latest, not failed", async () => {
    const [update] = stats(await apply([{ type: "turn.started", threadId: THREAD, turnId: TURN }]));
    expect(update!.values).toMatchObject({ lastTurnId: TURN, lastTurnFailed: false });
    // The project is the thread's, looked up in the same statement.
    expect(whereOf(update!).sql).toContain('select "threads"."project_id" from "threads"');
    expect(whereOf(update!).params).toEqual([THREAD]);
  });

  it("adds a completed turn's tokens and cost, then sets the failed flag if it is still the latest", async () => {
    const statements = await apply([completed]);
    const [sums, flag] = stats(statements);

    // Relative: added in SQL, never read and written back.
    expect(rendered(sums!.values.tokens)).toEqual({ sql: '"project_stats"."tokens" + $1', params: [10] });
    expect(rendered(sums!.values.costUsd)).toEqual({ sql: '"project_stats"."cost_usd" + $1', params: [0.25] });

    // After the turns row has its stop reason, which the flag reads.
    expect(statements.indexOf(flag!)).toBeGreaterThan(statements.findIndex((s) => s.table === "turns"));
    expect(whereOf(flag!).params).toEqual([TURN]);
    const failed = rendered(flag!.values.lastTurnFailed);
    expect(failed.params).toEqual([...LIMIT_STOP_REASONS, TURN]);
    expect(failed.sql).toContain(`"t".stop_reason like 'error%'`);
  });

  it("records the done gate's result on the turn, and leaves it null when the gate did not run", async () => {
    const turnOf = async (event: DomainEvent) => (await apply([event])).find((s) => s.table === "turns")!.values;
    expect(await turnOf({ ...completed, gate: { rounds: 2, passed: false, report: "a.ts:1 error" } })).toMatchObject({ gateRounds: 2, gatePassed: false });
    const without = await turnOf(completed);
    expect(without).not.toHaveProperty("gateAfter");
    expect(without).not.toHaveProperty("gateRounds");
    expect(without).not.toHaveProperty("gatePassed");
  });

  it("records checks that ran on after the turn, without touching the thread", async () => {
    expect((await apply([{ ...completed, checksPending: true }])).find((s) => s.table === "turns")!.values).toMatchObject({ gateAfter: "pending" });
    const after = await apply([{ type: "agent.checks_finished", threadId: THREAD, turnId: TURN, gate: { rounds: 1, passed: true } }]);
    expect(after.map((s) => [s.table, s.values])).toEqual([["turns", { gateAfter: "done", gateRounds: 1, gatePassed: true }]]);
    const stopped = await apply([{ type: "agent.checks_finished", threadId: THREAD, turnId: TURN, cancelled: true }]);
    expect(stopped[0]!.values).toEqual({ gateAfter: "done" });
  });

  it("records and adds what a failed turn spent, when its provider said", async () => {
    const usage = { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 300, cacheCreationInputTokens: 4 };
    const statements = await apply([{ type: "agent.turn_failed", threadId: THREAD, turnId: TURN, error: "limit", limit: true, usage, costUsd: 1.5 }]);
    const turn = statements.find((s) => s.table === "turns");
    expect(turn!.values).toMatchObject({ error: "limit", usage, costUsd: 1.5 });
    const [sums, flag] = stats(statements);
    expect(rendered(sums!.values.tokens)).toEqual({ sql: '"project_stats"."tokens" + $1', params: [307] });
    expect(rendered(sums!.values.costUsd)).toEqual({ sql: '"project_stats"."cost_usd" + $1', params: [1.5] });
    expect(Object.keys(flag!.values).sort()).toEqual(["lastTurnFailed", "updatedAt"]);
  });

  it("sets the failed flag when a turn fails", async () => {
    const statements = await apply([{ type: "agent.turn_failed", threadId: THREAD, turnId: TURN, error: "boom" }]);
    const [flag] = stats(statements);
    expect(Object.keys(flag!.values).sort()).toEqual(["lastTurnFailed", "updatedAt"]);
    expect(whereOf(flag!).params).toEqual([TURN]);
  });
});

describe("agent.tool_result", () => {
  const result = (more: Partial<Extract<DomainEvent, { type: "agent.tool_result" }>> = {}): DomainEvent => ({
    type: "agent.tool_result",
    threadId: THREAD,
    turnId: TURN,
    toolUseId: "tu1",
    content: "héllo",
    isError: false,
    durationMs: 3,
    ...more,
  });

  it("adds the call and the bytes the model was given, in UTF-8, to the turn in one update", async () => {
    const statements = await apply([result()]);
    expect(statements).toHaveLength(1);
    const { values } = statements[0]!;
    expect(rendered(values.toolCalls).sql).toBe('"turns"."tool_calls" + 1');
    expect(values.toolErrors).toBeUndefined();
    expect(rendered(values.toolResultBytes)).toEqual({ sql: '"turns"."tool_result_bytes" + $1', params: [6] });
    // Nothing was clamped or captured: what the tool produced is what was shown.
    expect(rendered(values.toolRawBytes)).toEqual({ sql: '"turns"."tool_raw_bytes" + $1', params: [6] });
    // Captured outputs are the output store's to count, never the projection's.
    expect(values.capturedOutputs).toBeUndefined();
    expect(values.capturedBytes).toBeUndefined();
  });

  it("adds what the tool produced when it was more than the model saw", async () => {
    const [update] = await apply([result({ content: "short", rawBytes: 41_233, isError: true })]);
    expect(rendered(update!.values.toolRawBytes).params).toEqual([41_233]);
    expect(rendered(update!.values.toolResultBytes).params).toEqual([5]);
    expect(rendered(update!.values.toolErrors).sql).toBe('"turns"."tool_errors" + 1');
  });
});

describe("OrchestrationEngine", () => {
  it("answers a send that lost the claim with conflict, and starts nothing", async () => {
    // Both sends read the thread idle; the projection of the second finds it
    // already queued and throws, rolling its transaction back.
    const rows: unknown[][] = [
      [{ id: THREAD, projectId: PROJECT, status: "idle", provider: null, credentialSource: null, worktreeState: null }],
      [{ project: { ...project, containerState: "running" } }],
      [{ id: workspace.id, credentialPolicy: "member", role: "owner", canCreateProject: null, canCreateSession: null }],
    ];
    const chain: Record<string, unknown> = {};
    for (const step of ["from", "leftJoin", "where"]) chain[step] = () => chain;
    chain.limit = () => Promise.resolve(rows.shift() ?? []);
    const db = { select: () => chain } as unknown as Database;
    const store = {
      append: async () => {
        throw new ProjectionConflict("this thread already has a turn in progress");
      },
    } as unknown as EventStore;
    const reacted: string[] = [];
    const engine = new OrchestrationEngine(db, store, { react: (command) => reacted.push(command.type) });

    const result = await engine.dispatch(
      { userId: USER, sessionId: "s", scopes: ["read", "write", "exec"] },
      { type: "thread.send", threadId: THREAD, text: "again" },
    );

    expect(result).toEqual({ ok: false, code: "conflict", message: "this thread already has a turn in progress" });
    expect(reacted).toEqual([]);
    await engine.worker.drain();
  });

  it("opens a thread made in another's worktree on its own stream, not the source's", async () => {
    const rows: unknown[][] = [
      [{ id: THREAD, projectId: PROJECT, status: "running", provider: "omp", credentialSource: null, worktreeState: "ready", hash: "s0urce0hash0", branch: "ucch/s0urce0hash0", baseBranch: "main", treeHash: null }],
      [{ project: { ...project, containerState: "running" } }],
      [{ on: false }],
      [{ id: workspace.id, credentialPolicy: "member", role: "owner", canCreateProject: null, canCreateSession: null }],
    ];
    const chain: Record<string, unknown> = {};
    for (const step of ["from", "leftJoin", "where"]) chain[step] = () => chain;
    chain.limit = () => Promise.resolve(rows.shift() ?? []);
    const db = { select: () => chain } as unknown as Database;
    const targets: unknown[] = [];
    const store = {
      append: async (target: unknown) => {
        targets.push(target);
        return [];
      },
    } as unknown as EventStore;
    const engine = new OrchestrationEngine(db, store, { react: () => {} });
    const result = await engine.dispatch(
      { userId: USER, sessionId: "s", scopes: ["read", "write", "exec"] },
      { type: "thread.create", projectId: PROJECT, worktreeOf: THREAD },
    );
    expect(result).toEqual({ ok: true, events: [] });
    // `newId` is random in the engine: the stream is the created thread's, whatever it is.
    expect(targets).toEqual([{ projectId: PROJECT, threadId: expect.not.stringMatching(THREAD) }]);
    await engine.worker.drain();
  });

  it.each([
    { on: true, location: "cloud", hasCommit: true, branches: true },
    { on: false, location: "cloud", hasCommit: true, branches: false },
    // The project's own flag, from before the choice was the person's, no longer counts.
    { on: true, location: "cloud", hasCommit: false, branches: true },
    // A folder on this computer with no commit has nothing to fork.
    { on: true, location: "native", hasCommit: false, branches: false },
    { on: true, location: "native", hasCommit: true, branches: true },
    { on: false, location: "native", hasCommit: true, branches: false },
  ])("branches a new session by its creator's preference: $on, $location, $hasCommit", async ({ on, location, hasCommit, branches }) => {
    const rows: unknown[][] = [
      [{ project: { ...project, containerState: "running", location, sessionBranches: hasCommit } }],
      [{ on }],
      [{ id: workspace.id, credentialPolicy: "member", role: "owner", canCreateProject: null, canCreateSession: null }],
    ];
    const chain: Record<string, unknown> = {};
    for (const step of ["from", "leftJoin", "where"]) chain[step] = () => chain;
    chain.limit = () => Promise.resolve(rows.shift() ?? []);
    const made: DomainEvent[] = [];
    const store = {
      append: async (_target: unknown, events: DomainEvent[]) => {
        made.push(...events);
        return [];
      },
    } as unknown as EventStore;
    const engine = new OrchestrationEngine({ select: () => chain } as unknown as Database, store, { react: () => {} });
    const result = await engine.dispatch({ userId: USER, sessionId: "s", scopes: ["read", "write", "exec"] }, { type: "thread.create", projectId: PROJECT, baseBranch: "main" });
    expect(result).toMatchObject({ ok: true });
    const created = made.find((e) => e.type === "thread.created");
    expect(created?.type === "thread.created" && Boolean(created.baseBranch)).toBe(branches);
    await engine.worker.drain();
  });

  it("queues each command with its project's", async () => {
    const OTHER = "88888888-8888-8888-8888-888888888888";
    const engine = new OrchestrationEngine({} as Database, {} as EventStore, { react: () => {} }, () => {}, {
      projectOfThread: async (threadId) => (threadId === THREAD ? PROJECT : null),
    });
    expect(await engine.keyOf({ type: "project.start", projectId: PROJECT })).toBe(`p:${PROJECT}`);
    expect(await engine.keyOf({ type: "thread.create", projectId: PROJECT })).toBe(`p:${PROJECT}`);
    // A thread's commands share its project's queue...
    expect(await engine.keyOf({ type: "thread.send", threadId: THREAD, text: "hi" })).toBe(`p:${PROJECT}`);
    // ...or have one of their own when the thread cannot be found.
    expect(await engine.keyOf({ type: "thread.cancel", threadId: OTHER })).toBe(`t:${OTHER}`);
    expect(await engine.keyOf({ type: "project.create", workspaceId: OTHER, name: "x" } as never)).toBe(`w:${OTHER}`);
    expect(await engine.keyOf({ type: "preview.delete", hash: "abcdef123456" } as never)).toBe("preview:abcdef123456");
    expect(await engine.keyOf({ type: "terminal.input", terminalId: "t1", data: "x" })).toBe("terminal:t1");
    expect(
      await engine.keyOf({ type: "terminal.create", projectId: PROJECT, terminalId: "t1", cols: 80, rows: 24 }),
    ).toBe(`p:${PROJECT}`);
  });

  it("falls back to the thread's own queue when its project cannot be read", async () => {
    const engine = new OrchestrationEngine({} as Database, {} as EventStore, { react: () => {} }, () => {}, {
      projectOfThread: async () => {
        throw new Error("database down");
      },
    });
    expect(await engine.keyOf({ type: "thread.cancel", threadId: THREAD })).toBe(`t:${THREAD}`);
  });

  it("refuses starting or writing in a session to an account without chat access, before anything is read", async () => {
    const asked: string[] = [];
    const engine = new OrchestrationEngine({} as Database, {} as EventStore, { react: () => {} }, () => {}, {
      checkChat: async (principal) => {
        asked.push(principal.userId);
        return "no chat";
      },
      beforeSend: async () => {
        throw new Error("a refused message must not reopen the session");
      },
    });
    const person = { userId: USER, sessionId: "s", scopes: ["read", "write", "exec", "admin"] } as const;
    for (const command of [
      { type: "thread.send", threadId: THREAD, text: "hi" },
      { type: "thread.create", projectId: PROJECT },
    ] as const) {
      expect(await engine.dispatch({ ...person, scopes: [...person.scopes] }, command as never)).toMatchObject({
        ok: false,
        code: "forbidden",
        message: "no chat",
      });
    }
    expect(asked).toEqual([USER, USER]);
    await engine.worker.drain();
  });

  it("refuses a message its session's own subscription cannot run, before reopening it", async () => {
    const asked: string[] = [];
    const engine = new OrchestrationEngine({} as Database, {} as EventStore, { react: () => {} }, () => {}, {
      checkCredentials: async (_principal, threadId) => {
        asked.push(threadId);
        return "no subscription";
      },
      beforeSend: async () => {
        throw new Error("a refused message must not reopen the session");
      },
    });
    const person = { userId: USER, sessionId: "s", scopes: ["read", "write", "exec", "admin"] };
    expect(await engine.dispatch(person as never, { type: "thread.send", threadId: THREAD, text: "hi" } as never)).toMatchObject({
      ok: false,
      code: "forbidden",
      message: "no subscription",
    });
    expect(asked).toEqual([THREAD]);
    await engine.worker.drain();
  });
});

describe("reviews", () => {
  const REVIEW = "88888888-8888-4888-8888-888888888888";
  const ids = { projectId: PROJECT, reviewId: REVIEW, threadId: THREAD, scope: "commit", ref: "abc123" } as const;

  it("opens a row on the request and fills it in from the result", async () => {
    const [opened] = await apply([{ type: "review.requested", ...ids, focus: "the parser", requestedBy: USER }]);
    expect(opened).toEqual({
      op: "insert",
      table: "reviews",
      values: { id: REVIEW, projectId: PROJECT, threadId: THREAD, scope: "commit", ref: "abc123", focus: "the parser", requestedBy: USER },
    });
    const finding = { priority: "P0", confidence: 0.9, title: "t", body: "b", file: "a.ts", startLine: 2, endLine: 2 } as const;
    const [done] = await apply([
      {
        type: "review.completed",
        ...ids,
        verdict: { verdict: "incorrect", explanation: "e", confidence: 0.8 },
        findings: [finding],
        excluded: ["pnpm-lock.yaml"],
        model: "openai/gpt-5",
        costUsd: 0.12,
      },
    ]);
    expect(done).toMatchObject({
      op: "update",
      table: "reviews",
      values: { status: "completed", findings: [finding], excluded: ["pnpm-lock.yaml"], model: "openai/gpt-5", costUsd: 0.12 },
    });
    expect(rendered(wheres.get(done!)).params).toEqual([REVIEW]);
    const [failed] = await apply([{ type: "review.failed", ...ids, error: "no key" }]);
    expect(failed).toMatchObject({ op: "update", table: "reviews", values: { status: "failed", error: "no key" } });
  });
});
