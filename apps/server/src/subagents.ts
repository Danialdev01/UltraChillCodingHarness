import { randomUUID } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import { projects, threads, turns, type Database } from "@ucch/db";
import {
  isSubscription,
  isTransient,
  otherSubscription,
  resolveHarness,
  routeSubagent,
  sameSubagentWork,
  subagentModel,
  wantsOpenRouter,
  type CatalogueModel,
  type Command,
  type DelegationAccess,
  type DomainEvent,
  type ProviderId,
  type RoutingHarness,
  type TokenUsage,
} from "@ucch/protocol";
import type { Principal } from "./auth.js";
import type { EventBus } from "./bus.js";
import { harnessLabel, limitOptions, waitOption, type ChoiceWaiters, type HarnessAvailability } from "./choices.js";
import type { DelegateRequestInput, DelegationOutcome, Machine, StartedDelegation } from "./delegation/client.js";
import type { EngineResult } from "./engine.js";
import { applyProjection } from "./engine.js";
import type { EventStore } from "./eventstore.js";

/** What a `ucch_agent` call asked for. */
export interface SubagentRequest {
  description: string;
  task: string;
  model?: string | undefined;
  background?: boolean | undefined;
  /** A server the person named, by its name; "auto": the one with the most room. Absent: where the parent is. */
  server?: string | undefined;
}

export interface FoundServer {
  nodeId: string;
  name: string;
  /** Why this one, when the choice was left to the server ("auto"). */
  reason?: string;
  /** Its place there, kept until the subagent's turn has started or cannot. */
  kept?: { threadId: string | null; release(): void };
}

/** Running a subagent on a server it was asked onto, and getting its work back. */
export interface SubagentServers {
  /** The server a name means and whether it can take a session now. Never another one instead. */
  find(parentThreadId: string, name: string): Promise<FoundServer | { error: string }>;
  /** What a folder on that server goes without, told to the subagent; "" for nothing, or for the parent's own folder. */
  leftOut?(parentThreadId: string, nodeId: string): Promise<string>;
  /** Brings a finished subagent's commits to its parent's repository, and says so for its answer; "" when it worked in the parent's own folder. */
  bringBack(childThreadId: string): Promise<string>;
}

/** Subagents on another UCCH: the cloud from a desktop, the person's own computer from the cloud (`delegation/`, plan17 D4). */
export interface SubagentMachines {
  /** The machine a name means; null when it is not one, but this server or a server of its own. */
  find(parentThreadId: string, subject: string, name: string): Promise<(Machine & { server?: string }) | { error: string } | null>;
  /** The parent's folder, and files in it that look like secrets, would be sent, and nobody has agreed to yet. */
  folder(parentThreadId: string, nodeId: string | null): Promise<{ projectId: string; tree: string; secrets: string[] } | null>;
  /** The most the parent itself may do: its work elsewhere may do no more. */
  accessOf(parentThreadId: string, subject: string): Promise<DelegationAccess>;
  start(input: DelegateRequestInput): Promise<StartedDelegation | { error: string }>;
  wait(id: string): Promise<DelegationOutcome>;
  /** Resolves when it is over. */
  over(id: string): Promise<void>;
  cancel(id: string): Promise<void>;
  /** Stops a session's, or the one a session shows. */
  cancelFor(threadId: string): Promise<void>;
  running(parentThreadId: string): string[];
}

/** The parent's turn and the tool call that asked, for the card's place in the chat. */
export interface SubagentCall {
  turnId: string;
  toolUseId: string | null;
}

/** A harness a subagent could start on; `profileId` when not on the account its parent runs on, which is spent. */
export type SubagentHarness = HarnessAvailability & RoutingHarness & { profileId?: string | undefined };

export interface SubagentDeps {
  db: Database;
  store: EventStore;
  bus: Pick<EventBus, "subscribe">;
  dispatch(principal: Principal, command: Command): Promise<EngineResult>;
  /** The harnesses the subject that pays could run a turn on now. */
  harnesses(subject: string, model?: string, parentThreadId?: string): Promise<SubagentHarness[]>;
  /** Another account of `provider` a limited session of the subject's could move to now. */
  freeAccount?(threadId: string, subject: string, provider: ProviderId): Promise<{ id: string; label: string } | null>;
  /** When the limit a session hit resets, when that is known. */
  limitReset?(threadId: string, subject: string, provider: ProviderId): Promise<string | null>;
  manage?(threadId: string): void;
  release?(threadId: string): void;
  notify?(parentThreadId: string, childThreadId: string, text: string): Promise<void>;
  servers?: SubagentServers;
  machines?: SubagentMachines;
  /** The OpenRouter catalogue, for models no CLI of the person's runs. */
  catalogue(): Promise<CatalogueModel[]>;
  /** What runs OpenRouter models on this server. */
  customProvider: "omp" | "native";
  /** The parent's running turn, and which of its tool calls this is. Null: no turn is running. */
  claimCall(parentThreadId: string, request: SubagentRequest): Promise<SubagentCall | null>;
  choices: ChoiceWaiters;
  /** A subagent's session has nobody watching it to answer a permission prompt. */
  allowAllFor(threadId: string): void;
  onError(error: unknown): void;
}

/** The most of a subagent's answer its card keeps; the tool result gets all of it. */
const RESULT_CHARS = 8_000;
/** At most one progress line a second, as the CLI subagents' are. */
const PROGRESS_MS = 1_000;
/** How long a harness that hit its usage limit is passed over for new subagents. */
const LIMIT_MEMORY_MS = 30 * 60_000;

const PREAMBLE = [
  "You are a subagent. Another agent started you for one task. Your final reply is returned to it; you may also use the project messaging tools to coordinate while working.",
  "You cannot see its conversation; everything you need is below. Work in this folder, and finish with a",
  "concise report of what you did and found.",
].join(" ");

type ChildOutcome =
  | { kind: "done"; text: string; usage?: TokenUsage; costUsd?: number }
  | { kind: "limit"; error: string }
  | { kind: "failed"; error: string }
  | { kind: "cancelled" };

/** How a subagent's work came out, after any fallback. */
export type RunOutcome =
  | { kind: "done"; text: string; costUsd: number }
  | { kind: "failed"; error: string }
  | { kind: "cancelled"; error: string };

/** A subagent a tool call started and has not finished: a twin call joins it. */
interface RunningSubagent {
  description: string;
  task: string;
  model?: string | undefined;
  server?: string | undefined;
  /** Its card's handle once launched; null when it never launched. */
  handle: Promise<SubagentHandle | null>;
  done: Promise<{ text: string } | { error: string }>;
}

interface SubagentHandle {
  sessionId: string;
  hash: string;
  subagentId: string;
  provider: ProviderId;
  model: string | null;
  routing: string;
}

interface LaunchRequest {
  description: string;
  /** What it is to do: sizes the model when none is named. */
  task?: string | undefined;
  model?: string | undefined;
  background?: boolean | undefined;
  server?: string | undefined;
  /** A person may be asked how to go on at a usage limit. */
  attended: boolean;
  /** Its session changes nothing, and is asked nothing. */
  readOnly: boolean;
  /** What the parent's turn runs on, when its thread does not say yet. */
  author?: { provider: ProviderId; model: string | null } | undefined;
  deliberationId?: string | undefined;
  /**
   * A run's evaluator (plan15 L5a): read-only on code, but it runs tests,
   * so its shell commands are allowed without asking anyone.
   */
  evaluator?: boolean | undefined;
}

interface Launched {
  childId: string;
  hash: string;
  subagentId: string;
  provider: ProviderId;
  model: string | null;
  routing: string;
  task(text: string): string;
  run(text: string): Promise<RunOutcome>;
  finish(outcome: RunOutcome): Promise<void>;
  abort(): void;
  close(): void;
}

export interface ManagedRequest {
  parentThreadId: string;
  /** Whose subscriptions pay. */
  subject: string;
  /** The turn its card belongs to. */
  turnId: string;
  deliberationId: string;
  description: string;
  /** Absent: the author's own. */
  model?: string | undefined;
  author: { provider: ProviderId; model: string | null };
  signal: AbortSignal;
  /** A run's evaluator: read-only on code, its commands allowed (`LaunchRequest.evaluator`). */
  evaluator?: boolean | undefined;
}

export interface ManagedAgent {
  subagentId: string;
  childThreadId: string;
  childHash: string;
  provider: ProviderId;
  model: string | null;
  routing: string;
  /** The task, then each message after it, in the same session. */
  turn(text: string): Promise<RunOutcome>;
  stop(): void;
  end(): Promise<void>;
}

/**
 * `ucch_agent` (any harness's): a subagent that runs as a session of its
 * own -- hidden from the sessions list, in its parent's folder -- on
 * whichever harness the model it was asked for routes to
 * (`resolveHarness`). Its parent's chat shows it as a subagent card under
 * the tool call, with its harness and a link to its transcript.
 *
 * A usage limit on the subagent's harness moves it by itself: to another of
 * the person's accounts there, else to their other subscription. With
 * neither free the person is asked, on the parent, how it should carry on;
 * the answer switches the subagent's session to
 * another harness (`thread.switch_harness`, with the brief of its work so
 * far), and the parent's tool call waits on through it.
 */
export class SubagentRunner {
  private readonly active = new Map<string, { parentThreadId: string; controller: AbortController; background: boolean }>();
  /** Tool-call subagents still running, by parent: for joining duplicates. */
  readonly #running = new Map<string, RunningSubagent[]>();
  /** `subject:provider` → until when that harness is passed over, after a usage limit. */
  readonly #limited = new Map<string, number>();
  /** Subagents `adopt` follows, by session: ends one that cannot go on (its limit, with nothing to wait for). */
  readonly #adopted = new Map<string, (error: string) => void>();
  /** The server is going down: what it stops is not the subagents' failure. */
  #closing = false;
  constructor(private readonly deps: SubagentDeps) {}

  cancel(threadId: string): void {
    for (const [childId, run] of this.active) if (childId === threadId || run.parentThreadId === threadId) run.controller.abort();
    void this.deps.machines?.cancelFor(threadId).catch(this.deps.onError);
  }

  /** The background subagents of a session still at work: they outlive its turns. */
  running(parentThreadId: string): Set<string> {
    const here = [...this.active].filter(([, run]) => run.parentThreadId === parentThreadId && run.background && !run.controller.signal.aborted).map(([childId]) => childId);
    return new Set([...here, ...(this.deps.machines?.running(parentThreadId) ?? [])]);
  }

  shutdown(): void {
    this.#closing = true;
    for (const run of this.active.values()) run.controller.abort();
  }

  /**
   * A background subagent a restart cut off, continued on its own session
   * (`AgentMessaging.recover`, plan15 L3a): there is no tool call's promise
   * left to wait on, so its session is followed on the bus instead, across
   * the restart continue and any governor pause or limit hand-off, to the
   * turn that ends it. Then its card closes (`agent.subagent_finished`,
   * which also closes its `agent_runs` row) and its parent is told, as for
   * one this process started. Counted in `running`, so a switch's brief
   * names it as still running, and stopped with its parent.
   */
  adopt(run: { id: string; parentThreadId: string; childThreadId: string; projectId: string; turnId: string; description: string; subject: string }): void {
    const { parentThreadId, childThreadId: childId } = run;
    if (this.active.has(childId)) return;
    const controller = new AbortController();
    this.active.set(childId, { parentThreadId, controller, background: true });
    this.deps.allowAllFor(childId);
    this.deps.manage?.(childId);
    const started = Date.now();
    const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
    let costUsd = 0;
    let toolCalls = 0;
    let reply = "";
    let done = false;
    const finish = (status: "completed" | "failed" | "aborted", result: string) => {
      if (done) return;
      done = true;
      unsubscribe();
      this.#adopted.delete(childId);
      this.active.delete(childId);
      controller.abort();
      this.deps.release?.(childId);
      void (this.deps.servers?.bringBack(childId) ?? Promise.resolve(""))
        .then(async (note) => {
          const full = note ? `${result}\n\n${note}` : result;
          const events: DomainEvent[] = [{
            type: "agent.subagent_finished", threadId: parentThreadId, turnId: run.turnId, subagentId: run.id, status,
            result: full.slice(0, RESULT_CHARS), usage, costUsd, toolCalls, durationMs: Date.now() - started,
          }];
          await this.deps.store.append({ projectId: run.projectId, threadId: parentThreadId }, events, (tx) => applyProjection(tx, events, null));
          await this.deps.notify?.(parentThreadId, childId,
            `Agent ${childId} (${run.description}) ${status === "completed" ? "completed" : status === "aborted" ? "was stopped" : "failed"} after a server restart continued it:\n${full}`);
        })
        .catch(this.deps.onError);
    };
    const unsubscribe = this.deps.bus.subscribe({ name: "thread", threadId: childId }, ({ event }) => {
      switch (event.type) {
        case "agent.text_delta":
          reply += event.text;
          break;
        case "agent.tool_use":
          reply = "";
          toolCalls += 1;
          break;
        case "agent.turn_completed":
          addUsage(usage, event.usage);
          costUsd += event.costUsd ?? 0;
          // Paused for resources, or cut off again: a continue follows.
          if (event.stopReason === "paused" || event.stopReason === "interrupted") break;
          if (event.stopReason === "cancelled") finish("aborted", "Stopped.");
          else finish("completed", reply.trim());
          break;
        case "agent.turn_failed":
          // A usage limit hands its session on, or arms its resume
          // (`#handOffOnLimit`); `fail` ends it when nothing can.
          // One tried again carries on under this same run.
          if (event.willRetry) reply = "";
          else if (!event.limit) finish("failed", event.error);
          break;
        case "turn.dequeued":
          if (event.reason === "cancelled") finish("aborted", "Stopped.");
          break;
        case "thread.resume_cancelled":
          finish("failed", event.error ? `its continue could not be sent: ${event.error}` : "its continue was cancelled");
          break;
      }
    });
    controller.signal.addEventListener("abort", () => {
      // The server going down leaves the run open for the next one to continue.
      if (done || this.#closing) return;
      void this.deps.dispatch({ userId: run.subject, sessionId: "subagent", scopes: ["exec"], internal: true }, { type: "thread.cancel", threadId: childId }).catch(this.deps.onError);
      finish("aborted", "Stopped.");
    }, { once: true });
    this.#adopted.set(childId, (error) => finish("failed", error));
  }

  /**
   * Whether this process runs the subagent on that session: a tool call's,
   * which deals with its own usage limits, or one it adopted after a restart.
   */
  runs(childThreadId: string): { adopted: boolean } | null {
    if (!this.active.has(childThreadId)) return null;
    return { adopted: this.#adopted.has(childThreadId) };
  }

  /** Ends an adopted subagent that cannot go on, as failed. False when none is adopted on that session. */
  fail(childThreadId: string, error: string): boolean {
    const end = this.#adopted.get(childThreadId);
    if (!end) return false;
    end(error);
    return true;
  }


  /**
   * Runs one subagent to its end. `subject` is whose subscriptions pay (the
   * parent turn's); `call`, when the harness knows it, the tool call -- a
   * bridge call is matched to its parent's tool call by `claimCall`.
   *
   * A call for work a running subagent of the same parent is already doing
   * (`sameSubagentWork`: the same task, or a "clone"/"retry" of it) starts
   * nothing: it joins that one, waiting for its answer, or (background)
   * gets its handle.
   */
  async spawn(
    parentThreadId: string,
    subject: string,
    request: SubagentRequest,
    signal: AbortSignal,
    call?: SubagentCall,
  ): Promise<{ text: string } | { error: string }> {
    const running = this.#running.get(parentThreadId) ?? [];
    const twin = running.find((other) => sameSubagentWork(other, request));
    if (twin) return this.#join(twin, request, signal);

    let setHandle!: (handle: SubagentHandle | null) => void;
    const entry: RunningSubagent = {
      description: request.description,
      task: request.task,
      model: request.model,
      server: request.server,
      handle: new Promise((resolve) => { setHandle = resolve; }),
      done: Promise.resolve({ error: "" }),
    };
    running.push(entry);
    this.#running.set(parentThreadId, running);
    entry.done = this.#spawnOne(parentThreadId, subject, request, signal, call, setHandle).finally(() => {
      setHandle(null);
      const left = (this.#running.get(parentThreadId) ?? []).filter((other) => other !== entry);
      if (left.length) this.#running.set(parentThreadId, left);
      else this.#running.delete(parentThreadId);
    });
    if (!request.background) return entry.done;
    const handle = await entry.handle;
    return handle ? { text: JSON.stringify({ ...handle, status: "running" }) } : entry.done;
  }

  /** A duplicate call: the running twin's handle, or its answer. */
  async #join(twin: RunningSubagent, request: SubagentRequest, signal: AbortSignal): Promise<{ text: string } | { error: string }> {
    const note = `a subagent is already doing this ("${twin.description}"); joined it rather than starting a duplicate`;
    if (request.background) {
      const handle = await twin.handle;
      if (handle) return { text: JSON.stringify({ ...handle, status: "running", duplicate: true, note }) };
      return twin.done;
    }
    if (signal.aborted) return { error: "the subagent was stopped" };
    let onAbort!: () => void;
    const stopped = new Promise<{ error: string }>((resolve) => {
      onAbort = () => resolve({ error: "the subagent was stopped" });
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      const outcome = await Promise.race([twin.done, stopped]);
      return "text" in outcome ? { text: `(${note})\n\n${outcome.text}` } : outcome;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  async #spawnOne(
    parentThreadId: string,
    subject: string,
    request: SubagentRequest,
    signal: AbortSignal,
    call: SubagentCall | undefined,
    onHandle: (handle: SubagentHandle) => void,
  ): Promise<{ text: string } | { error: string }> {
    const machine = request.server ? await this.deps.machines?.find(parentThreadId, subject, request.server) : null;
    if (machine && "error" in machine) return machine;
    if (machine) return this.#spawnElsewhere(machine, parentThreadId, subject, request, signal, call, onHandle);
    const launched = await this.#launch(
      parentThreadId,
      subject,
      { ...request, attended: true, readOnly: false },
      signal,
      async () => call ?? (await this.deps.claimCall(parentThreadId, request)),
    );
    if ("error" in launched) return launched;
    onHandle({ sessionId: launched.childId, hash: launched.hash, subagentId: launched.subagentId, provider: launched.provider, model: launched.model, routing: launched.routing });
    const running = launched
      .run(launched.task(request.task))
      .then(async (outcome) => {
        await launched.finish(outcome);
        return outcome.kind === "done" ? { text: outcome.text } : { error: outcome.error };
      })
      .catch(async (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        await launched.finish({ kind: "failed", error: message });
        return { error: message };
      })
      .finally(() => launched.close());
    if (request.background) {
      void running.then(async (outcome) => {
        await this.deps.notify?.(parentThreadId, launched.childId, `Agent ${launched.childId} (${request.description}) ${"text" in outcome ? "completed" : "failed"}:\n${"text" in outcome ? outcome.text : outcome.error}`);
      }).catch(this.deps.onError);
    }
    return running;
  }

  /**
   * A subagent on another machine (plan17 D4). What it did is copied into a
   * session here, which its card links to like any other. It is not this
   * process's to keep alive: after a restart the delegation goes on, and the
   * parent is told by a message.
   */
  async #spawnElsewhere(
    machine: Machine & { server?: string },
    parentThreadId: string,
    subject: string,
    request: SubagentRequest,
    signal: AbortSignal,
    call: SubagentCall | undefined,
    onHandle: (handle: SubagentHandle) => void,
  ): Promise<{ text: string } | { error: string }> {
    const machines = this.deps.machines!;
    const [parent] = await this.deps.db.select({ parent: threads.parentThreadId, provider: threads.provider }).from(threads).where(eq(threads.id, parentThreadId)).limit(1);
    if (!parent) return { error: "the session that asked for this subagent is gone" };
    if (parent.parent) return { error: "a subagent cannot start subagents of its own" };
    const folder = await machines.folder(parentThreadId, machine.nodeId);
    if (!folder) return { error: "the session that asked for this subagent has no folder to start from" };
    if (folder.secrets.length && !(await this.#allowSecrets(folder.projectId, parentThreadId, machine.name, folder.secrets, signal))) {
      return { error: `nothing was sent to ${machine.name}: the person did not allow sending files that look like secrets (${folder.secrets.slice(0, 5).join(", ")}). They can add them to .gitignore. Ask them how to go on` };
    }
    const placed = call ?? (await this.deps.claimCall(parentThreadId, request));
    if (!placed) return { error: "the turn that asked for this subagent is over" };
    if (signal.aborted) return { error: "the subagent was stopped" };
    const provider = knownProvider(parent.provider) ?? this.deps.customProvider;
    const started = await machines.start({
      parentThreadId,
      projectId: folder.projectId,
      parentTree: folder.tree,
      userId: subject,
      turnId: placed.turnId,
      parentToolUseId: placed.toolUseId,
      description: request.description,
      task: request.task,
      model: request.model?.trim() || undefined,
      server: machine.server,
      machine: { nodeId: machine.nodeId, name: machine.name },
      access: await machines.accessOf(parentThreadId, subject),
      background: request.background ?? false,
      provider,
      secrets: folder.secrets,
    });
    if ("error" in started) return started;
    const background = request.background ?? false;
    // Before anyone else hears of it: it could be over at once.
    const outcome = background ? null : machines.wait(started.id);
    onHandle({ sessionId: started.threadId, hash: started.hash, subagentId: started.subagentId, provider, model: request.model ?? null, routing: `on ${machine.name}` });
    if (!outcome) {
      // Its parent is told by a message; this only keeps a second call from starting the same work.
      await machines.over(started.id);
      return { text: "" };
    }
    let onAbort!: () => void;
    const stopped = new Promise<DelegationOutcome>((resolve) => {
      onAbort = () => {
        // A server going down stops nothing over there.
        if (!this.#closing) void machines.cancel(started.id).catch(this.deps.onError);
        resolve({ kind: "cancelled", error: "the subagent was stopped" });
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      const end = await Promise.race([outcome, stopped]);
      return end.kind === "done" || end.kind === "question" ? { text: end.text } : { error: end.error };
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  /** Files that look like secrets and are not ignored go nowhere without a person's word, as with Import to cloud. */
  async #allowSecrets(projectId: string, threadId: string, machine: string, names: string[], signal: AbortSignal): Promise<boolean> {
    const requestId = randomUUID();
    const append = (events: DomainEvent[]) => this.deps.store.append({ projectId, threadId }, events, (tx) => applyProjection(tx, events, null));
    const shown = names.slice(0, 20);
    await append([
      {
        type: "agent.choice_requested",
        threadId,
        requestId,
        kind: "delegation_secrets",
        title: `Send files that look like secrets to ${machine}?`,
        detail: `Git does not ignore these, so they would go with the project: ${shown.join(", ")}${names.length > shown.length ? ` and ${names.length - shown.length} more` : ""}. To keep them here, add them to .gitignore.`,
        options: [{ id: "allow", label: "Send them", detail: `For this project and ${machine}, from now on` }],
      },
    ]);
    const answer = await this.deps.choices.wait(requestId, signal);
    await append([{ type: "agent.choice_resolved", threadId, requestId, optionId: answer.optionId }]).catch(this.deps.onError);
    return answer.optionId === "allow";
  }

  /** Harnesses a subject could run on now, less any that hit a usage limit a moment ago. */
  async #harnesses(subject: string, model?: string, parentThreadId?: string): Promise<SubagentHarness[]> {
    const now = Date.now();
    return (await this.deps.harnesses(subject, model, parentThreadId)).map((h) => {
      const until = this.#limited.get(`${subject}:${h.provider}`);
      if (until === undefined) return h;
      if (until <= now) {
        this.#limited.delete(`${subject}:${h.provider}`);
        return h;
      }
      return { ...h, usable: false, blocker: `${harnessLabel(h.provider)} hit its usage limit a moment ago` };
    });
  }

  /**
   * A read-only subagent the server runs itself -- a reviewer, a council
   * member -- rather than one a tool call asked for. Its turns are the
   * caller's to start, one at a time, in one session, and nobody is asked
   * anything: a usage limit that the automatic fallback cannot get past
   * fails it. `end` closes its card and gives its session up.
   */
  async startManaged(request: ManagedRequest): Promise<ManagedAgent | { error: string }> {
    const launched = await this.#launch(
      request.parentThreadId,
      request.subject,
      { description: request.description, model: request.model, attended: false, readOnly: true, author: request.author, deliberationId: request.deliberationId, evaluator: request.evaluator },
      request.signal,
      async () => ({ turnId: request.turnId, toolUseId: null }),
    );
    if ("error" in launched) return launched;
    let turns = 0;
    let ended = false;
    let last: RunOutcome = { kind: "cancelled", error: "the subagent was stopped" };
    return {
      subagentId: launched.subagentId,
      childThreadId: launched.childId,
      childHash: launched.hash,
      provider: launched.provider,
      model: launched.model,
      routing: launched.routing,
      turn: async (text) => {
        last = await launched
          .run(turns++ === 0 ? launched.task(text) : text)
          .catch((error: unknown) => ({ kind: "failed" as const, error: error instanceof Error ? error.message : String(error) }));
        return last;
      },
      stop: () => launched.abort(),
      end: async () => {
        if (ended) return;
        ended = true;
        try {
          await launched.finish(last);
        } finally {
          launched.close();
        }
      },
    };
  }

  /**
   * Asks the person, on the parent's chat, whether a subagent may run on
   * OpenRouter. True only for an explicit yes; a dismissal or a stop is no.
   */
  async #allowOpenRouter(
    projectId: string,
    threadId: string,
    description: string,
    routing: { provider: ProviderId; model: string | null; label: string },
    signal: AbortSignal,
  ): Promise<boolean> {
    const requestId = randomUUID();
    const append = (events: DomainEvent[]) =>
      this.deps.store.append({ projectId, threadId }, events, (tx) => applyProjection(tx, events, null));
    await append([
      {
        type: "agent.choice_requested",
        threadId,
        requestId,
        kind: "subagent_openrouter",
        title: `Run the subagent "${description}" on OpenRouter?`,
        detail: `${routing.label}. OpenRouter is billed to your key, not to a subscription.`,
        options: [
          {
            id: "allow",
            label: `Use ${routing.model ?? "OpenRouter"}`,
            provider: routing.provider,
            ...(routing.model ? { model: routing.model } : {}),
            detail: "Billed to the OpenRouter key in Settings",
          },
        ],
      },
    ]);
    const answer = await this.deps.choices.wait(requestId, signal);
    await append([{ type: "agent.choice_resolved", threadId, requestId, optionId: answer.optionId }]).catch(this.deps.onError);
    return answer.optionId === "allow";
  }

  /** Routes a subagent, makes its session and puts its card on the parent; its turns follow. */
  async #launch(...args: [parentThreadId: string, subject: string, request: LaunchRequest, signal: AbortSignal, place: () => Promise<SubagentCall | null>]): Promise<Launched | { error: string }> {
    const chosen: { server: FoundServer | null } = { server: null };
    let started = false;
    try {
      const launched = await this.#launchOn(chosen, ...args);
      started = !("error" in launched);
      return launched;
    } finally {
      // Its place on the server goes back when it never got there.
      if (!started) chosen.server?.kept?.release();
    }
  }

  async #launchOn(
    chosen: { server: FoundServer | null },
    parentThreadId: string,
    subject: string,
    request: LaunchRequest,
    signal: AbortSignal,
    place: () => Promise<SubagentCall | null>,
  ): Promise<Launched | { error: string }> {
    if (signal.aborted) return { error: "the subagent was stopped" };
    const { db } = this.deps;
    const [parent] = await db
      .select({
        id: threads.id,
        projectId: threads.projectId,
        provider: threads.provider,
        parentThreadId: threads.parentThreadId,
      })
      .from(threads)
      .innerJoin(projects, eq(projects.id, threads.projectId))
      .where(eq(threads.id, parentThreadId))
      .limit(1);
    if (!parent) return { error: "the session that asked for this subagent is gone" };
    if (parent.parentThreadId) return { error: "a subagent cannot start subagents of its own" };
    // Before anything is made: a server that cannot take it is an error, never another server.
    const server = request.server ? await this.deps.servers?.find(parentThreadId, request.server) ?? { error: "this server has no other servers" } : null;
    if (server && "error" in server) return server;
    chosen.server = server;
    const parentProvider = request.author?.provider ?? knownProvider(parent.provider) ?? this.deps.customProvider;

    const [lastTurn] = request.author
      ? [{ model: request.author.model }]
      : await db
          .select({ model: turns.model })
          .from(turns)
          .where(eq(turns.threadId, parentThreadId))
          .orderBy(desc(turns.seq))
          .limit(1);
    const requestedModel = request.model?.trim() || lastTurn?.model || undefined;
    const harnesses = await this.#harnesses(subject, requestedModel, parentThreadId);
    const catalogue = requestedModel ? await this.deps.catalogue().catch(() => []) : [];
    const routing = routeSubagent(request.model?.trim() || undefined, {
      harnesses,
      catalogue,
      parent: { provider: parentProvider, model: lastTurn?.model ?? null },
      customProvider: this.deps.customProvider,
      description: request.description,
      task: request.task ?? "",
      // The server's own subagents (reviewers, council) are sized by their caller.
      ...(request.task === undefined ? { effort: "standard" as const } : {}),
    });
    /** OpenRouter without asking: the request named it. */
    const openRouterAsked = wantsOpenRouter(request.model, request.description, request.task);
    if (!routing.ok) {
      return {
        error: routing.candidates.length
          ? `${routing.reason}: ${routing.candidates.join(", ")}`
          : routing.reason,
      };
    }

    // OpenRouter bills a key, not the person's subscriptions: they allow it
    // first, unless the request named it. The server's own subagents
    // (reviewers, council) run on models the person picked for them.
    if (routing.via === "openrouter" && request.attended && !openRouterAsked) {
      const allowed = await this.#allowOpenRouter(parent.projectId, parentThreadId, request.description, routing, signal);
      if (!allowed) {
        return { error: `the person did not allow running this subagent on OpenRouter (${routing.label}). Ask them how to go on: a model a subscription offers, or OpenRouter by name` };
      }
    }

    const subscription = harnesses.find((h) => h.provider === routing.provider);
    const quota = subscription?.quota ?? { status: subscription?.usedPercent === undefined ? "unknown" : "ok", ...(subscription?.usedPercent !== undefined ? { usedPercent: subscription.usedPercent } : {}) };

    const placed = await place();
    if (!placed) return { error: "the turn that asked for this subagent is over" };

    if (signal.aborted) return { error: "the subagent was stopped" };
    const principal: Principal = {
      userId: subject,
      sessionId: "subagent",
      scopes: ["exec"],
      internal: true,
    };
    const created = await this.deps.dispatch(principal, {
      type: "thread.create",
      projectId: parent.projectId,
      title: request.description.slice(0, 200),
      parentThreadId,
      ...(request.readOnly ? { readOnly: true } : {}),
      ...(server ? { serverNodeId: server.nodeId } : {}),
      ...(subscription?.profileId ? { profileId: subscription.profileId } : {}),
    });
    if (!created.ok) return { error: `could not start the subagent's session: ${created.message}` };
    const made = created.events.find((stored) => stored.event.type === "thread.created")?.event;
    if (made?.type !== "thread.created" || !made.hash) return { error: "could not start the subagent's session" };
    const childId = made.threadId;
    if (server?.kept) server.kept.threadId = childId;
    const controller = new AbortController();
    if (signal.aborted) controller.abort();
    if (!request.background) {
      if (!signal.aborted) signal.addEventListener("abort", () => controller.abort(), { once: true, signal: controller.signal });
    }
    this.active.set(childId, { parentThreadId, controller, background: request.background ?? false });
    // A read-only session's questions are refused, not allowed -- but an
    // evaluator's commands run: its edit tools and sandbox keep it off the code.
    if (!request.readOnly || request.evaluator) this.deps.allowAllFor(childId);
    this.deps.manage?.(childId);

    const subagentId = randomUUID();
    const started = Date.now();
    /** For its card, whatever harness it is on. */
    const where = server ? ` on ${server.name}${server.reason ? ` (chosen: ${server.reason})` : ""}` : "";
    const onParent = (batch: DomainEvent[]) => {
      const events = batch.map((event) => (event.type === "agent.subagent_routed" && where ? { ...event, routing: `${event.routing}${where}` } : event));
      return this.deps.store
        .append(
          { projectId: parent.projectId, threadId: parentThreadId },
          events,
          events.every((event) => isTransient(event.type)) ? undefined : (tx) => applyProjection(tx, events, null),
        );
    };
    await onParent([
      {
        type: "agent.subagent_started",
        threadId: parentThreadId,
        turnId: placed.turnId,
        subagentId,
        parentToolUseId: placed.toolUseId,
        agent: harnessLabel(routing.provider),
        description: request.description,
        model: routing.model,
        provider: routing.provider,
        childThreadId: childId,
        childHash: made.hash,
        routing: `${routing.label}${where}`,
        background: request.background ?? false,
        ...(request.deliberationId ? { deliberationId: request.deliberationId } : {}),
        quota,
      },
    ]).catch((error: unknown) => { this.active.delete(childId); controller.abort(); this.deps.release?.(childId); throw error; });

    const childSignal = controller.signal;
    let provider = routing.provider;
    let currentModel = routing.model;
    let autoFallback = false;
    /** Harnesses this subagent has failed on: never bounced back to. */
    const tried = new Set<ProviderId>();
    /** Accounts it was moved to, and the limit it was moved from while that move is under way. */
    const accounts = new Set<string>();
    let moving: string | null = null;
    let toolCalls = 0;
    let lastProgress = 0;
    const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
    let costUsd = 0;
    const progress = (summary: string) => {
      const now = Date.now();
      if (now - lastProgress < PROGRESS_MS) return;
      lastProgress = now;
      void onParent([
        {
          type: "agent.subagent_progress",
          threadId: parentThreadId,
          turnId: placed.turnId,
          subagentId,
          summary: summary.slice(0, 200),
          toolCalls,
          durationMs: now - started,
        },
      ]).catch(this.deps.onError);
    };
    const finish = async (outcome: RunOutcome) => {
      const status = outcome.kind === "done" ? "completed" : outcome.kind === "cancelled" ? "aborted" : "failed";
      const result = outcome.kind === "done" ? outcome.text : outcome.kind === "cancelled" && outcome.error === "the subagent was stopped" ? "Stopped." : outcome.error;
      await onParent([
        {
          type: "agent.subagent_finished",
          threadId: parentThreadId,
          turnId: placed.turnId,
          subagentId,
          status,
          result: result.slice(0, RESULT_CHARS),
          usage,
          costUsd,
          toolCalls,
          durationMs: Date.now() - started,
        },
      ]);
    };
    const sources = routing.effort === "light" ? "\nReturn the source paths and line numbers or URLs supporting your findings." : "";
    const task = (text: string) => `${PREAMBLE}${sources}\n\n<task>\n${text.trim()}\n</task>`;

    let turnsRun = 0;
    /** One turn, and on another server its work brought back with the answer -- a failed or stopped one's too. */
    const run = async (text: string): Promise<RunOutcome> => {
      if (server) {
        const failed = await this.#folderReady(childId, childSignal);
        if (failed) server.kept?.release();
        if (failed) return childSignal.aborted ? { kind: "cancelled", error: failed } : { kind: "failed", error: `could not start on ${server.name}: ${failed}` };
      }
      const without = server && turnsRun === 0 ? await this.deps.servers?.leftOut?.(parentThreadId, server.nodeId).catch(() => "") : "";
      const outcome = await work(without ? `${text}\n\n${without}` : text);
      const brought = server && this.deps.servers ? await this.deps.servers.bringBack(childId) : "";
      const note = [server?.reason ? `It ran on ${server.name}, chosen by UCCH: ${server.reason}.` : "", brought].filter(Boolean).join("\n");
      if (!note) return outcome;
      return outcome.kind === "done" ? { ...outcome, text: `${outcome.text}\n\n${note}` } : { ...outcome, error: `${outcome.error}\n\n${note}` };
    };
    const work = async (text: string): Promise<RunOutcome> => {
      const first = turnsRun++ === 0;
      const costBefore = costUsd;
      // The message; after a limit, the switch's own.
      let start: () => Promise<EngineResult> = () =>
        this.deps.dispatch(principal, {
          type: "thread.send",
          threadId: childId,
          text,
          provider,
          ...(currentModel ? { model: currentModel } : {}),
        });
      for (;;) {
        let outcome = await this.#childTurn(childId, principal, start, childSignal, {
          onTool: (name) => {
            toolCalls += 1;
            progress(name);
          },
          onText: (text) => progress(text),
        });
        if (outcome.kind === "done") {
          addUsage(usage, outcome.usage);
          costUsd += outcome.costUsd ?? 0;
          return { kind: "done", text: outcome.text, costUsd: costUsd - costBefore };
        }
        if (outcome.kind === "cancelled") {
          return { kind: "cancelled", error: "the subagent was stopped" };
        }
        // The move to another account did not happen: still at the limit.
        if (moving && outcome.kind === "failed" && /^the subagent could not (?:start|switch)/.test(outcome.error)) {
          outcome = { kind: "limit", error: moving };
        }
        moving = null;
        const resume = first ? "Continue the assigned task from the handoff brief. Preserve completed work; do not redo it." : text;
        // First another of the person's accounts there: same harness, same model.
        if (outcome.kind === "limit" && isSubscription(provider)) {
          const account = await this.deps.freeAccount?.(childId, subject, provider).catch((error: unknown) => {
            this.deps.onError(error);
            return null;
          });
          if (childSignal.aborted) return { kind: "cancelled", error: "the subagent was stopped" };
          if (account && !accounts.has(account.id)) {
            accounts.add(account.id);
            moving = outcome.error;
            const on = provider;
            await onParent([{ type: "agent.subagent_routed", threadId: parentThreadId, subagentId, provider, model: currentModel,
              routing: `${currentModel ?? "default model"} on ${harnessLabel(provider)}, account ${account.label}; carried on automatically: ${outcome.error}` }]);
            start = () => this.deps.dispatch(principal, { type: "thread.switch_harness", threadId: childId, targetProvider: on, targetProfileId: account.id,
              ...(currentModel ? { model: currentModel } : {}), reason: "limit", auto: true, message: resume });
            continue;
          }
        }
        const recoverable = outcome.kind === "limit" || (outcome.kind === "failed" && /model.*(?:not (?:found|available|supported)|unavailable|access|invalid)|(?:unknown|invalid|unsupported) model|not (?:logged|signed) in|authentication|unauthorized|token.*expired/i.test(outcome.error));
        if (outcome.kind === "limit" && provider !== "native") this.#limited.set(`${subject}:${provider}`, Date.now() + LIMIT_MEMORY_MS);
        if (recoverable) tried.add(provider);
        // Carry on by itself: first on the other subscription, with the
        // brief of the work so far; OpenRouter only when the request named
        // it, or (nobody to ask) it is the only way left.
        if (recoverable && isSubscription(provider)) {
          const latest = await this.#harnesses(subject, requestedModel).catch(() => harnesses);
          const other = otherSubscription(provider);
          const otherFree = !tried.has(other) && latest.some((h) => h.provider === other && h.usable && (h.usedPercent === undefined || h.usedPercent <= 90));
          let next: { provider: ProviderId; model: string | null; label: string } | null = null;
          if (otherFree) {
            const model = subagentModel(other, routing.effort, currentModel ?? requestedModel ?? null, latest.find((h) => h.provider === other)?.models);
            next = { provider: other, model, label: `${model ?? "default model"} on ${harnessLabel(other)}; carried on automatically: ${outcome.error}` };
          } else if (!tried.has("omp") && (requestedModel || currentModel) && (openRouterAsked || !request.attended)) {
            const fallback = resolveHarness(request.model?.trim() || requestedModel || currentModel!, {
              harnesses: latest.map((h) => ({ ...h, usable: h.provider === "omp" && h.usable })),
              catalogue: await this.deps.catalogue().catch(() => catalogue),
              parent: { provider, model: currentModel }, customProvider: "omp",
            });
            if (fallback.ok) next = { provider: fallback.provider, model: fallback.model, label: `${fallback.label}; automatic fallback: ${outcome.error}` };
          }
          if (next) {
            autoFallback = true;
            provider = next.provider;
            currentModel = next.model;
            await onParent([{ type: "agent.subagent_routed", threadId: parentThreadId, subagentId, provider, model: currentModel, routing: next.label }]);
            const target = next.provider;
            start = async () => {
              const [state] = await db.select({ provider: threads.provider }).from(threads).where(eq(threads.id, childId)).limit(1);
              if (!state?.provider) return this.deps.dispatch(principal, { type: "thread.send", threadId: childId,
                provider: target, ...(currentModel ? { model: currentModel } : {}), text });
              return this.deps.dispatch(principal, { type: "thread.switch_harness", threadId: childId,
                targetProvider: target, ...(currentModel ? { model: currentModel } : {}), reason: "limit",
                message: resume });
            };
            continue;
          }
        }
        if (outcome.kind === "failed" && autoFallback && provider === "omp") outcome = { kind: "limit", error: `OpenRouter fallback failed: ${outcome.error}` };
        if (outcome.kind === "failed") return { kind: "failed", error: outcome.error };
        if (!request.attended) return { kind: "failed", error: outcome.error };

        // Its harness hit a usage limit: the person picks how it goes on.
        const requestId = randomUUID();
        const latest = await this.#harnesses(subject, requestedModel).catch(() => harnesses);
        const on = provider;
        // Waiting is for one in the background: the CLI gives up on a
        // foreground call long before a plan resets.
        const options = [...(request.background && outcome.kind === "limit" ? [waitOption(on)] : []), ...limitOptions(latest, on)];
        const reset = options[0]?.schedule ? await this.deps.limitReset?.(childId, subject, on).catch(() => null) : null;
        await onParent([
          {
            type: "agent.choice_requested",
            threadId: parentThreadId,
            requestId,
            kind: "subagent_limit",
            title: `${harnessLabel(provider)} could not continue the subagent "${request.description}"`,
            detail: `${outcome.error} Carry on with another harness or model; completed work goes over as a brief.`,
            options,
            ...(reset ? { resetsAt: reset } : {}),
            childThreadId: childId,
            subagentId,
            provider,
          },
        ]);
        const answer = await this.deps.choices.wait(requestId, childSignal);
        await onParent([
          {
            type: "agent.choice_resolved",
            threadId: parentThreadId,
            requestId,
            optionId: answer.optionId,
            ...(answer.model ? { model: answer.model } : {}),
          },
        ]);
        const picked = answer.optionId ? options.find((option) => option.id === answer.optionId) : undefined;
        if (!picked?.provider || picked.blocker) {
          const why = childSignal.aborted ? "the subagent was stopped" : `${harnessLabel(provider)} hit its usage limit, and the subagent was not carried on`;
          return { kind: childSignal.aborted ? "cancelled" : "failed", error: why };
        }
        if (picked.schedule) {
          const at = answer.at ?? reset;
          if (!at) return { kind: "failed", error: "no time was set to carry the subagent on" };
          await onParent([{ type: "agent.subagent_routed", threadId: parentThreadId, subagentId, provider, model: currentModel, routing: `waiting for ${harnessLabel(provider)} until ${at.slice(0, 16).replace("T", " ")} UTC` }]);
          if (!(await sleepUntil(Date.parse(at), childSignal))) return { kind: "cancelled", error: "the subagent was stopped" };
          // Its limit has reset: everything it was kept from is open again.
          this.#limited.delete(`${subject}:${provider}`);
          tried.clear();
          accounts.clear();
          start = () => this.deps.dispatch(principal, { type: "thread.send", threadId: childId, provider: on, ...(currentModel ? { model: currentModel } : {}),
            text: "Your usage limit has reset. Carry on with the task from where you left off." });
          continue;
        }
        if (picked.id === "custom" && !answer.model) {
          return { kind: "failed", error: "no model was picked to carry the subagent on" };
        }
        provider = picked.provider;
        const model = answer.model ?? picked.model;
        currentModel = model ?? null;
        await onParent([{ type: "agent.subagent_routed", threadId: parentThreadId, subagentId, provider, model: currentModel, routing: `${model ?? "default model"} on ${harnessLabel(provider)} (manual recovery)` }]);
        start = () =>
          this.deps.dispatch(principal, {
            type: "thread.switch_harness",
            threadId: childId,
            targetProvider: picked.provider!,
            ...(model ? { model } : {}),
            reason: "limit",
            message: "Carry on with the task from where you left off.",
          });
      }
    };
    return {
      childId,
      hash: made.hash,
      subagentId,
      provider: routing.provider,
      model: routing.model,
      routing: `${routing.label}${where}`,
      task,
      run,
      finish,
      abort: () => controller.abort(),
      close: () => {
        server?.kept?.release();
        this.active.delete(childId);
        controller.abort();
        this.deps.release?.(childId);
      },
    };
  }

  /** Waits for a session's folder on another server: null once it is there, else why it is not. */
  async #folderReady(threadId: string, signal: AbortSignal): Promise<string | null> {
    let settle!: (failure: string | null) => void;
    const done = new Promise<string | null>((resolve) => { settle = resolve; });
    const unsubscribe = this.deps.bus.subscribe({ name: "thread", threadId }, ({ event }) => {
      if (event.type === "thread.worktree_ready") settle(null);
      else if (event.type === "thread.worktree_failed") settle(event.error);
    });
    const onAbort = () => settle("the subagent was stopped");
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      if (signal.aborted) onAbort();
      // It may have been ready before anyone listened.
      const [row] = await this.deps.db.select({ state: threads.worktreeState, error: threads.worktreeError }).from(threads).where(eq(threads.id, threadId)).limit(1);
      if (row?.state === "error") settle(row.error ?? "its folder could not be made");
      else if (row?.state !== "creating") settle(null);
      return await done;
    } finally {
      unsubscribe();
      signal.removeEventListener("abort", onAbort);
    }
  }

  /**
   * One turn of the subagent's session, started by `start` (a send, or a
   * switch that sends), followed on the bus to its end. Its reply is the
   * text after its last tool call: the answer, not the narration.
   */
  async #childTurn(
    threadId: string,
    principal: Principal,
    start: () => Promise<EngineResult>,
    signal: AbortSignal,
    on: { onTool(name: string): void; onText(text: string): void },
  ): Promise<ChildOutcome> {
    if (signal.aborted) return { kind: "cancelled" };
    let reply = "";
    let settle!: (outcome: ChildOutcome) => void;
    const done = new Promise<ChildOutcome>((resolve) => {
      settle = resolve;
    });
    const unsubscribe = this.deps.bus.subscribe({ name: "thread", threadId }, ({ event }) => {
      switch (event.type) {
        case "agent.text_delta":
          reply += event.text;
          on.onText(reply.split("\n").filter(Boolean).at(-1) ?? "");
          break;
        case "agent.tool_use":
          reply = "";
          on.onTool(event.name);
          break;
        case "agent.turn_completed":
          // Stopped by the governor for CPU or memory: not its end, nor its
          // answer. Its continue runs on the same session (plan15 L3c).
          if (event.stopReason === "paused") break;
          settle(
            event.stopReason === "cancelled"
              ? { kind: "cancelled" }
              : { kind: "done", text: reply.trim(), usage: event.usage, costUsd: event.costUsd },
          );
          break;
        case "agent.turn_failed":
          // Tried again by itself (`turn-retry.ts`): not its end yet.
          if (event.willRetry) {
            reply = "";
            on.onText("The provider is not answering; trying again shortly");
            break;
          }
          settle(event.limit ? { kind: "limit", error: event.error } : { kind: "failed", error: event.error });
          break;
        case "turn.dequeued":
          settle(event.reason === "cancelled" ? { kind: "cancelled" } : { kind: "failed", error: "the subagent's turn could not start" });
          break;
        case "thread.harness_switch_failed":
          settle({ kind: "failed", error: `the subagent could not switch harness: ${event.error}` });
          break;
        case "thread.resume_cancelled":
          settle({ kind: "failed", error: event.error ? `the subagent's continue could not be sent: ${event.error}` : "the subagent's continue was cancelled" });
          break;
      }
    });
    const onAbort = () => {
      // The parent's call is gone: stop the subagent's turn too.
      void this.deps
        .dispatch(principal, { type: "thread.cancel", threadId })
        .catch(this.deps.onError);
      settle({ kind: "cancelled" });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const started = await start();
      if (!started.ok) return { kind: "failed", error: `the subagent could not start: ${started.message}` };
      return await done;
    } finally {
      unsubscribe();
      signal.removeEventListener("abort", onAbort);
    }
  }
}

/** Resolves true at `at`, or false as soon as `signal` aborts. */
function sleepUntil(at: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, Math.max(0, at - Date.now()));
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function knownProvider(value: string | null): ProviderId | null {
  return value === "native" || value === "claude" || value === "codex" || value === "omp" ? value : null;
}

function addUsage(total: TokenUsage, more: TokenUsage | undefined): void {
  if (!more) return;
  total.inputTokens += more.inputTokens;
  total.outputTokens += more.outputTokens;
  total.cacheReadInputTokens = (total.cacheReadInputTokens ?? 0) + (more.cacheReadInputTokens ?? 0);
  total.cacheCreationInputTokens = (total.cacheCreationInputTokens ?? 0) + (more.cacheCreationInputTokens ?? 0);
}
