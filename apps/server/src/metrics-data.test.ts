import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema, serverSettings, threads, turns, users, type Database } from "@ucch/db";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { cleanValue, listTables, readTable } from "./metrics-data.js";
import { describeConfig, systemReport } from "./metrics-system.js";
import type { Config } from "./config.js";
import type { BootRecord } from "./boot-record.js";
import { openTestDatabase, seedThread, TEST_DATABASE_AVAILABLE, type TestDatabase } from "./runs/test-db.js";

describe("cleaning a value", () => {
  it("redacts what is named or looks like a credential, and keeps counts", () => {
    expect(
      cleanValue({ inputTokens: 5, tokens: 9, apiKey: "x", nested: [{ access_token: "y", text: "GITHUB_TOKEN=ghp_abcdefghijkl" }], url: "postgres://u:p4ss@h/db" }),
    ).toEqual({
      inputTokens: 5,
      tokens: 9,
      apiKey: "<redacted>",
      nested: [{ access_token: "<redacted>", text: "GITHUB_TOKEN=<redacted>" }],
      url: "postgres://u:<redacted>@h/db",
    });
  });

  it("cuts long text after masking it", () => {
    const text = cleanValue(`${"a".repeat(10)} sk-ant-${"b".repeat(50)}`, 20) as string;
    expect(text).toContain("aaaaaaaaaa <redacted");
    expect(text).not.toContain("sk-ant");
  });
});

it("shows numbers and switches of the configuration, and text only by name", () => {
  const shown = describeConfig({ DB_POOL_MAX: 20, DEFAULT_MODEL: "m", SECRET_KEY: "k", DATABASE_URL: "postgres://u:p@h/d", GITHUB_ALLOWED_USERS: ["a"] } as unknown as Config);
  expect(shown).toEqual({ DB_POOL_MAX: 20, DEFAULT_MODEL: "m", SECRET_KEY: "<set>", DATABASE_URL: "<set>", GITHUB_ALLOWED_USERS: "<set>" });
});

describe.skipIf(!TEST_DATABASE_AVAILABLE)("the production database", () => {
  let test: TestDatabase;
  let db: Database;
  let userId: string;
  let threadId: string;

  beforeAll(async () => {
    test = await openTestDatabase();
    db = test.db;
    ({ userId, threadId } = await seedThread(db));
    await db.update(users).set({ passwordHash: "scrypt$hash", openrouterKeyEncrypted: "cipher" }).where(eq(users.id, userId));
    await db.insert(serverSettings).values({ id: "server", metrics: { secretHash: "deadbeef", access: "full" } });
    await db.insert(turns).values([
      { threadId, seq: 1, model: "opus", costUsd: 1, usage: { inputTokens: 10 } as never, createdAt: new Date("2026-12-01T10:00:00Z") },
      { threadId, seq: 2, model: "opus", costUsd: 2, error: "rate limit. try later", createdAt: new Date("2026-12-02T10:00:00Z") },
      { threadId, seq: 3, model: "sonnet", costUsd: 4, usage: { inputTokens: 30 } as never, createdAt: new Date("2026-12-02T11:00:00Z") },
    ]);
  }, 120_000);
  afterAll(() => test?.close());

  const rows = async (table: string, query: Parameters<typeof readTable>[2] = {}) => (await readTable(db, table, query)).rows as Record<string, unknown>[];

  it("withholds every credential column, whatever table it is in", async () => {
    const shown = (await listTables(db)).flatMap((t) => Object.keys(t.columns).map((c) => `${t.table}.${c}`));
    // Names a credential could have; a new column that matches is hidden, or named here on purpose.
    const suspicious = shown.filter((name) => /encrypted|secret|passw|passphrase|token|_hash$|_key$|code$|\.key$|cookie/.test(name.split(".")[1] ? `.${name.split(".")[1]}` : name));
    expect(suspicious.sort()).toMatchInlineSnapshot(`
      [
        "delegations.remote_hash",
        "device_pairings.public_key",
        "device_usage_days.cache_read_tokens",
        "device_usage_days.cache_write_tokens",
        "device_usage_days.input_tokens",
        "device_usage_days.output_tokens",
        "device_usage_days.project_key",
        "knowledge_documents.blob_key",
        "nodes.public_key",
        "notes.summary_hash",
        "project_stats.tokens",
        "resource_index.key",
        "resource_index.summary_hash",
        "secrets.key",
        "skill_grants.content_hash",
        "threads.tree_hash",
        "tool_outputs.exit_code",
        "usage_days.cache_read_tokens",
        "usage_days.cache_write_tokens",
        "usage_days.input_tokens",
        "usage_days.output_tokens",
        "usage_days.tokens",
        "user_skills.content_hash",
        "users.password_added_at",
        "users.password_username",
        "workspace_backups.encrypted",
      ]
    `);
  });

  it("reads every table", async () => {
    for (const value of Object.values(schema)) if (value instanceof PgTable) await readTable(db, getTableConfig(value).name, { limit: "1" });
  }, 60_000);

  it("shows rows without their credentials, and refuses to filter, sort or group by them", async () => {
    const [user] = await rows("users");
    expect(user).toHaveProperty("login");
    expect(JSON.stringify(user)).not.toMatch(/scrypt|cipher/);
    for (const query of [{ where: "password_hash.contains.s" }, { order: "password_hash" }, { group: "password_hash" }, { select: "password_hash" }]) {
      await expect(readTable(db, "users", query)).rejects.toThrow("withheld");
    }
    expect((await rows("server_settings"))[0]!.metrics).toEqual({ secretHash: "<redacted>", access: "full" });
    await expect(readTable(db, "server_settings", { where: "metrics>secretHash.contains.d" })).rejects.toThrow("withheld");
    await expect(readTable(db, "server_settings", { where: "metrics.contains.d" })).rejects.toThrow("name a key");
  });

  it("filters, orders and pages", async () => {
    expect((await rows("turns")).map((r) => r.seq)).toEqual([3, 2, 1]);
    expect((await rows("turns", { where: ["model.eq.opus", "cost_usd.gt.1.5"] })).map((r) => r.seq)).toEqual([2]);
    expect((await rows("turns", { where: "error.contains.LIMIT. try" })).map((r) => r.seq)).toEqual([2]);
    expect((await rows("turns", { where: "seq.in.1,3", order: "seq.asc", select: "seq,usage>inputTokens" }))).toEqual([
      { seq: 1, "usage>inputTokens": "10" },
      { seq: 3, "usage>inputTokens": "30" },
    ]);
    expect((await rows("turns", { where: `thread_id.eq.${threadId}` }))).toHaveLength(3);
    expect((await rows("threads", { where: "design.eq.false" }))).toHaveLength(1);
    expect(await readTable(db, "turns", { limit: "2" })).toMatchObject({ nextOffset: 2 });
    expect(await readTable(db, "turns", { limit: "2", offset: "2" })).toMatchObject({ nextOffset: null, rows: [{ seq: 1 }] });
  });

  it("groups and totals", async () => {
    expect(await rows("turns", { group: "model", sum: "cost_usd", order: "sum_cost_usd.asc" })).toEqual([
      { model: "opus", sum_cost_usd: 3, count: 2 },
      { model: "sonnet", sum_cost_usd: 4, count: 1 },
    ]);
    expect((await rows("turns", { group: "created_at:day" })).map((r) => r.count)).toEqual([2, 1]);
    expect(await rows("turns", { max: "usage>inputTokens" })).toEqual([{ "max_usage>inputTokens": 30, count: 3 }]);
    expect(await rows("turns", { count: "1", where: "error.notnull" })).toEqual([{ count: 1 }]);
    expect(await rows("turns", { group: "usage>inputTokens", where: "usage.notnull" })).toHaveLength(2);
  });

  it("answers a bad question with what is wrong", async () => {
    await expect(readTable(db, "nope", {})).rejects.toMatchObject({ status: 404 });
    await expect(readTable(db, "turns", { where: "nope.eq.1" })).rejects.toThrow('has no column "nope"');
    await expect(readTable(db, "turns", { where: "seq.eq.abc" })).rejects.toMatchObject({ status: 400 });
    await expect(readTable(db, "turns", { where: "seq.constructor.1" })).rejects.toThrow("unknown operator");
    await expect(readTable(db, "turns", { group: "usage" })).rejects.toThrow("JSON");
    await expect(readTable(db, "turns", { limit: "-1" })).rejects.toMatchObject({ status: 400 });
    // A name is an identifier or a parameter, never SQL.
    await expect(readTable(db, "turns", { select: 'seq"; drop table turns; --' })).rejects.toThrow("has no column");
    expect(await rows("turns", { where: "error.eq.'; drop table turns; --" })).toEqual([]);
    expect(await db.select({ id: threads.id }).from(threads)).toHaveLength(1);
  });

  it("reports on the system, naming what it could not read", async () => {
    const report = await systemReport({ db, config: { WORKSPACE_ROOT: "/nowhere-at-all" } as Config, boot: {} as BootRecord, docker: null });
    expect(report.host.disk).toHaveProperty("unavailable");
    expect(report.database.size).toMatchObject([{ version: expect.stringContaining("PostgreSQL") }]);
    expect(report.database.tables).toEqual(expect.arrayContaining([expect.objectContaining({ table: "turns" })]));
    expect(report.database.activity).toEqual(expect.any(Array));
  });
});
