import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createDatabase, projects, threads, turns, users, workspaces } from "@ucch/db";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { safeTimeZone, usageReport, wallSteps } from "./usage-report.js";

describe("safeTimeZone", () => {
  it("keeps a zone Intl knows and falls back to UTC otherwise", () => {
    expect(safeTimeZone("Asia/Kuala_Lumpur")).toBe("Asia/Kuala_Lumpur");
    expect(safeTimeZone("Mars/Olympus")).toBe("UTC");
    expect(safeTimeZone("'; drop table turns; --")).toBe("UTC");
    expect(safeTimeZone(undefined)).toBe("UTC");
  });
});

describe("wallSteps", () => {
  it("steps days from the first bucket to the last, both included", () => {
    expect(wallSteps("2026-11-27T00:00:00", "2026-11-29T00:00:00", "day")).toEqual([
      "2026-11-27T00:00:00",
      "2026-11-28T00:00:00",
      "2026-11-29T00:00:00",
    ]);
  });

  it("steps hours within today", () => {
    const hours = wallSteps("2026-11-29T00:00:00", "2026-11-29T09:00:00", "hour");
    expect(hours).toHaveLength(10);
    expect(hours.at(-1)).toBe("2026-11-29T09:00:00");
  });

  it("crosses a month end", () => {
    expect(wallSteps("2026-10-31T00:00:00", "2026-11-01T00:00:00", "day")).toEqual(["2026-10-31T00:00:00", "2026-11-01T00:00:00"]);
  });
});

/** Opt-in like the other database tests: needs `UCCH_TEST_DATABASE_URL` (see agent-outputs.test.ts). */
const ADMIN_URL = process.env.UCCH_TEST_DATABASE_URL;
const MIGRATIONS = fileURLToPath(new URL("../../../packages/db/migrations", import.meta.url));

describe.skipIf(!ADMIN_URL)("the done gate's figures in Postgres (plan13 Phase B)", () => {
  const name = `ucch_gate_${randomBytes(4).toString("hex")}`;
  let admin: postgres.Sql;
  let db: ReturnType<typeof createDatabase>;
  let workspaceId: string;
  let projectId: string;

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`create database ${name}`);
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${name}`;
    const migrator = postgres(url.toString(), { max: 1, onnotice: () => {} });
    await migrate(drizzle(migrator), { migrationsFolder: MIGRATIONS });
    await migrator.end();
    db = createDatabase(url.toString(), { max: 4 });
    const [user] = await db.insert(users).values({ login: "gate" }).returning();
    const [ws] = await db.insert(workspaces).values({ ownerUserId: user!.id, name: "W", slug: "w", hash: "gatews000001" }).returning();
    workspaceId = ws!.id;
    const [project] = await db.insert(projects).values({ hash: "gatepr000001", workspaceId, userId: user!.id, name: "p" }).returning();
    projectId = project!.id;
    // On unless a project turns it off.
    expect(project!.doneGate).toBe(true);
  }, 120_000);

  afterAll(async () => {
    await (db as unknown as { $client?: postgres.Sql })?.$client?.end();
    await admin?.unsafe(`drop database if exists ${name}`);
    await admin?.end();
  });

  let after = false;
  const run = async (provider: string | null, ...gates: ([number, boolean] | null)[]) => {
    const [thread] = await db.insert(threads).values({ projectId, provider, hash: randomBytes(6).toString("hex") }).returning();
    await db.insert(turns).values(gates.map((gate, seq) => ({ threadId: thread!.id, seq, ...(gate ? { gateRounds: gate[0], gatePassed: gate[1], ...(after ? { gateAfter: "done" as const } : {}) } : {}) })));
  };

  it("counts a run once, whether it was sent back inside its turn or by a follow-up", async () => {
    expect((await usageReport(db, workspaceId, "today", "UTC")).health.gate).toEqual({ runs: 0, firstTry: 0, fixed: 0 });
    await run("claude", [0, true], [1, true], [2, false], null);
    await run(null, [0, true]);
    // Sent back by one follow-up turn, which passed: one run, fixed.
    await run("omp", [0, false], [1, true]);
    // Both follow-ups failed: one run, still failing.
    await run("antigravity", [0, false], [1, false], [2, false]);
    expect((await usageReport(db, workspaceId, "today", "UTC")).health.gate).toEqual({ runs: 6, firstTry: 2, fixed: 2 });
    // Claude's checks after its turn send it back by a follow-up too.
    after = true;
    await run("claude", [0, false], [1, true]);
    expect((await usageReport(db, workspaceId, "today", "UTC")).health.gate).toEqual({ runs: 7, firstTry: 2, fixed: 3 });
  });
});
