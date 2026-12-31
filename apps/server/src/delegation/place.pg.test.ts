import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { projects, threads } from "@ucch/db";
import { TEST_DATABASE_AVAILABLE } from "../runs/test-db.js";
import { dropTemplate, pair, run, until, type Side } from "./test-support.js";

let world: Awaited<ReturnType<typeof pair>> | null = null;
afterEach(async () => {
  await world?.close();
  world = null;
});
afterAll(dropTemplate);

const machine = { nodeId: "device-1", name: "laptop" };
async function open(over: { ownBranch?: boolean; adopt?: string; text?: string } = {}, given?: string) {
  const { server, laptop } = world!;
  const projectId = given ?? (await server.addNative(laptop, "device-1"));
  const { text = "Change it", ...rest } = over;
  const made = await server.client.startPlace({ projectId, userId: server.userId, machine, title: "Local work", access: "normal", ownBranch: false, ...rest, ...(over.adopt ? {} : { text }) });
  if ("error" in made) throw new Error(made.error);
  return { ...made, projectId };
}
const said = async (side: Side, threadId: string) => (await side.history(threadId)).flatMap((e) => (e.type === "agent.message" ? [JSON.stringify(e.content)] : []));
const replies = (threadId: string, count: number) => until(`${count} replies`, async () => (await said(world!.server, threadId)).length >= count);
const send = (threadId: string, text: string) => world!.server.engine.dispatch(world!.server.principal, { type: "thread.send", threadId, text });
const row = (id: string) => world!.server.records.origin.get(id);

describe.runIf(TEST_DATABASE_AVAILABLE)("a session in a folder on a person's computer", { timeout: 60_000 }, () => {
  it("works in the folder itself, follows the person's messages, and leaves the files alone when it is settled", async () => {
    world = await pair();
    const { laptop, server } = world;
    const trees: string[] = [];
    laptop.script = async ({ tree, text }) => {
      trees.push(tree);
      await writeFile(join(tree, `${trees.length}.txt`), text);
      return `did ${text}`;
    };
    const { id, threadId } = await open();
    await replies(threadId, 1);
    expect((await send(threadId, "And more")).ok).toBe(true);
    await replies(threadId, 2);
    expect(trees).toEqual([laptop.project, laptop.project]);
    expect(run(laptop.project, "status", "--porcelain")).toBe("?? 1.txt\n?? 2.txt");
    // Neither side made a folder or a branch for it.
    expect((await server.db.select().from(threads).where(eq(threads.id, threadId)))[0]).toMatchObject({ branch: null });
    expect(run(laptop.project, "branch", "--list", "ucch/*")).toBe("");
    expect((await row(id))?.state).toBe("running");

    await server.client.settled(threadId);
    await until("it is let go", async () => (await row(id))?.ackedAt);
    expect((await row(id))?.state).toBe("done");
    expect(existsSync(join(laptop.project, "2.txt"))).toBe(true);

    // Written in again: the same session there goes on, and nothing is shown twice.
    expect((await send(threadId, "Once more")).ok).toBe(true);
    await replies(threadId, 3);
    expect((await server.history(threadId)).filter((e) => e.type === "user.message")).toHaveLength(3);
    const [first, second] = [await row(id), await server.records.origin.ofThread(threadId)];
    expect(second!.id).not.toBe(id);
    expect(second!.remoteThreadId).toBe(first!.remoteThreadId);
    expect(server.errors).toEqual([]);
    expect(laptop.errors).toEqual([]);
  });

  it("gets a branch and a folder of its own when the person's sessions do", async () => {
    world = await pair();
    const { laptop } = world;
    let tree = "";
    laptop.script = async (turn) => ((tree = turn.tree), "ok");
    const { threadId } = await open({ ownBranch: true });
    await replies(threadId, 1);
    expect(tree).not.toBe(laptop.project);
    expect(run(tree, "branch", "--show-current")).toMatch(/^ucch\//);
  });

  it("keeps what was sent while the computer is away, in order, and sends it once", async () => {
    world = await pair();
    const { laptop, server, toLaptop } = world;
    const heard: string[] = [];
    laptop.script = async ({ text }) => (heard.push(text), "ok");
    server.link = null;
    const { threadId } = await open({ text: "First" });
    // Asked for a plan, it must not start editing: only the text would arrive there.
    expect(await server.engine.dispatch(server.principal, { type: "thread.send", threadId, text: "Plan it", plan: "draft" })).toMatchObject({ ok: false, message: expect.stringContaining("plan mode") });
    expect((await send(threadId, "Second")).ok).toBe(true);
    await server.restart();
    expect(heard).toEqual([]);
    let lost = 0;
    toLaptop.after = (method) => !(method === "delegate.start" && lost++ === 0);
    server.link = toLaptop;
    await server.client.linkChanged("device-1");
    await replies(threadId, 2);
    expect(heard).toEqual(["First", "Second"]);
  });

  it("shows a chat that was there already from its first message, and goes on with it", async () => {
    world = await pair();
    const { laptop, server } = world;
    laptop.script = async ({ text }) => `re: ${text}`;
    const old = await laptop.thread();
    await laptop.engine.dispatch(laptop.principal, { type: "thread.send", threadId: old, text: "Before" });
    await until("the old turn", async () => (await said(laptop, old)).length === 1);
    const { threadId } = await open({ adopt: old });
    await replies(threadId, 1);
    await send(threadId, "After");
    await replies(threadId, 2);
    expect((await server.history(threadId)).flatMap((e) => (e.type === "user.message" ? [e.text] : []))).toEqual(["Before", "After"]);
    expect(await said(laptop, old)).toHaveLength(2);
  });

  it("stops when its permission is taken away, and never guesses another folder", async () => {
    world = await pair();
    const { laptop, server } = world;
    laptop.script = async ({ signal }) => void (await new Promise((resolve) => signal.addEventListener("abort", resolve)));
    const { id } = await open();
    await until("it works", async () => (await row(id))?.state === "running" && (await row(id))?.remoteThreadId);
    await laptop.host.revoke(null);
    await until("it ends", async () => (await row(id))?.state === "failed");

    // The same repository, but nobody linked it.
    const [other] = await server.db.insert(projects).values({ hash: "pnother000000", workspaceId: server.workspaceId, userId: server.userId, name: "app", location: "native", homeNodeId: "device-1", repoUrl: "https://example.com/acme/app.git" }).returning();
    const { id: refused } = await open({}, other!.id);
    await until("it is refused", async () => (await row(refused))?.state === "refused");
    expect((await row(refused))?.reason).toBe("no_project");
  });

  it("starts nothing for such a project on the server itself", async () => {
    world = await pair();
    const { server, laptop } = world;
    const projectId = await server.addNative(laptop, "device-1");
    expect(await server.engine.dispatch(server.principal, { type: "thread.create", projectId })).toMatchObject({ ok: false, code: "conflict" });
    expect(await server.engine.dispatch(server.principal, { type: "thread.create", projectId, place: true })).toMatchObject({ ok: false, code: "forbidden" });
    expect((await server.host.call({ nodeId: "device-1", name: "laptop", ownerUserId: server.userId }, "delegate.offer", { id: randomUUID(), kind: "place", title: "x", from: "x", project: { name: "x", cloudProjectId: projectId }, access: "normal" })).state).toBe("refused");
  });
});
