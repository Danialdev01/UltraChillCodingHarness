import { describe, expect, it } from "vitest";
import type { DomainEvent } from "@ucch/protocol";
import { EventBus, type Publication } from "./bus.js";
import { activityOf, ProjectActivityPublisher } from "./project-activity.js";

const PROJECT = "33333333-3333-3333-3333-333333333333";
const THREAD = "44444444-4444-4444-4444-444444444444";
const TURN = "66666666-6666-6666-6666-666666666666";
const WORKSPACE = "55555555-5555-5555-5555-555555555555";

const usage = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
const completed = (stopReason: string | null): DomainEvent => ({
  type: "agent.turn_completed",
  threadId: THREAD,
  turnId: TURN,
  stopReason,
  usage,
  costUsd: 0,
});
const started: DomainEvent = { type: "turn.started", threadId: THREAD, turnId: TURN };

describe("activityOf", () => {
  it("reads each turn edge", () => {
    expect(activityOf({ type: "user.message", threadId: THREAD, text: "hi" })?.state).toBe("queued");
    expect(activityOf(started)?.state).toBe("running");
    expect(activityOf(completed("end_turn"))?.state).toBe("done");
    expect(activityOf(completed(null))?.state).toBe("done");
    expect(activityOf(completed("max_tokens"))?.state).toBe("failed");
    expect(activityOf(completed("error_max_turns"))?.state).toBe("failed");
    expect(activityOf(completed("cancelled"))?.state).toBe("idle");
    expect(activityOf({ type: "agent.turn_failed", threadId: THREAD, turnId: TURN, error: "x" })?.state).toBe("failed");
    expect(activityOf({ type: "turn.dequeued", threadId: THREAD, reason: "restart" })).toEqual({
      threadId: THREAD,
      state: "idle",
    });
  });

  it("says paused for a turn frozen, stopped or cut off for the server's resources, and running once it thaws", () => {
    expect(activityOf({ type: "turn.paused", threadId: THREAD, turnId: TURN, reason: "cpu" })?.state).toBe("paused");
    expect(activityOf({ type: "turn.resumed", threadId: THREAD, turnId: TURN })?.state).toBe("running");
    expect(activityOf(completed("paused"))?.state).toBe("paused");
    expect(activityOf(completed("interrupted"))?.state).toBe("paused");
    const resume = {
      type: "thread.resume_scheduled" as const,
      threadId: THREAD,
      resumeId: "77777777-7777-4777-8777-777777777777",
      at: "2026-11-28T12:00:00.000Z",
      provider: "claude" as const,
      turn: { message: "go on" },
      scheduledBy: WORKSPACE,
    };
    expect(activityOf({ ...resume, reason: "memory" })?.state).toBe("paused");
    expect(activityOf({ ...resume, reason: "restart" })?.state).toBe("paused");
    // A usage limit's wait is the limit card's, not a pause.
    expect(activityOf(resume)).toBeNull();
    expect(activityOf({ ...resume, reason: "limit" })).toBeNull();
  });

  it("says queued while a started turn is held back by the server's limits, and running once it has room", () => {
    expect(activityOf({ type: "agent.queued", threadId: THREAD, ahead: 0, reason: "cpu", held: true })).toEqual({ threadId: THREAD, state: "queued" });
    expect(activityOf({ type: "agent.admitted", threadId: THREAD })).toEqual({ threadId: THREAD, state: "running" });
    // A turn not yet started is queued already, from its message.
    expect(activityOf({ type: "agent.queued", threadId: THREAD, ahead: 2, reason: "cpu" })).toBeNull();
  });

  it("is null for everything else", () => {
    expect(activityOf({ type: "agent.text_delta", threadId: THREAD, turnId: TURN, text: "x" })).toBeNull();
    expect(activityOf({ type: "file.changed", projectId: PROJECT, path: "a", change: "modified" })).toBeNull();
  });
});

function setup(workspaceOf: (projectId: string) => Promise<string | null>) {
  const bus = new EventBus();
  const heard: { topic: string; event: DomainEvent }[] = [];
  bus.subscribe({ name: "workspace", workspaceId: WORKSPACE }, ({ event }) => heard.push({ topic: "workspace", event }));
  bus.subscribe({ name: "project", projectId: PROJECT }, ({ event }) => heard.push({ topic: "project", event }));
  const errors: unknown[] = [];
  const stop = new ProjectActivityPublisher(bus, workspaceOf, (error) => errors.push(error)).start();
  const publish = (event: DomainEvent) => {
    const publication: Publication = { seq: null, projectId: PROJECT, threadId: THREAD, event };
    bus.publish(publication);
  };
  return { bus, heard, errors, stop, publish };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("ProjectActivityPublisher", () => {
  it("tells the project's workspace, in order, looking the workspace up once", async () => {
    let lookups = 0;
    const { heard, publish } = setup(async () => {
      lookups++;
      await new Promise((r) => setTimeout(r, 5));
      return WORKSPACE;
    });
    publish(started);
    publish(completed("end_turn"));
    await new Promise((r) => setTimeout(r, 20));
    publish(started);
    await flush();

    const activity = heard.filter((h) => h.event.type === "project.activity");
    expect(activity.map((h) => h.topic)).toEqual(["workspace", "workspace", "workspace"]);
    expect(activity.map((h) => (h.event as { state: string }).state)).toEqual(["running", "done", "running"]);
    expect(activity[0]!.event).toEqual({ type: "project.activity", projectId: PROJECT, threadId: THREAD, state: "running" });
    expect(lookups).toBe(1);
  });

  it("says a new stack is a change to the workspace's project list", async () => {
    const { heard, publish } = setup(async () => WORKSPACE);
    publish({ type: "project.stack_detected", projectId: PROJECT, stack: "node" });
    await flush();
    expect(heard.filter((h) => h.topic === "workspace").map((h) => h.event)).toEqual([
      { type: "resource.changed", projectId: PROJECT, resource: "projects" },
    ]);
  });

  it("says a message that can title its session changes the workspace's session list", async () => {
    const { heard, publish } = setup(async () => WORKSPACE);
    publish({ type: "user.message", threadId: THREAD, text: "identify project purpose" });
    // Nothing a title could be made of: the activity edge alone.
    publish({ type: "user.message", threadId: THREAD, text: "```\nonly code\n```" });
    await flush();
    expect(heard.filter((h) => h.topic === "workspace").map((h) => h.event)).toEqual([
      { type: "project.activity", projectId: PROJECT, threadId: THREAD, state: "queued" },
      { type: "resource.changed", projectId: PROJECT, resource: "sessions" },
      { type: "project.activity", projectId: PROJECT, threadId: THREAD, state: "queued" },
    ]);
  });

  it("stays quiet for other events, and asks again after a miss", async () => {
    const answers: Array<string | null | Error> = [new Error("db down"), null, WORKSPACE];
    let lookups = 0;
    const { heard, errors, publish } = setup(async () => {
      lookups++;
      const answer = answers.shift()!;
      if (answer instanceof Error) throw answer;
      return answer;
    });
    publish({ type: "agent.text_delta", threadId: THREAD, turnId: TURN, text: "x" });
    await flush();
    expect(lookups).toBe(0);

    for (let i = 0; i < 3; i++) {
      publish(started);
      await flush();
    }
    expect(lookups).toBe(3);
    expect(errors).toHaveLength(1);
    expect(heard.filter((h) => h.topic === "workspace")).toHaveLength(1);
  });

  it("says a subagent with its own session starting or finishing changes the session list", async () => {
    const { heard, publish } = setup(async () => WORKSPACE);
    const start = (subagentId: string, childThreadId?: string): DomainEvent => ({
      type: "agent.subagent_started",
      threadId: THREAD,
      turnId: TURN,
      subagentId,
      parentToolUseId: null,
      agent: "task",
      description: null,
      model: null,
      ...(childThreadId ? { childThreadId } : {}),
    });
    const finish = (subagentId: string): DomainEvent => ({
      type: "agent.subagent_finished",
      threadId: THREAD,
      turnId: TURN,
      subagentId,
      status: "completed",
      result: null,
    });
    // A CLI's built-in one is over with its turn: no row changes for it.
    publish(start("built-in"));
    publish(finish("built-in"));
    await flush();
    expect(heard.filter((h) => h.topic === "workspace")).toEqual([]);

    publish(start("child", "88888888-8888-4888-8888-888888888888"));
    publish(finish("child"));
    await flush();
    const changed = { type: "resource.changed", projectId: PROJECT, resource: "sessions" };
    expect(heard.filter((h) => h.topic === "workspace").map((h) => h.event)).toEqual([changed, changed]);
  });

  describe("a session that needs its person", () => {
    const said = (text: string): DomainEvent => ({ type: "agent.message", threadId: THREAD, turnId: TURN, content: [{ type: "text", text }] });
    const ask = (requestId: string): DomainEvent => ({ type: "agent.permission_requested", threadId: THREAD, turnId: TURN, requestId, toolUseId: null, toolName: "Bash", input: {}, description: null });
    const answer = (requestId: string): DomainEvent => ({ type: "agent.permission_resolved", threadId: THREAD, turnId: TURN, requestId, behavior: "allow" });
    const states = async (events: DomainEvent[]) => {
      const { heard, publish } = setup(async () => WORKSPACE);
      for (const event of events) publish(event);
      await flush();
      return heard.flatMap(({ event }) => (event.type === "project.activity" ? [event.ended ? `${event.state} (ended)` : event.state] : []));
    };

    it("waits until the last of its prompts is answered", async () => {
      expect(await states([started, ask("a"), ask("b"), answer("a"), answer("b"), completed("end_turn")])).toEqual([
        "running", "waiting", "waiting", "waiting", "running", "done",
      ]);
    });

    it("waits after a turn that ended on a plan, until the person writes", async () => {
      expect(await states([started, said("<proposed_plan>Do it</proposed_plan>"), completed("end_turn"), { type: "user.message", threadId: THREAD, text: "```x```" }])).toEqual([
        "running", "waiting (ended)", "queued",
      ]);
    });

    it("waits on a choice card after a failed turn, and has the lists read again once it is dismissed", async () => {
      const { heard, publish } = setup(async () => WORKSPACE);
      const news = async (event: DomainEvent) => {
        heard.length = 0;
        publish(event);
        await flush();
        return heard.flatMap(({ topic, event: said }) => (topic === "workspace" ? [said] : []));
      };
      await news(started);
      await news({ type: "agent.turn_failed", threadId: THREAD, turnId: TURN, error: "limit" });
      const changed = { type: "resource.changed", projectId: PROJECT, resource: "sessions" };
      expect(await news({ type: "agent.choice_requested", threadId: THREAD, requestId: "c", kind: "harness_limit", title: "Limit", options: [] })).toEqual([
        { type: "project.activity", projectId: PROJECT, threadId: THREAD, state: "waiting", ended: true },
        changed,
      ]);
      // How the turn ended is the row's to say.
      expect(await news({ type: "agent.choice_resolved", threadId: THREAD, requestId: "c", optionId: null })).toEqual([changed]);
    });
  });

  it("stops listening when told", async () => {
    const { heard, publish, stop } = setup(async () => WORKSPACE);
    stop();
    publish(started);
    await flush();
    expect(heard.filter((h) => h.topic === "workspace")).toEqual([]);
  });
});
