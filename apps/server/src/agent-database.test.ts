import { describe, expect, it, vi } from "vitest";
import type { StatementResult } from "@ucch/protocol";
import { AgentDatabase, formatResults, type AgentDatabaseDeps, type DbApproval } from "./agent-database.js";
import { encryptSecret } from "./crypto.js";
import type { DbAdapter, DbTarget } from "./db-manager/index.js";

const KEY = "11".repeat(32);
const WS = "00000000-0000-4000-8000-000000000001";
const CONN = {
  id: "abcdef12-0000-4000-8000-000000000002",
  workspaceId: WS,
  name: "Shop",
  engine: "postgresql",
  host: "db.internal.example",
  port: 5432,
  username: "shop_admin",
  passwordEncrypted: encryptSecret("s3cret-pw", KEY),
  database: "shop",
  createdAt: new Date(0),
};

/** A db whose selects resolve, in order, to `results`: the session row first, then the connection lookup. */
function fakeDb(results: unknown[][]) {
  const queue = [...results];
  const chain: Record<string, unknown> = {};
  for (const m of ["select", "from", "innerJoin", "where"]) chain[m] = () => chain;
  chain.limit = async () => queue.shift() ?? [];
  chain.orderBy = async () => queue.shift() ?? [];
  return chain;
}

function setup(opts: { outputs?: AgentDatabaseDeps["outputs"]; readOnly?: boolean; member?: boolean; access?: "none" | "view" | "full"; results?: StatementResult[] } = {}) {
  const session = { readOnly: opts.readOnly ?? false, createdBy: "u1", creator: "u1", workspaceId: WS };
  const runSql = vi.fn<DbAdapter["runSql"]>(async (): Promise<StatementResult[]> => opts.results ?? [{ statement: "x", durationMs: 1, columns: ["id"], rows: [[1]] }]);
  const targets: DbTarget[] = [];
  const access = opts.access ?? "full";
  const deps: AgentDatabaseDeps = {
    ...(opts.outputs ? { outputs: opts.outputs } : {}),
    db: fakeDb([[session], [CONN]]) as unknown as AgentDatabaseDeps["db"],
    secretKey: KEY,
    adapterFor: (target) => {
      targets.push(target);
      return { runSql } as unknown as DbAdapter;
    },
    workspaceAllows: async () => opts.member ?? true,
    accountAllows: async (_user, _area, need) => access === "full" || (access === "view" && need === "view"),
  };
  return { service: new AgentDatabase(deps), runSql, targets };
}

const allow: DbApproval = async () => ({ behavior: "allow" });

describe("AgentDatabase", () => {
  it("runs a read at once, read-only, without asking", async () => {
    const { service, runSql, targets } = setup();
    const approve = vi.fn(allow);
    const out = await service.call("t", "db_query", { connection: "db:abcdef12", sql: "SELECT id FROM orders" }, approve);
    expect(out.isError).toBe(false);
    expect(approve).not.toHaveBeenCalled();
    expect(runSql).toHaveBeenCalledWith("SELECT id FROM orders", expect.objectContaining({ readOnly: true, maxRows: 200 }));
    expect(targets[0]!.password).toBe("s3cret-pw");
    expect(out.content).toContain("(ran read-only)");
    expect(out.content).not.toContain("(1 ms)");
    const detailed = await setup().service.call("t", "db_query", { connection: "Shop", sql: "SELECT id FROM orders", response_format: "detailed" }, approve);
    expect(detailed.content).toContain("x (1 ms)");
  });

  it("asks before a write and runs it once allowed", async () => {
    const { service, runSql } = setup({ results: [{ statement: "x", durationMs: 1, affectedRows: 3 }] });
    const approve = vi.fn(allow);
    const out = await service.call("t", "db_query", { connection: "Shop", sql: "UPDATE orders SET paid = true" }, approve);
    expect(approve).toHaveBeenCalledWith(
      expect.objectContaining({ connection: "Shop", engine: "postgresql", database: "shop", sql: "UPDATE orders SET paid = true", statements: 1 }),
    );
    expect(runSql.mock.calls[0]![1]).not.toHaveProperty("readOnly");
    expect(out.content).toContain("3 rows affected");
  });

  it("runs nothing when the person denies, and passes their note on", async () => {
    const { service, runSql } = setup();
    const out = await service.call("t", "db_query", { connection: "Shop", sql: "DELETE FROM orders" }, async () => ({ behavior: "deny", message: "only archive them" }));
    expect(runSql).not.toHaveBeenCalled();
    expect(out.isError).toBe(true);
    expect(out.content).toContain("only archive them");
  });

  it("refuses writes in a read-only session without asking", async () => {
    const { service, runSql } = setup({ readOnly: true });
    const approve = vi.fn(allow);
    const out = await service.call("t", "db_query", { connection: "Shop", sql: "DROP TABLE orders" }, approve);
    expect(out.isError).toBe(true);
    expect(approve).not.toHaveBeenCalled();
    expect(runSql).not.toHaveBeenCalled();
  });

  it("refuses a viewer and an account without database access", async () => {
    const viewer = await setup({ member: false }).service.call("t", "db_connections", {}, allow);
    expect(viewer.isError).toBe(true);
    const limited = await setup({ access: "none" }).service.call("t", "db_connections", {}, allow);
    expect(limited.isError).toBe(true);
  });

  it("lets a view-only account read but not write", async () => {
    const { service, runSql } = setup({ access: "view" });
    const approve = vi.fn(allow);
    const out = await service.call("t", "db_query", { connection: "Shop", sql: "INSERT INTO t VALUES (1)" }, approve);
    expect(out.isError).toBe(true);
    expect(approve).not.toHaveBeenCalled();
    expect(runSql).not.toHaveBeenCalled();
  });

  it("never shows a host, user or password", async () => {
    const { service } = setup();
    // db_connections reads the list with orderBy: the session row, then the list.
    const out = await service.call("t", "db_connections", {}, allow);
    expect(out.content).toContain("db:abcdef12 · Shop (postgresql, database shop)");
    for (const secret of ["db.internal.example", "shop_admin", "s3cret-pw"]) expect(out.content).not.toContain(secret);
  });
});

describe("formatResults", () => {
  it("prints rows as tab-separated text with NULLs and a cut note", () => {
    const text = formatResults([{ statement: "SELECT", durationMs: 2, columns: ["a", "b"], rows: [[1, null]], truncated: true }], 1, false);
    expect(text).toContain("a\tb\n1\tNULL");
    expect(text).toContain("cut to the first 200");
  });

  it("says when a batch stopped early", () => {
    const text = formatResults([{ statement: "bad", durationMs: 1, error: "syntax error" }], 3, true);
    expect(text).toContain("ERROR: syntax error");
    expect(text).toContain("Stopped after statement 1");
  });
});

it.each(["store", "failure", "absent"])("pages database results with %s", async mode => {
  const store = vi.fn(async () => {
    if (mode === "failure") throw new Error("offline");
    return { id: "out_1234567890", bytes: 100, lines: 60 };
  });
  const rows = Array.from({ length: 55 }, (_, i) => [`row-${i}`]);
  const { service } = setup({
    ...(mode === "absent" ? {} : { outputs: { store, call: vi.fn() } }),
    results: [{ statement: "select", durationMs: 1, columns: ["name"], rows }],
  });
  const out = await service.call("t", "db_query", { connection: "Shop", sql: "SELECT name FROM orders" }, allow);
  expect(out.content).toContain("5 more rows");
  expect(out.content).not.toContain("row-50");
  expect(Buffer.byteLength(out.content)).toBeLessThan(8192);
  if (mode === "store") {
    expect(store).toHaveBeenCalledWith(expect.objectContaining({ threadId: "t", text: expect.stringContaining("row-54") }));
    expect(out.content).toContain("out_1234567890");
  } else expect(out.content).toContain("LIMIT/OFFSET");
});

it("stores an oversized multibyte row without clipping its cells", async () => {
  const store = vi.fn(async () => ({ id: "out_abcdefghij", bytes: 12000, lines: 5 }));
  const data = "猫".repeat(4000);
  const { service } = setup({
    outputs: { store, call: vi.fn() },
    results: [{ statement: "select", durationMs: 1, columns: ["name"], rows: [[data]] }],
  });
  const out = await service.call("t", "db_query", { connection: "Shop", sql: "SELECT name FROM orders" }, allow);
  expect(Buffer.byteLength(out.content)).toBeLessThan(8192);
  expect(out.content).toContain("output_read");
  expect(store).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining(data) }));
});
