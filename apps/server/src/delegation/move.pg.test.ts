import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { projectDevices, threads, turns } from "@ucch/db";
import { LOCAL_NODE_ID, type DelegateMethod, type DomainEvent } from "@ucch/protocol";
import { TEST_DATABASE_AVAILABLE } from "../runs/test-db.js";
import { treeFor } from "../trees.js";
import { moveStatus, type LeaveDeps } from "./leave.js";
import { registerMoveRoutes } from "./move-routes.js";
import { packFiles, safePath, unpackFiles } from "./move.js";
import { DelegationService } from "./service.js";
import { ShellLink } from "./shell-link.js";
import { dropTemplate, pair, run, until, type Side } from "./test-support.js";

let world: Awaited<ReturnType<typeof pair>> | null = null;
afterEach(async () => {
  await world?.close();
  world = null;
});
afterAll(dropTemplate);

const threadOf = async (side: Side, id: string) => (await side.db.select().from(threads).where(eq(threads.id, id)).limit(1))[0];
const say = (side: Side, threadId: string, text: string) => side.engine.dispatch(side.principal, { type: "thread.send", threadId, text });
const idle = (side: Side, threadId: string) => until("the turn to end", async () => (await threadOf(side, threadId))?.status === "idle");
async function talk(side: Side, threadId: string, text: string) {
  const sent = await say(side, threadId, text);
  if (!sent.ok) throw new Error(sent.message);
  await idle(side, threadId);
}
/** Whether a turn can be started in a session: the one thing two copies may never both allow. */
async function writable(side: Side, threadId: string | null | undefined): Promise<boolean> {
  const row = threadId ? await threadOf(side, threadId) : null;
  return Boolean(row && row.sealedBy === null);
}

async function leave(side: Side, machine: { nodeId: string | null; name: string }, threadId: string, names: string[] = []) {
  const started = await side.client.startMove({ threadId, projectId: side.projectId, userId: side.userId, machine, title: "Fix the login", names });
  if ("error" in started) throw new Error(started.error);
  return started.id;
}
const cloud = { nodeId: null, name: "cloud" };
const ended = (side: Side, id: string) => until("the move to end", async () => {
  const row = await side.records.origin.get(id);
  return row?.finishedAt ? row : null;
});
const words = (events: DomainEvent[]) => events.flatMap((e) => (e.type === "user.message" ? [`> ${e.text}`] : e.type === "agent.message" ? [String((e.content[0] as { text?: string }).text)] : []));

/** A laptop session that has said something and has every kind of uncommitted work. */
async function begun(side: Side) {
  side.script = async ({ text }) => `heard ${text}`;
  const threadId = await side.thread();
  await talk(side, threadId, "one");
  await talk(side, threadId, "two");
  await writeFile(join(side.project, "README.md"), "edited, not committed\n");
  await writeFile(join(side.project, "new.txt"), "untracked\n");
  await writeFile(join(side.project, ".env"), "SECRET=1\n");
  return threadId;
}

describe.runIf(TEST_DATABASE_AVAILABLE)("a session that moves from a laptop to the cloud", { timeout: 90_000 }, () => {
  it("brings its conversation, commits and edits, and goes on there; the old copy only shows", async () => {
    world = await pair();
    const { laptop, server } = world;
    const threadId = await begun(laptop);
    run(laptop.project, "add", "new.txt");
    run(laptop.project, "commit", "-qm", "second");
    const head = run(laptop.project, "rev-parse", "HEAD");
    await writeFile(join(laptop.project, "later.txt"), "untracked\n");
    const before = run(laptop.project, "status", "--porcelain");
    const row = await ended(laptop, await leave(laptop, cloud, threadId));
    expect([row.state, row.error]).toEqual(["active", null]);

    const there = (await threadOf(server, row.remoteThreadId!))!;
    expect(there).toMatchObject({ status: "idle", sealedBy: null, title: "Fix the login", provider: null, providerSessionId: null, hash: row.remoteHash });
    const tree = treeFor(server.ws, server.projectId, there);
    expect(run(tree, "rev-parse", "HEAD")).toBe(head);
    expect(run(tree, "status", "--porcelain")).toBe(before);
    expect(run(tree, "branch", "--show-current")).toBe(there.branch);
    expect(await readFile(join(tree, "README.md"), "utf8")).toBe("edited, not committed\n");
    // What git ignores stays behind unless it was ticked, and the cloud's own project is untouched.
    expect(existsSync(join(tree, ".env"))).toBe(false);
    expect(run(server.project, "status", "--porcelain")).toBe("");
    expect(run(server.project, "branch", "--format=%(refname:short)")).toBe("main");

    const here = await laptop.store.readThread(threadId);
    const arrived = await server.store.readThread(there.id);
    expect(words(arrived.map((e) => e.event))).toEqual(["> one", "heard one", "> two", "heard two"]);
    expect(arrived.map((e) => e.seq)).toEqual(arrived.map((_, i) => i));
    expect(arrived.at(-1)!.event).toMatchObject({ type: "thread.arrived", from: "laptop" });
    // The times are when it was said; the turns keep their ids, and cost nothing twice.
    const first = (list: typeof here) => list.find((e) => e.event.type === "user.message")!.createdAt;
    expect(first(arrived)).toBe(first(here));
    const ids = (list: typeof here) => list.flatMap(({ event }) => (event.type === "turn.started" ? [event.turnId] : []));
    expect(ids(arrived)).toEqual(ids(here));
    expect(await server.db.select({ cost: turns.costUsd, stop: turns.stopReason }).from(turns).where(eq(turns.threadId, there.id))).toEqual([{ cost: 0, stop: "end_turn" }, { cost: 0, stop: "end_turn" }]);

    // One of the two can be spoken to.
    expect(await say(laptop, threadId, "three")).toMatchObject({ ok: false, code: "conflict", message: "this session moved to cloud. Open it there to go on" });
    expect(run(laptop.project, "status", "--porcelain").split("\n").length).toBe(before.split("\n").length);
    expect(run(laptop.project, "for-each-ref", "refs/ucch")).toBe("");
    server.script = async ({ text, tree: folder }) => `${text} in ${folder === tree}`;
    await talk(server, there.id, "three");
    expect(words(await server.history(there.id)).at(-1)).toBe("three in true");
    // Its owner's session, not work held to a level.
    expect(server.host.modeOf(there.id)).toBeNull();
    await until("the cloud hears that it is known", async () => (await server.records.host.get(row.id))?.ackedAt);
    // Nothing may tidy it away later, and its folder is still found after a restart.
    await server.records.host.update(row.id, { ackedAt: new Date(0) });
    await server.host.sweep();
    await server.restart();
    expect(await server.records.host.get(row.id)).not.toBeNull();
    await talk(server, there.id, "four");
    expect([laptop.errors, server.errors]).toEqual([[], []]);
  });

  it("copies the ignored files that were ticked, and keeps them ignored there", async () => {
    world = await pair();
    const { laptop, server } = world;
    const threadId = await begun(laptop);
    await mkdir(join(laptop.project, "local"));
    await writeFile(join(laptop.project, "local", "a.bin"), Buffer.alloc(700_000, 7));
    await writeFile(join(laptop.project, "local", "empty"), "");
    await writeFile(join(laptop.project, "other.key"), "stays");
    // Ignored by this computer alone: the cloud would take them for new work.
    await writeFile(join(laptop.project, ".git", "info", "exclude"), "local/\nother.key\n");
    const row = await ended(laptop, await leave(laptop, cloud, threadId, [".env", "local/"]));
    expect(row.state).toBe("active");
    const tree = treeFor(server.ws, server.projectId, (await threadOf(server, row.remoteThreadId!))!);
    expect(await readFile(join(tree, ".env"), "utf8")).toBe("SECRET=1\n");
    expect((await stat(join(tree, "local/a.bin"))).size).toBe(700_000);
    expect((await stat(join(tree, "local/empty"))).size).toBe(0);
    expect(existsSync(join(tree, "other.key"))).toBe(false);
    expect(run(tree, "status", "--porcelain")).toBe("M README.md\n?? new.txt");
  });

  it("waits for the turn that runs, and refuses a message while it is on its way", async () => {
    world = await pair();
    const { laptop, toServer } = world;
    const threadId = await laptop.thread();
    let finish!: () => void;
    laptop.script = () => new Promise((resolve) => { finish = () => resolve("finished"); });
    await say(laptop, threadId, "long");
    await until("it runs", () => finish !== undefined);
    const id = await leave(laptop, cloud, threadId);
    await new Promise((resolve) => setTimeout(resolve, 300));
    let row = (await laptop.records.origin.get(id))!;
    expect(moveStatus(row, true, true)).toMatchObject({ waitsForTurn: true, can: ["stop"] });
    expect(toServer.calls).toEqual([]);
    let refused: unknown = null;
    toServer.before = async (method) => {
      if (method === "delegate.start") refused ??= await say(laptop, threadId, "more");
      return true;
    };
    finish();
    row = await ended(laptop, id);
    expect(row.state).toBe("active");
    expect(refused).toMatchObject({ ok: false, message: "this session is moving to cloud. Wait for it, or stop the move" });
    expect(words(await world.server.history(row.remoteThreadId!))).toEqual(["> long", "finished"]);
  });

  // Every place the link can break, before the call arrives and after it was acted on.
  const steps: DelegateMethod[] = ["delegate.offer", "delegate.put", "delegate.start", "delegate.follow", "delegate.commit"];
  it.each(steps.flatMap((method) => [[method, "lost on the way"], [method, "answer lost"]] as const))("never leaves two writable copies: %s, %s", async (method, how) => {
    world = await pair();
    const { laptop, server, toServer } = world;
    const threadId = await begun(laptop);
    let cut = false;
    let both = 0;
    const look = async () => {
      const host = (await server.records.host.all()).find((r) => r.kind === "move");
      if ((await writable(laptop, threadId)) && (await writable(server, host?.threadId))) both += 1;
    };
    const breaks = (at: "lost on the way" | "answer lost") => async (called: DelegateMethod) => {
      await look();
      if (cut && laptop.link === null) return false;
      if (called !== method || how !== at || cut) return true;
      cut = true;
      laptop.link = null;
      return false;
    };
    toServer.before = breaks("lost on the way");
    toServer.after = breaks("answer lost");
    const id = await leave(laptop, cloud, threadId);
    await until("the link to break", () => cut);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const row = (await laptop.records.origin.get(id))!;
    await look();
    if (method === "delegate.commit") {
      // Nobody here can tell whether it was heard: this copy must not go on.
      expect(row.state).toBe("committing");
      expect(await laptop.client.stopMove(id)).toBe(false);
      expect(await writable(laptop, threadId)).toBe(false);
      expect(await say(laptop, threadId, "x")).toMatchObject({ ok: false });
      expect(moveStatus(row, false, true).can).toEqual(["copy"]);
    } else expect(await writable(laptop, threadId)).toBe(true);
    laptop.link = toServer;
    await laptop.client.linkChanged(null);
    const done = await ended(laptop, id);
    await look();
    expect([done.state, done.error, both]).toEqual(["active", null, 0]);
    expect(words(await server.history(done.remoteThreadId!))).toEqual(["> one", "heard one", "> two", "heard two"]);
    expect((await server.db.select().from(threads)).length).toBe(1);
    expect(await writable(server, done.remoteThreadId)).toBe(true);
  });

  it.each(steps)("goes on after either side restarts at %s", async (method) => {
    for (const which of ["laptop", "server"] as const) {
      world = await pair();
      const { laptop, server, toServer } = world;
      const threadId = await begun(laptop);
      let restarting: Promise<void> | null = null;
      toServer.after = (called) => {
        if (called !== method || restarting) return true;
        restarting = world![which].restart();
        return false;
      };
      const id = await leave(laptop, cloud, threadId, [".env"]);
      const row = await ended(laptop, id);
      await restarting;
      if (row.state !== "active") throw new Error(`${which} at ${method}: ${row.state} ${row.error}`);
      expect(words(await server.history(row.remoteThreadId!))).toEqual(["> one", "heard one", "> two", "heard two"]);
      expect((await server.db.select().from(threads)).length).toBe(1);
      expect([await writable(laptop, threadId), await writable(server, row.remoteThreadId)]).toEqual([false, true]);
      await world.close();
      world = null;
    }
  });

  it("can be stopped until this copy is sealed and the other was asked; then the cloud's copy goes", async () => {
    world = await pair();
    const { laptop, server, toServer } = world;
    const threadId = await begun(laptop);
    // Sealed, and the word not sent: "Continue here".
    const original = laptop.records.origin.update.bind(laptop.records.origin);
    laptop.records.origin.update = (async (id: string, patch: { state?: string }, options: { from?: readonly string[] }) => {
      if (patch.state === "committing" && laptop.link) {
        laptop.link = null;
        return null;
      }
      return original(id, patch as never, options as never);
    }) as never;
    const id = await leave(laptop, cloud, threadId);
    await until("it is sealed", async () => (await laptop.records.origin.get(id))?.state === "source_sealed");
    laptop.records.origin.update = original;
    expect(await writable(laptop, threadId)).toBe(false);
    expect(moveStatus((await laptop.records.origin.get(id))!, false, true).can).toEqual(["continue"]);
    const copy = (await server.records.host.get(id))!;
    expect(copy.state).toBe("prepared");
    expect(await say(server, copy.threadId!, "too early")).toMatchObject({ ok: false, code: "conflict" });
    expect(await laptop.client.stopMove(id)).toBe(true);
    expect(await writable(laptop, threadId)).toBe(true);
    laptop.link = toServer;
    await laptop.client.linkChanged(null);
    await until("the cloud drops its copy", async () => (await server.records.host.get(id))?.state === "cancelled" && !(await threadOf(server, copy.threadId!)));
    expect(existsSync(server.git.treeOf(server.projectId, copy.remoteHash!))).toBe(false);
    // A late word finds the stored "no".
    expect(await toServer.call("delegate.commit", { id, decision: "activate" }, { deadlineMs: 1_000 })).toMatchObject({ state: "cancelled" });
    await talk(laptop, threadId, "three");

    // And it can leave again.
    const again = await ended(laptop, await leave(laptop, cloud, threadId));
    expect(again.state).toBe("active");
    expect(words(await server.history(again.remoteThreadId!)).at(-1)).toBe("heard three");
  });

  it("opens this copy again only on the cloud's stored no, and offers a copy when the cloud has lost it", async () => {
    world = await pair();
    const { laptop, server, toServer } = world;
    const one = await begun(laptop);
    // The cloud gave it up by itself before the word came.
    toServer.before = async (method) => {
      if (method === "delegate.commit") for (const row of await server.records.host.open()) await toServer.call("delegate.cancel", { id: row.id }, { deadlineMs: 1_000 });
      return true;
    };
    const refused = await ended(laptop, await leave(laptop, cloud, one));
    expect(refused.state).toBe("failed");
    expect(refused.error).toMatch(/The session goes on here/);
    await talk(laptop, one, "three");

    // It took over, its answer was lost, and then so was everything it knew.
    toServer.before = () => true;
    toServer.after = async (method) => {
      if (method !== "delegate.commit") return true;
      for (const row of await server.records.host.all()) await server.records.host.remove(row.id);
      return false;
    };
    const id = await leave(laptop, cloud, one);
    const lost = await ended(laptop, id);
    expect(lost).toMatchObject({ state: "failed", reason: "not_found" });
    expect(await writable(laptop, one)).toBe(false);
    expect(await laptop.client.stopMove(id)).toBe(false);
    expect(moveStatus(lost, true, true)).toMatchObject({ lost: true, can: ["copy"] });
    expect(await laptop.client.startMove({ threadId: one, projectId: laptop.projectId, userId: laptop.userId, machine: cloud, title: "x", names: [] })).toMatchObject({ error: expect.stringMatching(/Make a copy here/) });
  });

  it("does not go when the files or the conversation changed after they were sent", async () => {
    world = await pair();
    const { laptop, server, toServer } = world;
    const threadId = await begun(laptop);
    toServer.before = async (method) => {
      if (method === "delegate.start") await writeFile(join(laptop.project, "late.txt"), "late");
      return true;
    };
    const row = await ended(laptop, await leave(laptop, cloud, threadId));
    expect(row).toMatchObject({ state: "failed", error: expect.stringMatching(/changed while it was being sent/) });
    expect(await writable(laptop, threadId)).toBe(true);
    await until("the cloud drops its copy", async () => (await server.db.select().from(threads)).length === 0);
  });

  it("says why when the cloud's disk is full, the work cannot be packed, or a file cannot be sent", async () => {
    let full: string | null = "there is not enough free disk space for it there";
    world = await pair({ server: { host: { room: async () => full } } });
    const { laptop } = world;
    const threadId = await begun(laptop);
    const disk = await ended(laptop, await leave(laptop, cloud, threadId));
    expect(disk).toMatchObject({ state: "refused", reason: "disk" });
    full = null;
    await symlink("/etc/hostname", join(laptop.project, "node_modules"));
    expect((await ended(laptop, await leave(laptop, cloud, threadId, ["node_modules"]))).error).toMatch(/“node_modules” is a link/);
    run(laptop.project, "checkout", "-q", "--detach");
    laptop.refusal = "The project's folder is on no branch. Switch to one first.";
    expect((await ended(laptop, await leave(laptop, cloud, threadId))).error).toBe(laptop.refusal);
    expect(await writable(laptop, threadId)).toBe(true);
    await rm(join(laptop.project, "node_modules"));
  });

  it("moves a long conversation whole, and back again under turn ids of its own", async () => {
    world = await pair();
    const { laptop, server, toServer } = world;
    const threadId = await laptop.thread();
    laptop.script = async ({ emit }) => {
      for (let i = 0; i < 1_500; i += 50) {
        await emit(...Array.from({ length: 50 }, (_, n) => [
          { type: "agent.tool_use", toolUseId: `u${i + n}`, name: "Bash", input: { command: `echo ${i + n}` } },
          { type: "agent.tool_result", toolUseId: `u${i + n}`, content: `${i + n} ${"x".repeat(200)}`, isError: false, durationMs: 1 },
        ]).flat());
      }
      return "counted";
    };
    await talk(laptop, threadId, "count");
    const out = await ended(laptop, await leave(laptop, cloud, threadId));
    expect(out.state).toBe("active");
    const kinds = (events: DomainEvent[]) => events.filter((e) => e.type === "agent.tool_result").map((e) => (e.type === "agent.tool_result" ? e.content.split(" ")[0] : ""));
    expect(kinds(await server.history(out.remoteThreadId!))).toEqual(Array.from({ length: 1_500 }, (_, i) => String(i)));

    server.script = async ({ tree }) => { await writeFile(join(tree, "cloud.txt"), "made there"); return "in the cloud"; };
    await talk(server, out.remoteThreadId!, "go on");
    const back = await ended(server, await leave(server, { nodeId: "device-1", name: "laptop" }, out.remoteThreadId!));
    expect([back.state, back.error]).toEqual(["active", null]);
    const home = (await threadOf(laptop, back.remoteThreadId!))!;
    expect(home.id).not.toBe(threadId);
    // In UCCH's own folder, never the person's.
    const tree = treeFor(laptop.ws, laptop.projectId, home);
    expect(tree.startsWith(laptop.ws)).toBe(true);
    expect(await readFile(join(tree, "cloud.txt"), "utf8")).toBe("made there");
    expect(existsSync(join(laptop.project, "cloud.txt"))).toBe(false);
    expect(run(laptop.project, "branch", "--format=%(refname:short)")).toBe("main");
    const history = await laptop.history(home.id);
    expect(words(history)).toEqual(["> count", "counted", "> go on", "in the cloud"]);
    const own = (await laptop.db.select({ id: turns.id }).from(turns).where(eq(turns.threadId, home.id))).map((t) => t.id);
    expect(own).toHaveLength(2);
    // Each event names a turn of this session: the one that was here before has another name now.
    for (const event of history) if ("turnId" in event && event.turnId) expect(own).toContain(event.turnId);
    expect(await writable(laptop, threadId)).toBe(false);
    expect(toServer.calls.filter((m) => m === "delegate.put").length).toBeGreaterThan(1);
    expect([laptop.errors, server.errors]).toEqual([[], []]);
  });

  it("moves a cloud session with a folder of its own", async () => {
    world = await pair();
    const { laptop, server } = world;
    const threadId = await server.thread("main");
    const source = (await threadOf(server, threadId))!;
    server.script = async ({ tree }) => { await writeFile(join(tree, "w.txt"), "w"); return "ok"; };
    await talk(server, threadId, "work");
    const row = await ended(server, await leave(server, { nodeId: "device-1", name: "laptop" }, threadId));
    expect([row.state, row.error]).toEqual(["active", null]);
    const there = (await threadOf(laptop, row.remoteThreadId!))!;
    expect(run(treeFor(laptop.ws, laptop.projectId, there), "status", "--porcelain")).toBe("?? w.txt");
    expect(run(treeFor(server.ws, server.projectId, source), "status", "--porcelain")).toBe("?? w.txt");
  });

  it("is started, stopped and copied from the session's menu, by the person whose session it is", async () => {
    world = await pair();
    const { laptop, toServer, server } = world;
    const threadId = await begun(laptop);
    const { hash } = (await threadOf(laptop, threadId))!;
    // The laptop's own service, in the place of the two halves the other tests drive.
    const leaveDeps = (laptop.client as unknown as { deps: { leave: LeaveDeps } }).deps.leave;
    const service = new DelegationService({
      db: laptop.db, store: laptop.store, bus: laptop.bus, dispatch: (principal, command) => laptop.engine.dispatch(principal, command), projectGit: laptop.git,
      workspaceRoot: laptop.ws, spoolDir: join(laptop.ws, "..", "spool"), enabled: true, self: () => "laptop",
      desktop: { abilities: async () => [], link: new ShellLink(undefined), owner: () => "account", userId: laptop.userId },
      room: async () => null, route: async () => ({ provider: "claude", model: "claude-opus-5-6" }), audit: () => {}, leave: leaveDeps,
      notify: async () => {}, deliver: () => {}, onPhase: () => {}, onError: (error) => void laptop.errors.push(error),
    });
    // The window of this computer lists it with its folder and repository, and the cloud's own work not at all.
    await laptop.db.insert(projectDevices).values({ projectId: laptop.projectId, nodeId: LOCAL_NODE_ID, localPath: laptop.project, state: "in_sync" });
    expect(await service.projectsHere()).toMatchObject([{ id: laptop.projectId, path: laptop.project, repo: "example.com/acme/app", cloudProjectId: null, sessions: [{ id: threadId, hash }] }]);
    const app = Fastify();
    let who = laptop.principal;
    let write = true;
    let full: string | null = null;
    registerMoveRoutes(app, {
      db: laptop.db, service, leave: leaveDeps, enabled: true, principal: async () => who, online: () => false, room: async () => full, audit: async () => {},
      session: async (_principal, wanted) => (wanted === hash ? { id: threadId, write } : null),
    });
    const at = `/api/sessions/${hash}/leave`;
    const post = async (body: unknown) => { const r = await app.inject({ method: "POST", url: at, payload: body as object }); return [r.statusCode, r.json()] as const; };

    expect((await app.inject(`/api/sessions/nothere/leave`)).statusCode).toBe(404);
    expect((await app.inject(at)).json()).toEqual({ machines: [], refusal: null, busy: false, move: null, ignored: null });
    expect((await app.inject(`${at}?files=1`)).json()).toMatchObject({ machines: [{ id: "cloud", online: false, blocked: null }], refusal: null, ignored: { files: [".env"] } });
    // Not a reader, not someone else in the workspace, and not an API key.
    write = false;
    expect((await post({ to: "cloud" }))[0]).toBe(403);
    write = true;
    who = { ...laptop.principal, userId: "22222222-2222-4222-8222-222222222222" };
    expect((await post({ to: "cloud" }))[0]).toBe(403);
    who = { ...laptop.principal, apiKey: { id: "k" } } as never;
    expect((await post({ to: "cloud" }))[0]).toBe(403);
    who = laptop.principal;
    expect((await post({ to: "elsewhere" }))[0]).toBe(404);
    expect((await post({ to: "cloud", nodeId: "x" }))[0]).toBe(400);
    full = "There is not enough free disk space here to pack it.";
    expect(await post({ to: "cloud" })).toEqual([409, { error: full }]);
    full = null;
    // What looks like a secret and is not ignored is named first.
    await writeFile(join(laptop.project, "id_rsa"), "key");
    expect(await post({ to: "cloud" })).toMatchObject([409, { code: "confirm", error: expect.stringContaining("id_rsa") }]);
    expect((await post({ to: "cloud", confirmed: true }))[0]).toBe(202);
    expect((await app.inject(at)).json().move).toMatchObject({ state: "requested", can: ["stop"], online: false });
    expect((await post({ to: "cloud", confirmed: true }))[0]).toBe(409);
    expect((await app.inject({ method: "DELETE", url: at })).statusCode).toBe(200);
    expect((await app.inject({ method: "DELETE", url: at })).statusCode).toBe(409);
    expect(await writable(laptop, threadId)).toBe(true);
    expect((await app.inject({ method: "POST", url: `${at}/copy`, payload: {} })).statusCode).toBe(409);
    await rm(join(laptop.project, "id_rsa"));

    // Lost: the cloud took over, and then forgot. A copy is a new session, and the old one stays shut.
    toServer.after = async (method) => {
      if (method !== "delegate.commit") return true;
      for (const row of await server.records.host.all()) await server.records.host.remove(row.id);
      return false;
    };
    await ended(laptop, await leave(laptop, cloud, threadId, [".env"]));
    laptop.host = service.host;
    const made = await app.inject({ method: "POST", url: `${at}/copy`, payload: {} });
    expect([made.statusCode, made.json().error]).toEqual([201, undefined]);
    const copyHash = made.json().hash as string;
    const [copy] = await laptop.db.select().from(threads).where(eq(threads.hash, copyHash)).limit(1);
    expect(copy).toMatchObject({ sealedBy: null, status: "idle" });
    const tree = treeFor(laptop.ws, laptop.projectId, copy!);
    expect(tree.startsWith(laptop.ws)).toBe(true);
    expect(await readFile(join(tree, ".env"), "utf8")).toBe("SECRET=1\n");
    expect(await readFile(join(tree, "README.md"), "utf8")).toBe("edited, not committed\n");
    expect(words(await laptop.history(copy!.id))).toEqual(["> one", "heard one", "> two", "heard two"]);
    expect((await laptop.history(copy!.id)).at(-1)).toMatchObject({ type: "thread.arrived", copy: true });
    await talk(laptop, copy!.id, "three");
    expect(await writable(laptop, threadId)).toBe(false);
    // Asked twice, it is the same one.
    expect((await app.inject({ method: "POST", url: `${at}/copy`, payload: {} })).json()).toEqual({ hash: copyHash });
    expect((await app.inject(at)).json().move).toMatchObject({ lost: true, copiedTo: copyHash });
    service.client.stop();
    service.host.stop();
    await app.close();
    expect(laptop.errors).toEqual([]);
  });
});

describe("the files that come along", () => {
  it("only ever land inside the session's folder", async () => {
    for (const good of [".env", "a/b.txt", ".envrc", ".gitignore", "a b/ü"]) expect(safePath(good)).toBe(true);
    for (const bad of ["", "/etc/x", "../x", "a/../b", "a//b", "./a", ".git/hooks/pre-commit", "a/.GIT/config", "git~1/x", ".git./x", "c:x", "a\\b", "a\0b", "x.", 3, null]) expect(safePath(bad)).toBe(false);
    const root = await mkdtemp(join(tmpdir(), "ucch-files-"));
    try {
      for (const name of ["from", "to", "outside"]) await mkdir(join(root, name));
      run(join(root, "to"), "init", "-q");
      await mkdir(join(root, "from", "conf"));
      await writeFile(join(root, "from", "conf", "x"), "1");
      const packed = join(root, "files");
      await packFiles(join(root, "from"), ["conf/"], packed);
      // A link among the commits that came along must not lead the files out.
      await symlink(join(root, "outside"), join(root, "to", "conf"));
      await expect(unpackFiles(join(root, "to"), packed)).rejects.toThrow(/not a folder/);
      expect(existsSync(join(root, "outside", "x"))).toBe(false);
      await writeFile(packed, `${JSON.stringify([{ path: "../out", size: 1, mode: 0o600 }])}\nx`);
      await expect(unpackFiles(join(root, "to"), packed)).rejects.toThrow(/outside the session's folder/);
      expect(existsSync(join(root, "out"))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
