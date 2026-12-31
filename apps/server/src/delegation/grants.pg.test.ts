import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { delegationGrants, threads } from "@ucch/db";
import { DelegationAccess, DELEGATION_GRANT_IDLE_MS, lowestAccess, modeOfAccess } from "@ucch/protocol";
import { DeviceGrants, PublishedGrants } from "./grants.js";
import { dropTemplate, pair, run, until, type Side } from "./test-support.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let world: Awaited<ReturnType<typeof pair>> | null = null;
let now = 0;
let changes = 0;

/** The cloud asks; the laptop answers by its grants. */
async function open() {
  let grants!: DeviceGrants;
  now = Date.now();
  changes = 0;
  world = await pair({ laptop: { host: { permit: (input) => grants.permit(input), account: async (_peer, owner) => (owner === OWNER ? { userId: world!.laptop.userId } : { error: "this computer is signed in to another account" }), revokeGrant: async (id) => void (await grants.revoke([id])), now: () => now } } });
  const { laptop } = world;
  grants = new DeviceGrants({ db: laptop.db, records: laptop.records.host, ownerUserId: laptop.userId, stop: (ids) => laptop.host.revoke(null, (row) => ids.has(row.data.grantId ?? "")), onChange: () => void changes++, now: () => now });
  (world.server.client as unknown as { deps: { ownerUserId: () => string } }).deps.ownerUserId = () => OWNER;
  return { ...world, grants };
}
const OWNER = "22222222-2222-4222-8222-222222222222";
const ALL = { projectId: null, access: "strict", askEachTime: false, remoteApproval: true, maxConcurrent: 1 } as const;

async function begin(server: Side, access: DelegationAccess = "allow_all") {
  const made = await server.client.startSession({ projectId: server.projectId, userId: server.userId, machine: { nodeId: "device-1", name: "laptop" }, title: "Try it", text: "do it", access, repo: server.git.repo(server.projectId), sha: run(server.project, "rev-parse", "main") });
  if ("error" in made) throw new Error(made.error);
  return made;
}
const ended = (side: Side, id: string) => until("its end", async () => { const row = await side.records.origin.get(id); return row?.finishedAt ? row : null; });
const at = (side: Side, id: string, state: string) => until(state, async () => (await side.records.origin.get(id))?.state === state);

afterEach(async () => { await world?.close(); world = null; });
afterAll(dropTemplate);

describe("work on a person's own computer", () => {
  it("starts nothing without a grant, and says what to turn on", async () => {
    const { server, laptop } = await open();
    const { id } = await begin(server);
    const row = await ended(server, id);
    expect(row).toMatchObject({ state: "refused", reason: "no_grant" });
    expect(row.error).toContain("This computer, Work from the cloud");
    expect(await laptop.db.select().from(threads)).toHaveLength(0);
    // `delegate.start` by itself is no way round it.
    await expect(laptop.host.call({ nodeId: null, name: "cloud", ownerUserId: null }, "delegate.start", { id: "33333333-3333-4333-8333-333333333333", sha: "a".repeat(40), task: "x" })).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses another project, another account, and one task too many", async () => {
    const { server, laptop, grants } = await open();
    const other = await laptop.addProject(join(world!.root, "seed"), "other");
    await laptop.db.update((await import("@ucch/db")).projects).set({ name: "unrelated" });
    run(join(world!.root, "laptop", "other"), "remote", "set-url", "origin", "git@example.com:acme/other.git");
    await grants.allow({ ...ALL, projectId: other });
    expect(await ended(server, (await begin(server)).id)).toMatchObject({ state: "refused", reason: "scope" });

    await grants.allow(ALL);
    laptop.script = async () => "ready";
    const first = await begin(server);
    await at(server, first.id, "running");
    expect(await ended(server, (await begin(server)).id)).toMatchObject({ state: "refused", reason: "busy" });

    (server.client as unknown as { deps: { ownerUserId: () => string } }).deps.ownerUserId = () => "44444444-4444-4444-8444-444444444444";
    const foreign = await ended(server, (await begin(server)).id);
    expect(foreign).toMatchObject({ state: "refused", reason: "denied" });
  });

  it("holds the work to the lower of the grant and the asker's own mode", async () => {
    const { server, laptop, grants } = await open();
    for (const granted of DelegationAccess.options) {
      for (const asked of DelegationAccess.options) {
        await grants.allow({ ...ALL, access: granted, maxConcurrent: 8 });
        const id = crypto.randomUUID();
        const offer = await laptop.host.call({ nodeId: null, name: "cloud", ownerUserId: null }, "delegate.offer", {
          id, kind: "session", title: "t", from: "cloud", ownerUserId: OWNER, project: (await server.finder.describe(server.projectId))!, access: asked,
          sha: run(server.project, "rev-parse", "main"), deadlineAt: new Date(now + 60_000).toISOString(), bytes: 0,
        });
        expect(offer.access, `${granted} / ${asked}`).toBe(lowestAccess(granted, asked));
      }
    }
    await grants.allow({ ...ALL, access: "normal" });
    laptop.script = async () => "ok";
    const { id } = await begin(server);
    await at(server, id, "running");
    const row = (await laptop.records.host.get(id))!;
    expect(laptop.host.modeOf(row.threadId!)).toBe(modeOfAccess("normal"));
  });

  it("runs on the harness and model picked for it", async () => {
    const { server, laptop, grants } = await open();
    await grants.allow(ALL);
    laptop.script = async () => "ok";
    const routed: unknown[] = [];
    const deps = (laptop.host as unknown as { deps: { route(userId: string, input: unknown): Promise<unknown> } }).deps;
    const route = deps.route;
    deps.route = (userId, input) => (routed.push(input), route(userId, input));
    const made = await server.client.startSession({ projectId: server.projectId, userId: server.userId, machine: { nodeId: "device-1", name: "laptop" }, title: "Try it", text: "do it", provider: "codex", model: "some-model", access: "normal", repo: server.git.repo(server.projectId), sha: run(server.project, "rev-parse", "main") });
    if ("error" in made) throw new Error(made.error);
    await at(server, made.id, "running");
    await until("its routing", async () => routed.length || null);
    expect(routed[0]).toMatchObject({ provider: "codex", model: "some-model" });
  });

  it("asks the person there first, and takes no answer from the other side", async () => {
    const { server, laptop, grants } = await open();
    await grants.allow({ ...ALL, askEachTime: true, maxConcurrent: 3 });
    laptop.script = async () => "ok";
    const yes = await begin(server);
    await at(server, yes.id, "waiting_consent");
    expect(laptop.asked).toEqual([yes.id]);
    expect(await laptop.db.select().from(threads)).toHaveLength(0);
    expect(await laptop.host.decide(yes.id, true)).toBe(true);
    await at(server, yes.id, "running");
    expect(await laptop.host.decide(yes.id, false)).toBe(false);

    const no = await begin(server);
    await at(server, no.id, "waiting_consent");
    await laptop.host.decide(no.id, false);
    expect(await ended(server, no.id)).toMatchObject({ state: "refused", reason: "denied" });

    const silent = await begin(server);
    await at(server, silent.id, "waiting_consent");
    now += 11 * 60_000;
    await laptop.host.sweep();
    expect(await ended(server, silent.id)).toMatchObject({ state: "expired", reason: "consent_timeout" });
  });

  it("answers permission questions from the cloud, and takes no permission from before that", async () => {
    const { server, laptop, grants } = await open();
    await grants.allow({ ...ALL, remoteApproval: false });
    const old = await ended(server, (await begin(server)).id);
    expect(old).toMatchObject({ state: "refused", reason: "no_grant" });
    expect(old.error).toContain("allowed again");
    expect(await grants.published()).toEqual([]);
    // Its owner still sees it, to take it away or allow it again.
    expect(await grants.list()).toHaveLength(1);

    // One for the project alone stays the project's: a wider one made since does not stand in for it.
    await grants.allow({ ...ALL, projectId: laptop.projectId, askEachTime: true, remoteApproval: false });
    await grants.allow({ ...ALL, access: "allow_all" });
    expect(await ended(server, (await begin(server)).id)).toMatchObject({ state: "refused", reason: "no_grant" });
    await grants.revokeAll();

    await grants.allow(ALL);
    let answer = "";
    laptop.script = async (turn) => { answer = await turn.permission("ask-1"); return "ok"; };
    const { threadId } = await begin(server);
    await until("the question", async () => (await server.history(threadId)).some((event) => event.type === "agent.permission_requested"));
    expect(await server.engine.dispatch(server.principal, { type: "thread.permission_reply", threadId, requestId: "ask-1", behavior: "allow" })).toMatchObject({ ok: true });
    await until("the answer", () => answer === "allow");
  });

  it("goes on over several messages, and brings its changes back when it is finished", async () => {
    const { server, laptop, grants } = await open();
    await grants.allow(ALL);
    laptop.script = async (turn) => { await writeFile(join(turn.tree, `${turn.text.replace(/\W/g, "")}.txt`), "x"); return `did ${turn.text}`; };
    const { id, threadId } = await begin(server);
    await until("the first answer", async () => (await server.history(threadId)).some((event) => event.type === "agent.turn_completed"));
    expect((await server.records.origin.get(id))?.state).toBe("running");
    expect(await server.engine.dispatch(server.principal, { type: "thread.send", threadId, text: "again" })).toMatchObject({ ok: true });
    await until("the second", async () => (await server.history(threadId)).filter((event) => event.type === "agent.turn_completed").length === 2);
    // The owner's own folder is never touched.
    expect(run(laptop.project, "status", "--porcelain")).toBe("");
    await server.client.cancel(id);
    const row = await ended(server, id);
    expect(row.state).toBe("done");
    expect(run(server.project, "diff", "--name-only", "main", row.data.branch!).split("\n").sort()).toEqual(["again.txt", "doit.txt"]);
    expect(server.notified).toEqual([]);
    expect(await server.engine.dispatch({ ...server.principal, apiKey: true } as never, { type: "thread.send", threadId, text: "x" })).toMatchObject({ ok: false });
  });

  it("ends the work of a grant that is taken away, there or on the web", async () => {
    const { server, laptop, grants } = await open();
    laptop.script = (turn) => new Promise((resolve) => turn.signal.addEventListener("abort", () => resolve()));
    for (const how of ["there", "web"] as const) {
      const grant = (await grants.allow(ALL))!;
      const { id } = await begin(server);
      await at(server, id, "running");
      if (how === "there") await grants.revoke([grant.id]);
      else await laptop.host.call({ nodeId: null, name: "cloud", ownerUserId: null }, "delegate.revoke", { grantId: grant.id });
      expect(await ended(server, id)).toMatchObject({ state: "failed", reason: "revoked" });
      expect(await grants.list()).toEqual([]);
    }
  });

  it("ends a grant nobody used for 30 days, and each use starts the 30 days again", async () => {
    const { grants, laptop } = await open();
    await grants.allow(ALL);
    const ask = () => grants.permit({ projectId: laptop.projectId, asked: "normal", id: "x" });
    now += DELEGATION_GRANT_IDLE_MS - 1_000;
    expect(await ask()).toMatchObject({ ok: true, access: "strict" });
    now += DELEGATION_GRANT_IDLE_MS - 1_000;
    expect(await ask()).toMatchObject({ ok: true });
    now += DELEGATION_GRANT_IDLE_MS + 1_000;
    expect(await ask()).toMatchObject({ ok: false, reason: "no_grant" });
  });

  it("shows main a copy, which can take a grant away and never add one", async () => {
    const { grants, server, laptop } = await open();
    const kept = (await grants.allow(ALL))!;
    const other = (await grants.allow({ ...ALL, projectId: laptop.projectId, access: "allow_all" }))!;
    expect(changes).toBe(2);
    const published = new PublishedGrants(server.db);
    expect(await published.take("device-1", server.userId, { grants: await grants.published(), abilities: [] })).toEqual([]);
    expect((await published.list("device-1")).map((grant) => [grant.projectName, grant.access])).toEqual([[null, "strict"], ["app", "allow_all"]]);
    // Taken away while the computer is off: it hears of it when it is back.
    expect(await published.revoke("device-1", other.id)).toBe(true);
    expect(await published.revoke("device-2", kept.id)).toBe(false);
    expect(await published.take("device-1", server.userId, { grants: await grants.published(), abilities: [] })).toEqual([other.id]);
    expect((await published.list("device-1")).map((grant) => grant.id)).toEqual([kept.id]);
    // Another computer cannot write over this one's row.
    await published.take("device-2", server.userId, { grants: [{ ...(await grants.published()).find((grant) => grant.id === kept.id)!, access: "allow_all" }], abilities: [] });
    const [row] = await server.db.select().from(delegationGrants).where(eq(delegationGrants.id, kept.id));
    expect(row).toMatchObject({ nodeId: "device-1", access: "strict" });
    await expect(laptop.host.call({ nodeId: null, name: "cloud", ownerUserId: null }, "delegate.grants", { grants: [], abilities: [] })).rejects.toMatchObject({ code: "EUNSUPPORTED" });
  });
});
