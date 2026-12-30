import { describe, expect, it, vi } from "vitest";
import type { Database } from "@ucch/db";
import type { Command, DomainEvent } from "@ucch/protocol";
import { AgentMessaging } from "./agent-messaging.js";
import type { EventStore } from "./eventstore.js";
import type { EngineResult } from "./engine.js";

const USER = "11111111-1111-4111-8111-111111111111";
const PROJECT = "22222222-2222-4222-8222-222222222222";
const THREAD = "33333333-3333-4333-8333-333333333333";
const OTHER = "44444444-4444-4444-8444-444444444444";
const ID = "55555555-5555-4555-8555-555555555555";
const SENDER = "66666666-6666-4666-8666-666666666666";
const source = (status = "idle", paused = false) => ({ thread: { id: THREAD, projectId: PROJECT, createdByUserId: USER, credentialUserId: USER, status, agentMessagesPaused: paused }, creator: USER, workspaceId: PROJECT });
const access = (status = "idle", paused = false): unknown[][] => [[source(status, paused)], [{ role: "member", canCreateProject: null, canCreateSession: null }], [{ userId: USER }]];

function setup(rows: unknown[][], history: DomainEvent[] = []) {
  const selects = vi.fn(() => {
    const result = rows.shift() ?? [];
    const chain: Record<string, unknown> = {};
    for (const key of ["from", "innerJoin", "where", "orderBy", "leftJoin"]) chain[key] = () => chain;
    chain.limit = () => Promise.resolve(result);
    chain.then = (resolve: (value: unknown[]) => unknown, reject: (reason: unknown) => unknown) => Promise.resolve(result).then(resolve, reject);
    return chain;
  });
  const events: DomainEvent[] = [];
  const store = { threadHistory: async () => history.map((event) => ({ event })), append: async (_target: unknown, batch: DomainEvent[]) => { events.push(...batch); return []; } } as unknown as EventStore;
  const dispatch = vi.fn(async (_principal: unknown, command: Command): Promise<EngineResult> => ({ ok: true, events: command.type === "thread.agent_message" ? [{ event: { type: "agent.session_message", threadId: command.threadId, fromThreadId: command.fromThreadId, messageId: ID, text: command.text, depth: command.depth } }] as never : [] }));
  const errors: unknown[] = [];
  const service = new AgentMessaging({ select: selects, selectDistinct: selects } as unknown as Database, store, dispatch, (e) => errors.push(e));
  return { service, dispatch, events, errors, selects };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe("AgentMessaging", () => {
  it("refuses a target outside the caller's workspace without dispatching", async () => {
    const { service, dispatch } = setup([...access(), []]);
    expect(await service.call(THREAD, "ucch_message", { sessionId: OTHER, text: "x" })).toEqual({ error: "session not found in this workspace" });
    expect(dispatch).not.toHaveBeenCalled();
  });
  it("binds the sender to its session and records a sender mirror", async () => {
    const { service, dispatch, events } = setup([...access(), [{ thread: { id: OTHER, hash: "abcdef123456" }, projectName: "p", projectHash: "h" }]]);
    expect(await service.call(THREAD, "ucch_message", { sessionId: OTHER, text: "Review", fromThreadId: OTHER })).toMatchObject({ text: expect.stringContaining(ID) });
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ userId: USER, internal: true }), { type: "thread.agent_message", fromThreadId: THREAD, threadId: OTHER, text: "Review", depth: 0 });
    expect(events[0]).toMatchObject({ type: "agent.session_message_sent", toThreadId: OTHER });
  });
  it("reads a session's latest prompt and reply, settled or not", async () => {
    const { service } = setup([...access(), [{ thread: { id: OTHER, hash: "abcdef123456", title: "MRT trip", status: "idle", settleState: "settled", archivedAt: null }, projectName: "MRT", projectHash: "h" }]],
      [
        { type: "user.message", threadId: OTHER, text: "plan my trip" },
        { type: "agent.message", threadId: OTHER, turnId: ID, content: [{ type: "thinking", thinking: "x" }, { type: "text", text: "Take the MRT." }] },
      ]);
    const result = await service.call(THREAD, "ucch_session_read", { sessionId: OTHER });
    expect("text" in result && JSON.parse(result.text)).toMatchObject({
      session: { id: OTHER, title: "MRT trip", state: "settled" },
      turns: [{ prompt: "plan my trip", reply: "Take the MRT." }],
    });
  });
  it("requires a reply to be from the addressed session", async () => {
    const { service, dispatch } = setup([...access(), [{ thread: { id: OTHER } }], []]);
    expect(await service.call(THREAD, "ucch_message", { sessionId: OTHER, text: "x", replyTo: ID })).toMatchObject({ error: expect.stringContaining("incoming message") });
    expect(dispatch).not.toHaveBeenCalled();
  });
  it("carries the hop budget even when the model omits replyTo", async () => {
    const { service, dispatch } = setup([...access(), [{ thread: { id: OTHER } }], [{ depth: 7 }]], [{ type: "user.message", threadId: THREAD, text: "agent messages", agentMessageIds: [ID] }]);
    await service.call(THREAD, "ucch_message", { sessionId: OTHER, text: "Another question" });
    expect(dispatch.mock.calls[0]![1]).toMatchObject({ depth: 8 });
  });
  it.each(["running", "queued", "cancelling"])("leaves messages queued while a recipient is %s", async (status) => {
    const { service, dispatch } = setup(access(status));
    service.requestDelivery(THREAD);
    await tick();
    expect(dispatch).not.toHaveBeenCalled();
  });
  it("batches messages into one idle turn with durable IDs and the recipient model", async () => {
    const messages = [{ id: ID, fromThreadId: OTHER, text: "Result", depth: 0 }, { id: OTHER, fromThreadId: OTHER, text: "More", depth: 1 }];
    const { service, dispatch, events, errors } = setup([[source()], messages.map((message) => ({ message: { ...message, credentialUserId: USER } })), [{ model: "gpt-6-sol" }]]);
    service.requestDelivery(THREAD);
    await tick();
    expect(errors).toEqual([]);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0]![1]).toMatchObject({ type: "thread.send", threadId: THREAD, model: "gpt-6-sol", agentMessageIds: [ID, OTHER] });
    expect(events).toContainEqual({ type: "agent.message_delivered", threadId: OTHER, messageIds: [ID, OTHER] });
  });
  it("uses the sender's subscription when another member owns the recipient session", async () => {
    const { service, dispatch } = setup([[source()], [
      { message: { id: ID, fromThreadId: OTHER, text: "First", credentialUserId: SENDER } },
      { message: { id: OTHER, fromThreadId: OTHER, text: "Second", credentialUserId: USER } },
    ]]);
    service.requestDelivery(THREAD);
    await tick();
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ userId: SENDER }),
      expect.objectContaining({ type: "thread.send", threadId: THREAD, agentMessageIds: [ID] }),
    );
  });
  it("counts a message read from the inbox as delivered, and an older one only once", async () => {
    const message = { id: ID, threadId: THREAD, fromThreadId: OTHER, text: "Done", depth: 0, deliveredAt: null };
    const { service, dispatch, events } = setup([...access(), [message, { ...message, id: SENDER, deliveredAt: new Date() }]]);
    const result = await service.call(THREAD, "ucch_inbox", {});
    expect("text" in result && JSON.parse(result.text).messages).toHaveLength(2);
    expect(events).toEqual([
      { type: "agent.message_delivered", threadId: THREAD, messageIds: [ID] },
      { type: "agent.message_delivered", threadId: OTHER, messageIds: [ID] },
    ]);
    expect(dispatch).not.toHaveBeenCalled();
  });
  it("does not wake a stopped session or consume a slot while managed", async () => {
    const { service, dispatch, selects } = setup(access("idle", true));
    service.manage(THREAD);
    service.requestDelivery(THREAD);
    await tick();
    expect(selects).not.toHaveBeenCalled();
    service.release(THREAD);
    await tick();
    expect(dispatch).not.toHaveBeenCalled();
  });
  it("does not acknowledge messages when the engine rejects their turn", async () => {
    const { service, dispatch, events } = setup([[source()], [{ message: { id: ID, fromThreadId: OTHER, text: "x", depth: 0, credentialUserId: USER } }], []]);
    dispatch.mockResolvedValue({ ok: false, code: "conflict", message: "busy" });
    service.requestDelivery(THREAD);
    await tick();
    expect(events).toEqual([]);
  });
});


it("recovers interrupted child ownership without restarting its task", async () => {
  const { service, dispatch, events } = setup([[], [{ id: "run", parentThreadId: THREAD, childThreadId: OTHER, background: false }], [{ id: THREAD, projectId: PROJECT }], []]);
  await service.recover();
  expect(dispatch).not.toHaveBeenCalled();
  expect(events).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: "turn.dequeued", threadId: OTHER, reason: "error" }),
    expect.objectContaining({ type: "agent.subagent_finished", subagentId: "run", status: "failed", result: expect.stringContaining("not automatically restarted") }),
  ]));
});

it("leaves a child that works on another machine to its delegation", async () => {
  const { service, dispatch, events } = setup([[{ id: "run" }], [{ id: "run", parentThreadId: THREAD, childThreadId: OTHER, background: true }], [{ id: THREAD, projectId: PROJECT }], []]);
  const resume = vi.fn(async () => true);
  await service.recover({ resume });
  expect(resume).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
  expect(events).toEqual([]);
});

describe("restart recovery of subagent runs (plan15 L3a)", () => {
  const started: DomainEvent = { type: "agent.subagent_started", threadId: THREAD, turnId: ID, subagentId: "run", parentToolUseId: null, agent: "Claude Code", description: "Write the parser", model: null, childThreadId: OTHER, background: true };
  const NOW = Date.parse("2026-12-20T06:00:00.000Z");

  it("continues a background run on its own session and tells the parent it resumed, not failed", async () => {
    const { service, events, dispatch } = setup([[], [{ id: "run", parentThreadId: THREAD, childThreadId: OTHER, background: true, attempts: 0, resumedAt: null }], [{ id: THREAD, projectId: PROJECT }], []], [started]);
    const resume = vi.fn(async () => true);
    await service.recover({ resume, now: () => NOW });
    expect(resume).toHaveBeenCalledWith(expect.objectContaining({ id: "run", parentThreadId: THREAD, childThreadId: OTHER, projectId: PROJECT, turnId: ID, description: "Write the parser", attempts: 1 }));
    expect(events).toEqual([{ type: "agent.subagent_resumed", threadId: THREAD, subagentId: "run", childThreadId: OTHER, attempts: 1, at: new Date(NOW).toISOString() }]);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("counts on from the run's last continue inside the window", async () => {
    const { service } = setup([[], [{ id: "run", parentThreadId: THREAD, childThreadId: OTHER, background: true, attempts: 2, resumedAt: new Date(NOW - 60_000) }], [{ id: THREAD, projectId: PROJECT }], []], [started]);
    const resume = vi.fn(async () => true);
    await service.recover({ resume, now: () => NOW });
    expect(resume).toHaveBeenCalledWith(expect.objectContaining({ attempts: 3, firstAttemptAt: new Date(NOW - 60_000).toISOString() }));
  });

  it("fails a background run only after the restart-continue cap", async () => {
    const { service, events } = setup([[], [{ id: "run", parentThreadId: THREAD, childThreadId: OTHER, background: true, attempts: 3, resumedAt: new Date(NOW - 60_000) }], [{ id: THREAD, projectId: PROJECT }], []], [started]);
    const resume = vi.fn(async () => true);
    await service.recover({ resume, now: () => NOW });
    expect(resume).not.toHaveBeenCalled();
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "turn.dequeued", threadId: OTHER }),
      expect.objectContaining({ type: "agent.subagent_finished", subagentId: "run", turnId: ID, status: "failed", result: expect.stringContaining("4 times within 30 minutes") }),
    ]));
    expect(events.some((event) => event.type === "agent.subagent_resumed")).toBe(false);
  });

  it("fails a run it could not continue, and leaves a foreground run to its parent's turn", async () => {
    // The foreground one first: the background one's notice to its parent reads rows of its own.
    const runs = [
      { id: "fg", parentThreadId: THREAD, childThreadId: SENDER, background: false, attempts: 0, resumedAt: null },
      { id: "bg", parentThreadId: THREAD, childThreadId: OTHER, background: true, attempts: 0, resumedAt: null },
    ];
    const { service, events } = setup([[], runs, [{ id: THREAD, projectId: PROJECT }], [{ id: THREAD, projectId: PROJECT }], []], [started]);
    const resume = vi.fn(async () => false);
    await service.recover({ resume, now: () => NOW });
    expect(resume).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledWith(expect.objectContaining({ id: "bg" }));
    const finished = events.filter((event) => event.type === "agent.subagent_finished");
    expect(finished).toEqual([
      expect.objectContaining({ subagentId: "fg", status: "failed", result: expect.stringContaining("parent's turn continues") }),
      expect.objectContaining({ subagentId: "bg", status: "failed" }),
    ]);
  });
});

describe("delivery at an open usage limit (plan15 L3b)", () => {
  const TURN = "77777777-7777-4777-8777-777777777777";
  it("keeps messages queued while the recipient's limit is still open, and delivers once a turn has started since", async () => {
    const limited: DomainEvent[] = [
      { type: "turn.started", threadId: THREAD, turnId: TURN },
      { type: "agent.turn_failed", threadId: THREAD, turnId: TURN, error: "You've hit your usage limit", limit: true },
    ];
    const messages = [{ message: { id: ID, fromThreadId: OTHER, text: "Result", depth: 0, credentialUserId: USER } }];
    const { service, dispatch } = setup([[source()], [source()], messages, []], limited);
    service.requestDelivery(THREAD);
    await tick();
    expect(dispatch).not.toHaveBeenCalled();
    // The switch, the resume or the person's next message opened a turn.
    limited.push({ type: "turn.started", threadId: THREAD, turnId: ID });
    service.requestDelivery(THREAD);
    await tick();
    expect(dispatch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: "thread.send", threadId: THREAD, agentMessageIds: [ID] }));
  });

  it("keeps messages queued while a failed turn is about to be tried again", async () => {
    const history: DomainEvent[] = [
      { type: "turn.started", threadId: THREAD, turnId: TURN },
      { type: "agent.turn_failed", threadId: THREAD, turnId: TURN, error: "529", willRetry: true },
    ];
    const messages = [{ message: { id: ID, fromThreadId: OTHER, text: "Result", depth: 0, credentialUserId: USER } }];
    const { service, dispatch } = setup([[source()], [source()], messages, []], history);
    service.requestDelivery(THREAD);
    await tick();
    expect(dispatch).not.toHaveBeenCalled();
    history.push({ type: "turn.started", threadId: THREAD, turnId: ID });
    service.requestDelivery(THREAD);
    await tick();
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("holds a paused thread's inbox until it is resumed", async () => {
    const { service, selects } = setup([[source()], []]);
    service.pause(THREAD);
    service.requestDelivery(THREAD);
    await tick();
    expect(selects).not.toHaveBeenCalled();
    service.resume(THREAD);
    service.requestDelivery(THREAD);
    await tick();
    expect(selects).toHaveBeenCalled();
  });
});
