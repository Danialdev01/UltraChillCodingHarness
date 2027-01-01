import { mkdtempSync, rmSync, statSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeLeases } from "./bridge-leases.js";
import { TurnScheduler } from "./turn-scheduler.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function serve(ompTotal: number, waitMs = 1000) {
  const dir = mkdtempSync(join(tmpdir(), "bridge-leases-"));
  const path = join(dir, "s.sock");
  const scheduler = new TurnScheduler({ cliPerUser: 2, cliTotal: 5, nativeTotal: 5, ompTotal });
  const leases = new BridgeLeases(scheduler, { waitMs });
  await leases.listen(path);
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => leases.close());
  return { path, scheduler, leases };
}

/** What the bridge does: one connection, one request, then whatever the server answers. */
function ask(path: string, line: string) {
  const socket: Socket = createConnection(path);
  cleanups.push(() => void socket.destroy());
  const answer = new Promise<Record<string, unknown> | null>((resolve) => {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const end = buffer.indexOf("\n");
      if (end >= 0) resolve(JSON.parse(buffer.slice(0, end)) as Record<string, unknown>);
    });
    socket.on("close", () => resolve(null));
    socket.on("error", () => resolve(null));
  });
  socket.write(`${line}\n`);
  return { socket, answer };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("BridgeLeases", () => {
  it("grants a registered turn's bridge an OMP slot, held while the connection is open", async () => {
    const { path, scheduler, leases } = await serve(2);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const { token } = leases.register({ ownerId: "u1", threadId: "t1" });
    const call = ask(path, JSON.stringify({ type: "lease", token }));
    expect(await call.answer).toEqual({ type: "granted" });
    expect(scheduler.stats().running.omp).toBe(1);
    call.socket.end();
    await settle();
    expect(scheduler.stats().running.omp).toBe(0);
  });

  it("refuses a waiting agent's token until its turn starts, and after it is revoked", async () => {
    const { path, leases } = await serve(2);
    const reserved = leases.reserve({ ownerId: "u1", threadId: "t1" });
    const call = () => ask(path, JSON.stringify({ type: "lease", token: reserved.token })).answer;
    expect(await call()).toMatchObject({ type: "refused" });
    reserved.activate("turn-1");
    expect(await call()).toEqual({ type: "granted" });
    reserved.revoke();
    reserved.activate("turn-2");
    expect(await call()).toMatchObject({ type: "refused" });
  });

  it("with OMP_TURN_TOTAL=1, a second concurrent call waits, then is told busy", async () => {
    const { path, scheduler, leases } = await serve(1, 150);
    const { token } = leases.register({ ownerId: "u1", threadId: "t1" });
    const first = ask(path, JSON.stringify({ type: "lease", token }));
    expect(await first.answer).toEqual({ type: "granted" });

    const started = Date.now();
    const second = ask(path, JSON.stringify({ type: "lease", token }));
    await settle();
    expect(scheduler.stats().waiting.omp).toBe(1);
    expect(await second.answer).toEqual({ type: "busy" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
    expect(scheduler.stats()).toMatchObject({ running: { omp: 1 }, waiting: { omp: 0 } });
  });

  it("hands the slot on when the holder's connection closes, crash or not", async () => {
    const { path, leases } = await serve(1, 2000);
    const { token } = leases.register({ ownerId: "u1", threadId: "t1" });
    const first = ask(path, JSON.stringify({ type: "lease", token }));
    await first.answer;
    const second = ask(path, JSON.stringify({ type: "lease", token }));
    await settle();
    first.socket.destroy();
    expect(await second.answer).toEqual({ type: "granted" });
  });

  it("gives up a waiting call's place when its bridge goes away", async () => {
    const { path, scheduler, leases } = await serve(1, 5000);
    const { token } = leases.register({ ownerId: "u1", threadId: "t1" });
    await ask(path, JSON.stringify({ type: "lease", token })).answer;
    const waiting = ask(path, JSON.stringify({ type: "lease", token }));
    await settle();
    expect(scheduler.stats().waiting.omp).toBe(1);
    waiting.socket.destroy();
    await settle();
    expect(scheduler.stats().waiting.omp).toBe(0);
  });

  it("holds the turn while its tool call waits for room on the server, and frees it once the call has a slot", async () => {
    const { path, scheduler, leases } = await serve(5, 5000);
    const heard: (string | null)[] = [];
    leases.setHeldListener((holder, wait) => heard.push(wait ? `${holder.threadId}:${wait.reason}:${wait.ahead}` : `${holder.threadId}:free`));
    // The governor holds every new start back: CPU is at its limit.
    let room = false;
    scheduler.setAdmissionGate(() => room, () => "cpu");
    const { token } = leases.register({ ownerId: "u1", threadId: "t1" });
    const call = ask(path, JSON.stringify({ type: "lease", token }));
    await settle();
    expect(leases.isHeld("t1")).toBe(true);
    expect(heard).toEqual(["t1:cpu:0"]);
    // A second call of the same turn waiting changes nothing the sidebar shows.
    const second = ask(path, JSON.stringify({ type: "lease", token }));
    await settle();
    expect(heard).toEqual(["t1:cpu:0"]);
    room = true;
    scheduler.recheck();
    expect(await call.answer).toEqual({ type: "granted" });
    expect(await second.answer).toEqual({ type: "granted" });
    await settle();
    expect(leases.isHeld("t1")).toBe(false);
    expect(heard).toEqual(["t1:cpu:0", "t1:free"]);
  });

  it("never holds a turn whose tool call starts at once, and frees one whose call gives up", async () => {
    const { path, leases } = await serve(1, 100);
    const heard: (string | null)[] = [];
    leases.setHeldListener((holder, wait) => heard.push(wait ? `${holder.threadId}:${wait.reason}` : `${holder.threadId}:free`));
    const { token } = leases.register({ ownerId: "u1", threadId: "t1" });
    expect(await ask(path, JSON.stringify({ type: "lease", token })).answer).toEqual({ type: "granted" });
    await settle();
    expect(heard).toEqual([]);
    expect(await ask(path, JSON.stringify({ type: "lease", token })).answer).toEqual({ type: "busy" });
    await settle();
    expect(heard).toEqual(["t1:server", "t1:free"]);
    expect(leases.isHeld("t1")).toBe(false);
  });

  it("refuses an unknown or revoked token, and anything that is not a lease request", async () => {
    const { path, scheduler, leases } = await serve(2);
    const unknown = ask(path, JSON.stringify({ type: "lease", token: "nope" }));
    expect(await unknown.answer).toMatchObject({ type: "refused" });
    const lease = leases.register({ ownerId: "u1", threadId: "t1" });
    lease.revoke();
    expect(await ask(path, JSON.stringify({ type: "lease", token: lease.token })).answer).toMatchObject({ type: "refused" });
    expect(await ask(path, "not json").answer).toEqual({ type: "refused", reason: "not a lease request" });
    expect(await ask(path, JSON.stringify({ type: "other" })).answer).toEqual({ type: "refused", reason: "not a lease request" });
    expect(scheduler.stats().running.omp).toBe(0);
  });

  it("takes a large output to store from a live turn, and only from one", async () => {
    const { path, leases } = await serve(1);
    const calls: { name: string; size: number; threadId: string }[] = [];
    leases.setCollaborator(async (holder, name, args) => {
      calls.push({ name, size: String(args.text).length, threadId: holder.threadId });
      return { text: "kept" };
    });
    const { token } = leases.register({ ownerId: "u1", threadId: "t1" });
    const text = "line\n".repeat(400_000);
    const line = (name: string, as = token) => JSON.stringify({ type: "collaboration", token: as, name, args: { text } });
    expect(await ask(path, line("output_store")).answer).toEqual({ type: "result", text: "kept" });
    expect(calls).toEqual([{ name: "output_store", size: text.length, threadId: "t1" }]);
    // Any other request, or a token no turn holds, keeps the small limit.
    await ask(path, line("note_write")).answer;
    await ask(path, line("output_store", "nobody")).answer;
    expect(calls).toHaveLength(1);
  });

  it("replaces a socket file left by an earlier run", async () => {
    const { path, leases } = await serve(1);
    await leases.close();
    const again = new BridgeLeases(new TurnScheduler({ cliPerUser: 1, cliTotal: 1, nativeTotal: 1, ompTotal: 1 }));
    await again.listen(path);
    cleanups.push(() => again.close());
    const { token } = again.register({ ownerId: "u", threadId: "t" });
    expect(await ask(path, JSON.stringify({ type: "lease", token })).answer).toEqual({ type: "granted" });
  });
});

describe("BridgeLeases spawn frames (ucch_agent)", () => {
  it("runs the subagent for the token's turn and answers with its result", async () => {
    const { path, leases } = await serve(1);
    const seen: unknown[] = [];
    leases.setSpawner(async (holder, frame) => {
      seen.push({ holder, frame });
      return { text: "done" };
    });
    const { token } = leases.register({ ownerId: "u1", threadId: "t1" });
    const call = ask(path, JSON.stringify({ type: "spawn", token, description: "Research", task: "Look", model: "gpt6 sol" }));
    expect(await call.answer).toEqual({ type: "result", text: "done" });
    expect(seen).toEqual([{ holder: { ownerId: "u1", threadId: "t1" }, frame: { description: "Research", task: "Look", model: "gpt6 sol" } }]);
  });

  it("refuses a spawn with no live token, and stops the subagent when the bridge hangs up", async () => {
    const { path, leases } = await serve(1);
    let stopped = false;
    leases.setSpawner(
      (_holder, _frame, signal) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            stopped = true;
            resolve({ error: "stopped" });
          });
        }),
    );
    expect(await ask(path, JSON.stringify({ type: "spawn", token: "nope", task: "x" })).answer).toMatchObject({ type: "refused" });
    const { token } = leases.register({ ownerId: "u1", threadId: "t1" });
    const call = ask(path, JSON.stringify({ type: "spawn", token, task: "x" }));
    await settle();
    call.socket.destroy();
    await settle();
    expect(stopped).toBe(true);
  });
});

it("binds collaboration requests to a live turn and rejects revoked tokens", async () => {
  const { path, leases } = await serve(1);
  const seen: unknown[] = [];
  leases.setCollaborator(async (holder, name, args) => { seen.push({ holder, name, args }); return { text: "sent" }; });
  const turn = leases.register({ ownerId: "u1", threadId: "t1" });
  const frame = JSON.stringify({ type: "collaboration", token: turn.token, name: "ucch_message", args: { sessionId: "t2", text: "hello", fromThreadId: "forged" } });
  expect(await ask(path, frame).answer).toEqual({ type: "result", text: "sent" });
  expect(seen).toEqual([{ holder: { ownerId: "u1", threadId: "t1" }, name: "ucch_message", args: { sessionId: "t2", text: "hello", fromThreadId: "forged" } }]);
  turn.revoke();
  expect(await ask(path, frame).answer).toMatchObject({ type: "refused" });
  expect(seen).toHaveLength(1);
});

it("runs a browser call for a live turn and answers with its images", async () => {
  const { path, leases } = await serve(1);
  const seen: unknown[] = [];
  leases.setBrowser(async (holder, op, args) => {
    seen.push({ holder, op, args });
    return { text: "shot", images: [{ mediaType: "image/png", data: "AAAA", path: "a.png" }] };
  });
  const turn = leases.register({ ownerId: "u1", threadId: "t1" });
  const frame = JSON.stringify({ type: "browser", token: turn.token, op: "browser_screenshot", args: { session: null } });
  expect(await ask(path, frame).answer).toEqual({ type: "result", text: "shot", images: [{ mediaType: "image/png", data: "AAAA", path: "a.png" }] });
  expect(seen).toEqual([{ holder: { ownerId: "u1", threadId: "t1" }, op: "browser_screenshot", args: { session: null } }]);
  turn.revoke();
  expect(await ask(path, frame).answer).toMatchObject({ type: "refused" });
});
