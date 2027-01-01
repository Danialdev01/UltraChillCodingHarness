import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { Command, Scope, ServerFrame } from "@ucch/protocol";
import { EventBus } from "./bus.js";
import { terminalFrame, WebSocketGateway } from "./ws.js";
import type { AuthService, Principal } from "./auth.js";
import { ComposerStore } from "./composer.js";
import type { EventStore, RawStoredEvent } from "./eventstore.js";
import type { OrchestrationEngine } from "./engine.js";
import { PresenceStore } from "./presence.js";

/**
 * The terminal fast path: keystrokes and resizes as their own frames, read
 * without the schema and answered with nothing, next to the old
 * `dispatch terminal.input` they replace.
 */

const ALICE = "11111111-1111-1111-1111-111111111111";
const TERMINAL = "77777777-7777-7777-7777-777777777777";
const PROJECT = "33333333-3333-3333-3333-333333333333";
const THREAD = "44444444-4444-4444-4444-444444444444";
const WORKSPACE = "55555555-5555-5555-5555-555555555555";

let server: Server;
let gateway: WebSocketGateway;
/** What reached the terminals, one line per call. */
let delivered: string[];
/** Whether the terminals accept what they are sent. */
let accept: boolean;
let dispatched: Command[];
/** How long finding a thread command's queue takes. */
let slowKeyMs: number;
/** What the file watcher was told, one line per call. */
let watches: string[];
let bus: EventBus;
/** The thread's log, as the store reads it for a replay. */
let history: RawStoredEvent[];
/** Runs while the replay's read is in flight: what is published meanwhile. */
let duringRead: () => void | Promise<void>;
/** Turns ahead of THREAD's waiting one, as the scheduler would say. */
let queued: number | null;
let composerActivity: string[];
/** A running terminal's recent output, as the reactor would give it. */
let scrollback: Record<string, string>;
const sockets: WebSocket[] = [];

/** The access check cannot reach the database. */
let workspaceCheckFails = false;

beforeEach(async () => {
  delivered = [];
  accept = true;
  dispatched = [];
  slowKeyMs = 0;
  watches = [];
  history = [];
  duringRead = () => {};
  queued = null;
  composerActivity = [];
  scrollback = {};
  workspaceCheckFails = false;
  bus = new EventBus();
  const auth = {
    // The ticket is the user id, with the scopes after a colon.
    redeemTicket: (ticket?: string): Principal | null => {
      if (!ticket) return null;
      const [userId, scopes] = ticket.split(":");
      return {
        userId: userId!,
        sessionId: userId!,
        scopes: (scopes ? scopes.split(",") : ["read", "write", "exec"]) as Scope[],
      };
    },
  } as unknown as AuthService;
  const engine = {
    // A thread's queue takes a moment to find, as the real one may.
    keyOf: async (command: Command) => {
      if ("threadId" in command) await new Promise((r) => setTimeout(r, slowKeyMs));
      return "k";
    },
    dispatch: async (_principal: Principal, command: Command) => {
      dispatched.push(command);
      return { ok: true, events: [] };
    },
  } as unknown as OrchestrationEngine;
  const after = (sinceSeq: number) => history.filter((row) => row.seq > sinceSeq);
  const store = {
    readThreadRaw: async (_threadId: string, sinceSeq: number, limit: number, before = Infinity) => {
      await duringRead();
      return after(sinceSeq).filter((row) => row.seq < before).slice(-limit);
    },
    threadTailStart: async (_threadId: string, turns: number) => {
      const prompts = history.filter((row) => row.type === "user.message");
      return prompts.length > turns ? prompts.at(-turns)!.seq : null;
    },
    readThread: async (_threadId: string, sinceSeq: number) => {
      await duringRead();
      return after(sinceSeq).map((row) => ({
        id: String(row.seq),
        projectId: row.projectId,
        threadId: THREAD,
        seq: row.seq,
        createdAt: row.createdAt,
        event: JSON.parse(row.payload),
      }));
    },
  } as unknown as EventStore;
  gateway = new WebSocketGateway(auth, engine, store, bus, {
    access: {
      canAccessProject: async () => true,
      canAccessWorkspace: async () => {
        if (workspaceCheckFails) throw new Error("connect ECONNREFUSED 10.0.0.5:5432");
        return true;
      },
      threadProject: async (_userId, threadId) => (threadId === THREAD ? PROJECT : null),
      projectOfThread: async () => null,
    },
    onProjectWatch: (projectId, delta, tree) => watches.push(`${delta > 0 ? "+" : "-"}${projectId}${tree ? `/${tree}` : ""}`),
    buildId: "build-7",
    queuedAhead: (threadId) => (threadId === THREAD && queued !== null ? { ahead: queued } : null),
    composer: new ComposerStore(),
    onComposerActivity: async (threadId) => { composerActivity.push(threadId); },
    presence: new PresenceStore(),
    terminalScrollback: (userId, terminalId) =>
      userId === ALICE && scrollback[terminalId] ? { projectId: PROJECT, data: scrollback[terminalId]! } : null,
    terminals: {
      input: (terminalId, userId, data) => {
        delivered.push(`input ${terminalId} ${userId} ${JSON.stringify(data)}`);
        return accept;
      },
      resize: (terminalId, userId, cols, rows) => {
        delivered.push(`resize ${terminalId} ${userId} ${cols}x${rows}`);
        return accept;
      },
    },
  });
  server = createServer();
  server.on("upgrade", (req, socket, head) => gateway.handleUpgrade(req, socket, head));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});

afterEach(async () => {
  for (const s of sockets.splice(0)) s.terminate();
  gateway.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

interface Peer {
  frames: ServerFrame[];
  /** Each frame's size in bytes, in the order of `frames`. */
  sizes: number[];
  raw(text: string): void;
  send(frame: object): void;
  /** Everything the server sent in answer to what was sent so far, ready frame aside. */
  settle(): Promise<ServerFrame[]>;
  /** Everything the server sent until frame `id` was answered, ready frame aside. */
  acked(id: string): Promise<ServerFrame[]>;
}

async function connect(ticket = ALICE, query = ""): Promise<Peer> {
  const { port } = server.address() as AddressInfo;
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?ticket=${ticket}${query}`);
  sockets.push(socket);
  const frames: ServerFrame[] = [];
  const sizes: number[] = [];
  socket.on("message", (raw) => {
    sizes.push((raw as Buffer).length);
    frames.push(JSON.parse(raw.toString()) as ServerFrame);
  });
  await new Promise<void>((resolve) => socket.once("open", () => resolve()));
  let pings = 0;
  const peer: Peer = {
    frames,
    sizes,
    raw: (text) => socket.send(text),
    send: (frame) => socket.send(JSON.stringify(frame)),
    // Frames are handled in order, and the fast path without awaiting: once
    // a ping sent after them is answered, every answer they got is in.
    acked: async (id) => {
      const deadline = Date.now() + 2000;
      while (!frames.some((f) => (f.kind === "ack" || f.kind === "error") && f.id === id)) {
        if (Date.now() > deadline) throw new Error(`no answer to ${id}`);
        await new Promise((r) => setTimeout(r, 5));
      }
      return frames.filter((f) => f.kind !== "ready" && f.kind !== "pong");
    },
    settle: async () => {
      const id = `settle-${++pings}`;
      socket.send(JSON.stringify({ kind: "ping", id }));
      const deadline = Date.now() + 1000;
      while (!frames.some((f) => f.kind === "pong" && f.id === id)) {
        if (Date.now() > deadline) throw new Error("no pong");
        await new Promise((r) => setTimeout(r, 5));
      }
      return frames.filter((f) => f.kind !== "ready" && f.kind !== "pong");
    },
  };
  return peer;
}

describe("terminal frames", () => {
  it("take keystrokes and sizes to the terminal with nothing sent back", async () => {
    const alice = await connect();
    alice.send({ kind: "terminal_input", terminalId: TERMINAL, data: "ls\r" });
    alice.send({ kind: "terminal_resize", terminalId: TERMINAL, cols: 120, rows: 40 });
    expect(await alice.settle()).toEqual([]);
    expect(delivered).toEqual([`input ${TERMINAL} ${ALICE} "ls\\r"`, `resize ${TERMINAL} ${ALICE} 120x40`]);
    expect(dispatched).toEqual([]);
  });

  it("take a frame written in another order, through the schema", async () => {
    const alice = await connect();
    alice.raw(JSON.stringify({ terminalId: TERMINAL, data: "x", kind: "terminal_input" }));
    expect(await alice.settle()).toEqual([]);
    expect(delivered).toEqual([`input ${TERMINAL} ${ALICE} "x"`]);
  });

  it("refuse a malformed one, once in a while rather than per frame", async () => {
    const alice = await connect();
    alice.send({ kind: "terminal_input", terminalId: TERMINAL, data: 42 });
    alice.send({ kind: "terminal_input", terminalId: TERMINAL, data: "x".repeat(64 * 1024 + 1) });
    alice.send({ kind: "terminal_resize", terminalId: TERMINAL, cols: 0, rows: 40 });
    alice.raw('{"kind":"terminal_input",');
    const answers = await alice.settle();
    expect(answers).toEqual([{ kind: "error", id: null, code: "invalid", message: expect.any(String) }]);
    expect(delivered).toEqual([]);
  });

  it("say once that the terminal is not there", async () => {
    accept = false;
    const alice = await connect();
    for (const ch of "abc") alice.send({ kind: "terminal_input", terminalId: TERMINAL, data: ch });
    expect(await alice.settle()).toEqual([{ kind: "error", id: null, code: "not_found", message: expect.any(String) }]);
    expect(delivered).toHaveLength(3);
  });

  it("need the scope a terminal command needs", async () => {
    const reader = await connect(`${ALICE}:read,write`);
    reader.send({ kind: "terminal_input", terminalId: TERMINAL, data: "x" });
    expect(await reader.settle()).toEqual([{ kind: "error", id: null, code: "forbidden", message: expect.any(String) }]);
    expect(delivered).toEqual([]);
  });

  it("leave `dispatch terminal.input` working for a tab loaded before them", async () => {
    const alice = await connect();
    alice.send({ kind: "dispatch", id: "1", command: { type: "terminal.input", terminalId: TERMINAL, data: "x" } });
    expect(await alice.settle()).toEqual([{ kind: "ack", id: "1", events: [] }]);
    expect(dispatched).toEqual([{ type: "terminal.input", terminalId: TERMINAL, data: "x" }]);
  });
});

describe("a terminal subscription", () => {
  it("starts with a running shell's recent output, marked as a replay", async () => {
    scrollback[TERMINAL] = "$ ls\r\nREADME.md\r\n$ ";
    const alice = await connect();
    alice.send({ kind: "subscribe", id: "s1", topic: { name: "terminal", terminalId: TERMINAL } });
    const frames = await alice.acked("s1");
    const pushes = frames.filter((f) => f.kind === "push");
    expect(pushes).toEqual([
      expect.objectContaining({
        kind: "push",
        subscriptionId: "s1",
        event: { type: "terminal.output", projectId: PROJECT, terminalId: TERMINAL, data: "$ ls\r\nREADME.md\r\n$ ", replay: true },
      }),
    ]);
  });

  it("starts with nothing for a shell that has not printed yet", async () => {
    const alice = await connect();
    alice.send({ kind: "subscribe", id: "s1", topic: { name: "terminal", terminalId: TERMINAL } });
    const frames = await alice.acked("s1");
    expect(frames.filter((f) => f.kind === "push")).toEqual([]);
  });
});

describe("terminalFrame", () => {
  it("reads the two kinds and nothing else", () => {
    expect(terminalFrame('{"kind":"terminal_input","terminalId":"t","data":"\\u0003"}')).toEqual({
      kind: "terminal_input",
      terminalId: "t",
      data: "\u0003",
    });
    expect(terminalFrame('{"kind":"terminal_resize","terminalId":"t","cols":80,"rows":24}')).toEqual({
      kind: "terminal_resize",
      terminalId: "t",
      cols: 80,
      rows: 24,
    });
    expect(terminalFrame('{"kind":"terminal_close","terminalId":"t"}')).toBeNull();
    expect(terminalFrame('{"kind":"terminal_resize","terminalId":"t","cols":80.5,"rows":24}')).toBeNull();
    expect(terminalFrame(`{"kind":"terminal_input","terminalId":"${"t".repeat(65)}","data":""}`)).toBeNull();
    expect(terminalFrame("null")).toBeNull();
  });
});

describe("dispatch", () => {
  it("queues a socket's commands in the order they were sent, however long each takes to place", async () => {
    slowKeyMs = 30;
    const alice = await connect();
    const thread = "44444444-4444-4444-4444-444444444444";
    alice.send({ kind: "dispatch", id: "1", command: { type: "thread.cancel", threadId: thread } });
    alice.send({ kind: "dispatch", id: "2", command: { type: "terminal.close", terminalId: TERMINAL } });
    const deadline = Date.now() + 1000;
    while (alice.frames.filter((f) => f.kind === "ack").length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(dispatched.map((command) => command.type)).toEqual(["thread.cancel", "terminal.close"]);
  });
});

describe("ready", () => {
  it("says which build the server is", async () => {
    const alice = await connect();
    await alice.settle();
    expect(alice.frames.find((frame) => frame.kind === "ready")).toMatchObject({ userId: ALICE, buildId: "build-7" });
  });
});

describe("project subscriptions and the file watcher", () => {
  it("leave the watcher alone when quiet, or not asking for files", async () => {
    const alice = await connect();
    alice.send({ kind: "subscribe", id: "1", topic: { name: "project", projectId: PROJECT, quiet: true } });
    alice.send({ kind: "subscribe", id: "2", topic: { name: "project", projectId: PROJECT } });
    await alice.settle();
    alice.send({ kind: "unsubscribe", id: "1" });
    alice.send({ kind: "unsubscribe", id: "2" });
    await alice.settle();
    expect(watches).toEqual([]);
  });

  it("keep it going for as long as a `files: true` one lasts", async () => {
    const alice = await connect();
    alice.send({ kind: "subscribe", id: "1", topic: { name: "project", projectId: PROJECT, quiet: true, files: true } });
    await alice.settle();
    expect(watches).toEqual([`+${PROJECT}`]);
    alice.send({ kind: "unsubscribe", id: "1" });
    await alice.settle();
    expect(watches).toEqual([`+${PROJECT}`, `-${PROJECT}`]);
  });

  it("watch a session's worktree when the subscription names it", async () => {
    const alice = await connect();
    alice.send({ kind: "subscribe", id: "1", topic: { name: "project", projectId: PROJECT, quiet: true, files: true, tree: "abc123def456" } });
    await alice.settle();
    alice.send({ kind: "unsubscribe", id: "1" });
    await alice.settle();
    expect(watches).toEqual([`+${PROJECT}/abc123def456`, `-${PROJECT}/abc123def456`]);
  });

  it("refuse a tree that is not a session hash", async () => {
    const alice = await connect();
    alice.send({ kind: "subscribe", id: "1", topic: { name: "project", projectId: PROJECT, files: true, tree: "../../etc" } });
    const frames = await alice.settle();
    expect(frames).toContainEqual(expect.objectContaining({ kind: "error", code: "invalid" }));
    expect(watches).toEqual([]);
  });

  it("let it go when the socket closes", async () => {
    const alice = await connect();
    alice.send({ kind: "subscribe", id: "1", topic: { name: "project", projectId: PROJECT, files: true } });
    await alice.settle();
    sockets.at(-1)!.close();
    const deadline = Date.now() + 1000;
    while (watches.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    expect(watches).toEqual([`+${PROJECT}`, `-${PROJECT}`]);
  });
});

describe("project.activity", () => {
  it("reaches the workspace's subscribers and not the project's", async () => {
    const alice = await connect();
    alice.send({ kind: "subscribe", id: "w", topic: { name: "workspace", workspaceId: WORKSPACE } });
    alice.send({ kind: "subscribe", id: "p", topic: { name: "project", projectId: PROJECT, quiet: true } });
    await alice.settle();
    const event = { type: "project.activity", projectId: PROJECT, threadId: THREAD, state: "running" } as const;
    bus.publishToWorkspace(WORKSPACE, event);
    const pushes = (await alice.settle()).filter((f) => f.kind === "push" && f.event.type === "project.activity");
    expect(pushes).toEqual([expect.objectContaining({ kind: "push", subscriptionId: "w", event })]);
  });
});

describe("thread replay", () => {
  const AT = "2026-01-01T00:00:00.000Z";
  /** `count` logged messages of about `size` bytes each, seq 0 up. */
  const log = (count: number, size = 100) =>
    Array.from({ length: count }, (_, seq) => ({
      seq,
      type: "user.message",
      projectId: PROJECT,
      createdAt: AT,
      payload: JSON.stringify({ type: "user.message", threadId: THREAD, text: `${seq} ${"x".repeat(size)}` }),
    }));
  const subscribe = { kind: "subscribe", id: "s", topic: { name: "thread", threadId: THREAD } };
  const TAIL = "&caps=replay1,replaytail1";
  /** Frames up to the replay's last, which may come after the ack. */
  const replayed = async (client: Awaited<ReturnType<typeof connect>>) => {
    for (let i = 0; i < 200 && !client.frames.some((f) => f.kind === "replay" && f.done); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return client.frames;
  };
  const seqsOf = (f: ServerFrame) => (f.kind === "replay" ? f.events.map((e) => e.seq) : []);

  it("answers with the newest three turns, then sends the rest from the newest back", async () => {
    history = log(100, 2000);
    const alice = await connect(ALICE, TAIL);
    alice.send(subscribe);
    const frames = await replayed(alice);
    const ack = frames.findIndex((f) => f.kind === "ack" && f.id === "s");
    const first = frames.filter((f, i) => f.kind === "replay" && i < ack);
    expect(first.flatMap(seqsOf)).toEqual([97, 98, 99]);
    expect(first.map((f) => f.kind === "replay" && [f.done, f.older])).toEqual([[false, undefined]]);
    const older = frames.filter((f, i) => f.kind === "replay" && i > ack);
    expect(older.length).toBeGreaterThan(2);
    expect(older.every((f) => f.kind === "replay" && f.older === true)).toBe(true);
    expect(older.map((f) => f.kind === "replay" && f.done)).toEqual([...older.slice(1).map(() => false), true]);
    // Each in order inside, and each right before the one sent ahead of it.
    expect([...older].reverse().flatMap(seqsOf)).toEqual(Array.from({ length: 97 }, (_, i) => i));
  });

  it("fills short text turns in batches even below the byte threshold", async () => {
    history = log(13);
    const alice = await connect(ALICE, TAIL);
    alice.send(subscribe);
    const frames = await replayed(alice);
    expect(frames.filter((f) => f.kind === "replay").map(seqsOf)).toEqual([
      [10, 11, 12], [2, 3, 4, 5, 6, 7, 8, 9], [0, 1],
    ]);
  });

  it("sends a thread of three turns or fewer whole, before the answer", async () => {
    history = log(3);
    const alice = await connect(ALICE, TAIL);
    alice.send(subscribe);
    const replays = (await alice.acked("s")).filter((f) => f.kind === "replay");
    expect(replays.map((f) => [seqsOf(f), f.done])).toEqual([[[0, 1, 2], true]]);
  });

  it("sends only what is newer to a tail client that resumes", async () => {
    history = log(20);
    const alice = await connect(ALICE, TAIL);
    alice.send({ ...subscribe, sinceSeq: 9 });
    const frames = await alice.acked("s");
    expect(frames.flatMap(seqsOf)).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  });

  it("stops sending older history once the thread is let go of", async () => {
    history = log(900, 2000);
    const alice = await connect(ALICE, TAIL);
    // Let go of while the older events are being read.
    let reads = 0;
    duringRead = async () => {
      if (++reads < 2) return;
      alice.send({ kind: "unsubscribe", id: "s" });
      await new Promise((resolve) => setTimeout(resolve, 30));
    };
    alice.send(subscribe);
    await alice.acked("s");
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(reads).toBe(2);
    expect(alice.frames.flatMap(seqsOf)).toEqual([897, 898, 899]);
  });

  it("sends a thousand events in a few frames, in order, each at most 256 KB", async () => {
    history = log(1000, 1000);
    const alice = await connect(ALICE, "&caps=replay1");
    alice.send(subscribe);
    const frames = await alice.acked("s");
    const replays = frames.filter((f) => f.kind === "replay");
    expect(replays.length).toBeLessThanOrEqual(5);
    expect(replays.map((f) => f.done)).toEqual([...replays.slice(1).map(() => false), true]);
    expect(replays.flatMap((f) => f.events.map((e) => e.seq))).toEqual(history.map((row) => row.seq));
    expect(replays[0]!.events[0]).toEqual({ seq: 0, at: AT, projectId: PROJECT, event: JSON.parse(history[0]!.payload) });
    const sizes = alice.frames.flatMap((f, i) => (f.kind === "replay" ? [alice.sizes[i]!] : []));
    expect(Math.max(...sizes)).toBeLessThanOrEqual(256 * 1024);
    expect(frames.filter((f) => f.kind === "push" && f.event.type === "user.message")).toEqual([]);
  });

  it("waits for a client that stops reading, then sends it the rest once, in order", async () => {
    history = log(1000, 20_000);
    const connection = new Promise<Socket>((resolve) => server.once("connection", resolve));
    const alice = await connect(ALICE, "&caps=replay1");
    const socket = await connection;
    const client = sockets.at(-1)!;
    client.pause();
    alice.send(subscribe);
    // Held once two looks in a row find the same amount waiting.
    let held = -1;
    await vi.waitFor(() => {
      const before = held;
      held = socket.writableLength;
      expect(held).toBeGreaterThan(0);
      expect(held).toBe(before);
    }, { interval: 100, timeout: 5000 });
    // Of 20 MB: what a replay may leave unsent, and the frame that passed it.
    expect(held).toBeLessThan(1.5 * 1024 * 1024);
    client.resume();
    const frames = await alice.acked("s");
    expect(frames.flatMap(seqsOf)).toEqual(history.map((r) => r.seq));
  });

  it("follows it with what was published meanwhile, once each", async () => {
    history = log(3);
    const delta = { type: "agent.text_delta", threadId: THREAD, turnId: THREAD, text: "x" } as const;
    const message = (seq: number) => ({ type: "user.message", threadId: THREAD, text: `${seq}` }) as const;
    duringRead = () => {
      bus.publish({ seq: 2, projectId: PROJECT, threadId: THREAD, event: message(2) });
      bus.publish({ seq: 3, projectId: PROJECT, threadId: THREAD, event: message(3) });
      bus.publish({ seq: null, projectId: PROJECT, threadId: THREAD, event: delta });
    };
    const alice = await connect(ALICE, "&caps=replay1");
    alice.send(subscribe);
    const frames = await alice.acked("s");
    const order = frames.flatMap((f) => {
      if (f.kind === "replay") return [`replay ${f.events.map((e) => e.seq).join(",")}`];
      return f.kind === "push" && f.event.type !== "composer.changed" ? [`push ${f.seq}`] : [];
    });
    expect(order).toEqual(["replay 0,1,2", "push 3", "push null"]);
  });

  it("resumes after `sinceSeq`, and sends nothing when there is nothing newer", async () => {
    history = log(5);
    const alice = await connect(ALICE, "&caps=replay1");
    alice.send({ ...subscribe, sinceSeq: 2 });
    const first = await alice.acked("s");
    expect(first.filter((f) => f.kind === "replay").flatMap((f) => f.events.map((e) => e.seq))).toEqual([3, 4]);
    alice.send({ ...subscribe, id: "t", sinceSeq: 4 });
    const second = (await alice.acked("t")).slice(first.length);
    expect(second.filter((f) => f.kind === "replay")).toEqual([]);
  });

  it("is one push an event for a client that did not ask for batches", async () => {
    history = log(3);
    const alice = await connect();
    alice.send(subscribe);
    const frames = await alice.acked("s");
    expect(frames.some((f) => f.kind === "replay")).toBe(false);
    const pushes = frames.filter((f) => f.kind === "push" && f.event.type === "user.message");
    expect(pushes.map((f) => (f.kind === "push" ? [f.seq, f.at, f.projectId] : []))).toEqual([
      [0, AT, PROJECT],
      [1, AT, PROJECT],
      [2, AT, PROJECT],
    ]);
  });

  it("says, after the history, how many are ahead of a turn still waiting for a slot", async () => {
    history = log(1);
    queued = 3;
    const alice = await connect(ALICE, "&caps=replay1");
    alice.send(subscribe);
    const frames = await alice.acked("s");
    const kinds = frames.map((f) => (f.kind === "push" ? f.event.type : f.kind));
    expect(kinds).toEqual(["replay", "composer.changed", "agent.queued", "ack"]);
    expect(frames[2]).toMatchObject({ seq: null, projectId: PROJECT, event: { type: "agent.queued", threadId: THREAD, ahead: 3 } });
  });
});


describe("composer activity protects unused sessions", () => {
  it("records typing before acknowledging the draft", async () => {
    const alice = await connect();
    alice.send({ kind: "composer", id: "draft", threadId: THREAD, baseRev: 0,
      draft: { text: "Unsent work", attachments: [], reference: null } });
    expect(await alice.acked("draft")).toContainEqual(expect.objectContaining({ kind: "ack", id: "draft" }));
    expect(composerActivity).toEqual([THREAD]);
  });

  it("does not count untouched composer defaults as activity", async () => {
    const alice = await connect();
    alice.send({ kind: "composer", id: "draft", threadId: THREAD, baseRev: 0,
      draft: { text: "", attachments: [], reference: null } });
    await alice.acked("draft");
    expect(composerActivity).toEqual([]);
  });

  it("does not mark a thread the caller cannot open", async () => {
    const alice = await connect();
    alice.send({ kind: "composer", id: "draft", threadId: "77777777-7777-4777-8777-777777777777", baseRev: 0,
      draft: { text: "Work", attachments: [], reference: null } });
    expect(await alice.acked("draft")).toContainEqual(expect.objectContaining({ kind: "error", code: "forbidden" }));
    expect(composerActivity).toEqual([]);
  });
});

describe("a frame the server failed on", () => {
  const WORKSPACE = "55555555-5555-4555-8555-555555555555";

  it("is answered, so the tab can ask again rather than believe it is subscribed", async () => {
    const alice = await connect();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    workspaceCheckFails = true;
    alice.send({ kind: "subscribe", id: "w1", topic: { name: "workspace", workspaceId: WORKSPACE } });
    const answer = (await alice.acked("w1")).at(-1);
    expect(answer).toMatchObject({ kind: "error", id: "w1", code: "internal" });
    // What went wrong inside is the log's, not the browser's.
    expect(JSON.stringify(answer)).not.toContain("10.0.0.5");
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();

    workspaceCheckFails = false;
    alice.send({ kind: "subscribe", id: "w2", topic: { name: "workspace", workspaceId: WORKSPACE } });
    expect((await alice.acked("w2")).at(-1)).toMatchObject({ kind: "ack", id: "w2" });
    bus.publishToWorkspace(WORKSPACE, { type: "resource.changed", projectId: PROJECT, resource: "sessions" });
    expect((await alice.settle()).at(-1)).toMatchObject({ kind: "push", subscriptionId: "w2" });
  });
});
