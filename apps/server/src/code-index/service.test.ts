import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getTableColumns, getTableName, type Table } from "drizzle-orm";
import { codeIndexProjects, codeIndexWorkspaces, projects, workspaces } from "@ucch/db";
import { readServerCodeIndex, type ServerCodeIndexSettings } from "@ucch/protocol";
import type { CbmClient, CbmToolResult } from "./cbm-client.js";
import { CodeIndexService, type CodeIndexServiceDeps } from "./service.js";

/**
 * A database of a few rows in memory, for the queries the service makes.
 * Conditions are not read: each test has one project per workspace or
 * asks nothing a condition would change.
 */
function memoryDb() {
  const tables = new Map<string, Record<string, unknown>[]>();
  const rowsOf = (table: Table) => {
    const name = getTableName(table);
    if (!tables.has(name)) tables.set(name, []);
    return tables.get(name)!;
  };
  const keyOf = (table: Table) => Object.keys(getTableColumns(table))[0]!;
  const complete = (table: Table, values: Record<string, unknown>) => {
    const row: Record<string, unknown> = {};
    for (const key of Object.keys(getTableColumns(table))) row[key] = values[key] ?? null;
    return row;
  };
  const pick = (record: Record<string, Record<string, unknown> | undefined>, fields: Record<string, unknown> | undefined, from: Table) => {
    if (!fields) return { ...record[getTableName(from)] };
    const out: Record<string, unknown> = {};
    for (const [alias, column] of Object.entries(fields)) {
      const col = column as { table: Table };
      const table = col.table;
      const prop = Object.entries(getTableColumns(table)).find(([, c]) => c === column)?.[0];
      out[alias] = prop ? (record[getTableName(table)]?.[prop] ?? null) : null;
    }
    return out;
  };

  const db = {
    tables,
    insertRow(table: Table, values: Record<string, unknown>) {
      rowsOf(table).push(complete(table, values));
    },
    select(fields?: Record<string, unknown>) {
      let from: Table;
      const joins: { table: Table; left: boolean }[] = [];
      const run = () => {
        let records: Record<string, Record<string, unknown> | undefined>[] = rowsOf(from).map((row) => ({ [getTableName(from)]: row }));
        for (const join of joins) {
          const other = rowsOf(join.table);
          records = records.flatMap((record) => {
            // Joined on the one sensible key: a workspace by its id, an index row by its project.
            const base = record[getTableName(projects)] ?? record[getTableName(from)]!;
            const match = other.find((row) =>
              join.table === workspaces ? row.id === base.workspaceId : join.table === projects ? row.id === base.projectId : row.projectId === base.id,
            );
            if (!match && !join.left) return [];
            return [{ ...record, [getTableName(join.table)]: match }];
          });
        }
        return records.map((record) => pick(record, fields, from));
      };
      const chain: Record<string, unknown> = {
        from(table: Table) {
          from = table;
          return chain;
        },
        innerJoin(table: Table) {
          joins.push({ table, left: false });
          return chain;
        },
        leftJoin(table: Table) {
          joins.push({ table, left: true });
          return chain;
        },
        where: () => chain,
        orderBy: () => chain,
        limit: (n: number) => Promise.resolve(run().slice(0, n)),
        then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => Promise.resolve(run()).then(resolve, reject),
      };
      return chain;
    },
    insert(table: Table) {
      return {
        values(values: Record<string, unknown>) {
          const write = (set?: Record<string, unknown>) => {
            const rows = rowsOf(table);
            const key = keyOf(table);
            const existing = rows.find((row) => row[key] === values[key]);
            if (existing && set) Object.assign(existing, set);
            else if (!existing) rows.push(complete(table, values));
          };
          return {
            onConflictDoUpdate: ({ set }: { set: Record<string, unknown> }) => Promise.resolve().then(() => write(set)),
          };
        },
      };
    },
    update(table: Table) {
      return {
        set: (values: Record<string, unknown>) => ({
          where: () => {
            const done = Promise.resolve().then(() => rowsOf(table).map((row) => Object.assign(row, values)));
            return Object.assign(done, { returning: () => done });
          },
        }),
      };
    },
    delete(table: Table) {
      const remove = () => {
        const rows = rowsOf(table);
        return rows.splice(0, rows.length);
      };
      return {
        where: () => {
          const done = Promise.resolve().then(remove);
          return Object.assign(done, { returning: () => done });
        },
      };
    },
  };
  return db;
}

const WS = "00000000-0000-4000-8000-0000000000aa";
const P1 = "11111111-1111-4111-8111-111111111111";
const P2 = "22222222-2222-4222-8222-222222222222";

type Script = (name: string, args: Record<string, unknown>) => CbmToolResult | Promise<CbmToolResult>;

describe("CodeIndexService", () => {
  let root: string;
  let db: ReturnType<typeof memoryDb>;
  let settings: ServerCodeIndexSettings;
  let held: boolean;
  let heads: Record<string, string | null>;
  let calls: { name: string; args: Record<string, unknown> }[];
  let script: Script;
  let restarts: number;
  let service: CodeIndexService;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ucch-code-service-"));
    await mkdir(join(root, "cache"), { recursive: true });
    db = memoryDb();
    db.insertRow(workspaces, { id: WS, kind: "project", agentSettings: {} });
    db.insertRow(projects, { id: P1, workspaceId: WS, name: "api", hash: "aaa", stack: "laravel", repoUrl: "https://x:tok@github.com/acme/api.git" });
    settings = readServerCodeIndex({});
    held = false;
    heads = { [join(root, "ws", P1)]: "sha1" };
    calls = [];
    restarts = 0;
    script = async (name, args) => {
      if (name === "index_repository" && args.async) return { text: JSON.stringify({ project: args.name, state: "queued", async: true }), isError: false };
      if (name === "index_repository" && args.status) return { text: JSON.stringify({ project: args.name, state: "succeeded" }), isError: false };
      if (name === "index_status") return { text: JSON.stringify({ project: args.project, nodes: 120, edges: 340, status: "ready" }), isError: false };
      return { text: "{}", isError: false };
    };
    service = build();
  });
  afterEach(async () => {
    await service.stop();
    await rm(root, { recursive: true, force: true });
  });

  function build(extra: Partial<CodeIndexServiceDeps> = {}) {
    const client = {
      call: async (name: string, args: Record<string, unknown>) => {
        calls.push({ name, args });
        return script(name, args);
      },
      restart: async () => void restarts++,
    } as unknown as CbmClient;
    return new CodeIndexService({
      db: db as unknown as CodeIndexServiceDeps["db"],
      client,
      workspaceRoot: join(root, "ws"),
      cacheDir: join(root, "cache"),
      root,
      settings: () => settings,
      probe: () => ({ ok: true, version: "0.12.1" }),
      held: () => held,
      head: async (cwd) => heads[cwd] ?? null,
      timings: { pollMs: 5, heldRetryMs: 20, crossDebounceMs: 10, headCheckMs: 60_000, retryBaseMs: 5 },
      ...extra,
    });
  }

  const row = () => db.tables.get(getTableName(codeIndexProjects))?.[0];

  it("indexes a project's main checkout asynchronously, under the server's name for it", async () => {
    await writeFile(join(root, "cache", `ucch_${P1}.db`), Buffer.alloc(4096));
    await service.index(P1, "cloned");
    expect(row()).toMatchObject({ state: "queued", cbmName: `ucch_${P1}`, rootPath: join(root, "ws", P1) });
    await service.drain();
    const start = calls.find((c) => c.name === "index_repository" && c.args.async);
    expect(start!.args).toEqual({ repo_path: join(root, "ws", P1), name: `ucch_${P1}`, mode: "full", async: true });
    expect(calls.some((c) => c.name === "index_repository" && c.args.status === true)).toBe(true);
    expect(row()).toMatchObject({ state: "ready", indexedSha: "sha1", nodes: 120, edges: 340, sizeBytes: 4096, lastError: null });
    expect(await service.offersTools(P1, "claude")).toBe(true);
    settings = { ...settings, providers: { ...settings.providers, claude: false } };
    expect(await service.offersTools(P1, "claude")).toBe(false);
    expect(await service.offersTools(P1, "codex")).toBe(true);
  });

  it("retries a retryable failure twice, then marks the project's index as failed", async () => {
    script = async (name, args) =>
      name === "index_repository" && args.async ? { text: "daemon index job limit reached", isError: true } : { text: "{}", isError: false };
    await service.index(P1, "cloned");
    await service.drain();
    expect(calls.filter((c) => c.name === "index_repository")).toHaveLength(3);
    expect(row()).toMatchObject({ state: "error", lastError: { message: "daemon index job limit reached" } });
    expect(await service.offersTools(P1, "native")).toBe(false);
  });

  it("keeps a previous index serving when a reindex fails", async () => {
    await service.index(P1, "cloned");
    await service.drain();
    script = async (name, args) =>
      name === "index_repository" && args.status
        ? { text: JSON.stringify({ state: "failed", error: { code: "resource_limit_exceeded", message: "too many files", serving_index_preserved: true } }), isError: false }
        : name === "index_repository"
          ? { text: JSON.stringify({ state: "queued" }), isError: false }
          : { text: "{}", isError: false };
    await service.index(P1, "manual");
    await service.drain();
    expect(row()).toMatchObject({ state: "stale", lastError: { code: "resource_limit_exceeded", serving_index_preserved: true } });
    // Not retried: the same repository fails the same limit every time.
    expect(calls.filter((c) => c.name === "index_repository" && c.args.async)).toHaveLength(2);
    expect(await service.offersTools(P1, "native")).toBe(true);
  });

  it("stops waiting after the admin's duration, and stops the daemon's job with it", async () => {
    let now = 0;
    settings = { ...settings, maxDurationSec: 60 };
    script = async (name, args) => {
      if (name === "index_repository" && args.status) now += 61_000;
      return name === "index_repository" ? { text: JSON.stringify({ state: "running" }), isError: false } : { text: "{}", isError: false };
    };
    service = build({ now: () => now });
    await service.index(P1, "cloned");
    await service.drain();
    expect(restarts).toBe(1);
    expect(row()).toMatchObject({ state: "error", lastError: { code: "duration_exceeded", maxDurationSec: 60 } });
  });

  it("starts no index while the governor holds, and deletes anyway", async () => {
    held = true;
    await service.index(P1, "cloned");
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(calls).toEqual([]);
    expect((await service.live()).queue).toEqual({ queued: 1, running: 0, held: true });
    await service.remove(P2);
    await service.drain();
    expect(calls).toEqual([{ name: "delete_project", args: { project: `ucch_${P2}` } }]);
    held = false;
    await new Promise((resolve) => setTimeout(resolve, 60));
    await service.drain();
    expect(row()).toMatchObject({ state: "ready" });
  });

  it("deletes a project's index with the project, and drops its row", async () => {
    await service.index(P1, "cloned");
    await service.drain();
    calls.length = 0;
    await service.remove(P1);
    await service.drain();
    expect(calls).toEqual([{ name: "delete_project", args: { project: `ucch_${P1}` } }]);
    expect(row()).toBeUndefined();
  });

  it("reindexes when the checkout's HEAD moves past the indexed commit", async () => {
    await service.index(P1, "cloned");
    await service.drain();
    calls.length = 0;
    await service.checkHeads();
    await service.drain();
    expect(calls).toEqual([]);
    heads[join(root, "ws", P1)] = "sha2";
    await service.settled(P1);
    await service.drain();
    expect(calls.some((c) => c.name === "index_repository" && c.args.async)).toBe(true);
    expect(row()).toMatchObject({ state: "ready", indexedSha: "sha2" });
  });

  it("joins a HEAD check still going, and reads the rows once for it", async () => {
    await service.index(P1, "cloned");
    await service.drain();
    const select = vi.spyOn(db, "select");
    const first = service.checkHeads();
    expect(service.checkHeads()).toBe(first);
    await first;
    expect(select).toHaveBeenCalledTimes(1);
    const next = service.checkHeads();
    expect(next).not.toBe(first);
    await next;
  });

  it("does nothing while the binary is missing or the admin switched it off", async () => {
    const off = build({ probe: () => ({ ok: false, reason: "codebase-memory-mcp --version failed: ENOENT" }) });
    expect(off.unavailable()).toMatch(/ENOENT/);
    await off.index(P1, "cloned");
    await off.drain();
    expect(calls).toEqual([]);
    expect(row()).toBeUndefined();
    settings = { ...settings, enabled: false };
    expect(service.unavailable()).toMatch(/switched the code index off/);
    expect(await service.offersTools(P1, "native")).toBe(false);
    await off.stop();
  });

  it("follows the workspace's switch: off deletes every index, on queues them", async () => {
    await service.index(P1, "cloned");
    await service.drain();
    calls.length = 0;
    await service.workspaceSettingsChanged(WS, {}, { codeIndex: { enabled: false, linkProjects: true } });
    await service.drain();
    expect(calls).toEqual([{ name: "delete_project", args: { project: `ucch_${P1}` } }]);
    expect(row()).toBeUndefined();
    db.tables.get(getTableName(workspaces))![0]!.agentSettings = { codeIndex: { enabled: false } };
    expect(await service.offersTools(P1, "native")).toBe(false);
    db.tables.get(getTableName(workspaces))![0]!.agentSettings = {};
    await service.workspaceSettingsChanged(WS, { codeIndex: { enabled: false } }, {});
    await service.drain();
    expect(row()).toMatchObject({ state: "ready" });
  });

  it("at boot, requeues unfinished rows, indexes new projects and deletes orphans", async () => {
    const orphan = "99999999-9999-4999-8999-999999999999";
    await writeFile(join(root, "cache", `ucch_${orphan}.db`), "");
    await writeFile(join(root, "cache", "someone_else.db"), "");
    await service.start();
    await service.drain();
    expect(calls.filter((c) => c.name === "delete_project")).toEqual([{ name: "delete_project", args: { project: `ucch_${orphan}` } }]);
    expect(row()).toMatchObject({ state: "ready" });
  });

  it("links a workspace's projects, each in turn as the source, never all of the server's", async () => {
    db.insertRow(projects, { id: P2, workspaceId: WS, name: "mobile", hash: "bbb", stack: "expo", repoUrl: null });
    const cip = db.tables.get(getTableName(codeIndexProjects)) ?? [];
    db.tables.set(getTableName(codeIndexProjects), cip);
    for (const id of [P1, P2]) {
      cip.push({ projectId: id, cbmName: `ucch_${id}`, rootPath: join(root, "ws", id), state: "ready", indexedSha: "s", indexedAt: new Date(), nodes: 1, edges: 1, sizeBytes: 1, lastError: null, updatedAt: new Date() });
    }
    // The fake joins an index row to its project by id, so each project sees its own.
    script = async (name, args) => {
      if (name === "index_status") return { text: JSON.stringify({ cross_repo: { total_cross_edges: 3 } }), isError: false };
      return { text: JSON.stringify({ ok: true }), isError: false };
    };
    await service.workspaceSettingsChanged(WS, { codeIndex: { enabled: true, linkProjects: false } }, { codeIndex: { enabled: true, linkProjects: true } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    await service.drain();
    const cross = calls.filter((c) => c.args.mode === "cross-repo-intelligence");
    expect(cross.map((c) => [c.args.name, c.args.target_projects])).toEqual([
      [`ucch_${P1}`, [`ucch_${P2}`]],
      [`ucch_${P2}`, [`ucch_${P1}`]],
    ]);
    expect(cross.every((c) => !(c.args.target_projects as string[]).includes("*") && c.args.async === undefined)).toBe(true);
    expect(db.tables.get(getTableName(codeIndexWorkspaces))![0]).toMatchObject({ crossState: "ready", crossEdges: 3 });
  });

  it("maps a project workspace's projects, without credentials in the repository", async () => {
    db.insertRow(projects, { id: P2, workspaceId: WS, name: "mobile", hash: "bbb", stack: "expo", repoUrl: null });
    const map = await service.workspaceMap(P1);
    expect(map).toContain("- api (this session) · laravel · github.com/acme/api");
    expect(map).toContain("- mobile · expo");
    expect(map).not.toContain("tok");
    db.tables.get(getTableName(workspaces))![0]!.agentSettings = { codeIndex: { enabled: true, linkProjects: false } };
    expect(await service.workspaceMap(P1)).toBeNull();
  });
});
