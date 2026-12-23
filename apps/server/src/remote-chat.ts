import { randomUUID } from "node:crypto";
import type { ApprovalDecision, ApprovalRequest, Executor, UploadStaging } from "@ucch/agent";
import {
  ATTACHMENTS_MARKER,
  isModelImageType,
  type DomainEvent,
  type MessageAttachment,
  type MessageImage,
  type ProviderId,
  type ReasoningEffort,
  type RemoteChatAttachment,
  type RemoteChatContextReading,
  type RemoteChatHistory,
  type RemoteChatQueued,
  type RemoteChatSummary,
  type TokenUsage,
} from "@ucch/protocol";
import { DeltaCoalescer, isDelta } from "./delta-coalescer.js";
import { MAX_REMOTE_CHAT_EVENTS, remoteChatTitle, type RemoteChatMeta, type RemoteChatMetaPatch, type RemoteChatStore } from "./remote-chat-store.js";
import type { RemoteChatUploads } from "./remote-chat-uploads.js";
import { safeName } from "./uploads.js";

/**
 * The tools the agent beside the terminals gets: a shell and the file
 * tools, run on the host by an `SshExecutor`. No `list_dir` (it needs `rg`,
 * which a server rarely has; `ls` does the job), and nothing that assumes a
 * project -- no widgets, no uploads, no web.
 */
export const REMOTE_TOOLSET = ["bash", "read_file", "write_file", "edit_file", "delete_file"] as const;

/** Messages that may wait behind a running turn. */
export const MAX_REMOTE_QUEUE = 5;

/** The CLI harnesses, as opposed to the native loop. */
export type RemoteCliProvider = Exclude<ProviderId, "native">;

/** What the reactor needs to run one native turn, supplied by the server's wiring. */
export interface RemoteTurnRunner {
  (input: {
    userId: string;
    workspaceId: string;
    chatId: string;
    turnId: string;
    model?: string;
    effort?: ReasoningEffort;
    history: readonly DomainEvent[];
    executor: Executor;
    systemPrompt: string;
    toolset: readonly string[];
    /** The person's staged files, for the pictures `user.message.images` names. */
    uploads?: UploadStaging;
    approve: (request: ApprovalRequest) => Promise<ApprovalDecision>;
    append: (events: readonly DomainEvent[]) => Promise<void>;
    publish: (event: DomainEvent) => void;
    signal: AbortSignal;
  }): Promise<{ text: string; model: string; usage: TokenUsage; costUsd: number }>;
}

/**
 * One turn of a CLI harness (Claude Code, Codex, OMP, Antigravity) on the
 * host. The reactor has already recorded the `user.message` and
 * `turn.started`; the runner appends what the harness did, ending with
 * `agent.turn_completed` or `agent.turn_failed` (the reactor adds a
 * completion when it does not). It reaches the host through
 * `RemoteChatReactor.executorFor(chatId)` and asks the person through
 * `approveTool(chatId, ...)`, for its `REMOTE_SSH_TOOLS`.
 */
export interface RemoteCliTurnRunner {
  (input: {
    userId: string;
    workspaceId: string;
    chatId: string;
    turnId: string;
    provider: RemoteCliProvider;
    model?: string;
    effort?: ReasoningEffort;
    /** This turn's message alone: the harness keeps the rest in its own session. */
    text: string;
    /** Pictures attached to this message. */
    images: { mediaType: string; data: string }[];
    /** The harness session to resume; null for the first turn, or after a change of provider. */
    resumeToken: string | null;
    systemPrompt: string;
    append: (events: readonly DomainEvent[]) => Promise<void>;
    publish: (event: DomainEvent) => void;
    signal: AbortSignal;
  }): Promise<{
    text: string;
    model: string;
    usage: TokenUsage;
    costUsd: number;
    providerSessionId: string | null;
    contextReading?: RemoteChatContextReading;
  }>;
}

export interface RemoteTurnRunners {
  native: RemoteTurnRunner;
  /** Absent until the CLI harnesses are wired: their turns then fail saying so. */
  cli?: RemoteCliTurnRunner | undefined;
}

/** What a turn works through, made when it starts: the connection is opened lazily. */
export interface RemoteTurnSetup {
  executor: Executor;
  systemPrompt: string;
  /** Writes bytes to a path relative to the login's home; the absolute path back. */
  placeFile?: (path: string, bytes: Buffer) => Promise<string>;
}

/** One message, as `send` takes it. */
export interface RemoteChatMessage {
  text: string;
  selection?: string;
  model?: string;
  provider?: ProviderId;
  effort?: ReasoningEffort;
  attachments?: RemoteChatAttachment[];
  executor: () => Promise<RemoteTurnSetup>;
}

interface QueuedMessage extends RemoteChatMessage {
  id: string;
  queuedAt: string;
}

/** A turn in flight, as `approveTool` needs it. */
interface LiveTurn {
  id: string;
  signal: AbortSignal;
  record: (events: readonly DomainEvent[]) => Promise<void>;
}

/** What only this process knows about a conversation; the rest is in the store. */
interface Live {
  id: string;
  userId: string;
  hostId: string;
  workspaceId: string;
  running: AbortController | null;
  turn: LiveTurn | null;
  /** The running turn's executor, once its connection is up; null when it failed. */
  executor: Promise<Executor | null> | null;
  prompts: Map<string, (decision: ApprovalDecision) => void>;
  /** "Allow for this conversation" was answered once. */
  allowAll: boolean;
  queue: QueuedMessage[];
  /** The store writes, chained so they land in order. */
  writes: Promise<void>;
}

/** Why a message could not start a turn; the route says it as a 409 or 404. */
export class RemoteChatBusy extends Error {}
export class RemoteChatNotFound extends Error {}

/** What the agent is told about where it is. */
export function remoteSystemPrompt(host: {
  name: string;
  username: string;
  host: string;
  port: number;
  home: string;
  /** Commands are typed into the person's open terminal (`TerminalExecutor`). */
  inTerminal?: boolean;
}): string {
  const bash = host.inTerminal
    ? `bash types the command into the person's open terminal on that server, where they watch it run: it is their interactive shell, so state carries over between calls (a cd or an export stays), and what you get back is what the terminal printed, stdout and stderr together. Commands run one at a time; one that runs past its timeout is stopped with Ctrl-C.`
    : `bash runs a command there (each call is a fresh non-interactive shell starting in ${host.home}, so cd within the same command).`;
  return [
    `You are working on a remote server over SSH, as a system administrator would, beside the person's own terminal.`,
    `The server is "${host.name}": ${host.username}@${host.host}${host.port === 22 ? "" : ` port ${host.port}`}. You are logged in as ${host.username}, and your home directory there is ${host.home}.`,
    `Your tools act on that server, not on any project: ${bash} read_file, write_file, edit_file and delete_file work on its files over SFTP, by absolute path or a path relative to the home directory.`,
    `Every command and every change you make is shown to the person to approve before it runs, and they may refuse. Prefer read-only commands to find things out first. Never run something destructive or disruptive -- deleting data, restarting services, changing firewall rules, upgrading packages -- unless the person asked for it, and say what it will do before you do it.`,
    `Interactive programs (editors, pagers, top, prompts waiting for input) will hang: use their batch forms (top -bn1, systemctl --no-pager, git --no-pager, apt-get -y only when asked).`,
    `When the person quotes terminal output, it is from their own shell on this server. Be concise and concrete: say what you found and what you did, and give commands they can run themselves when that is the better answer.`,
  ].join("\n\n");
}

/**
 * The Terminal section's agent: conversations each bound to one SSH host,
 * run by the native loop with an `SshExecutor` or by a CLI harness.
 *
 * Conversations are kept in the store (`remote-chat-store.ts`), each its
 * author's alone, until they delete it or the host goes; this process
 * holds only what is live -- the running turn, its open questions, the
 * queue behind it. Every event goes to the person's own topic wrapped as
 * `remote_chat.event`, which the panel folds like a thread's, and the
 * queue as `remote_chat.queue`; a reload asks for the log again
 * (`history`).
 *
 * A message sent while a turn runs waits in the queue (up to
 * `MAX_REMOTE_QUEUE`) and starts when the turn ends -- unless the person
 * stopped it, which leaves the queue for them to send or clear.
 *
 * Every command and every file change is asked about, whatever the account's
 * permission mode says for projects: this is someone's server, not a
 * sandbox. "Allow for this conversation" is the only way past that, and
 * only for the one conversation (and only until the server restarts).
 */
export class RemoteChatReactor {
  readonly #live = new Map<string, Live>();
  readonly #store: RemoteChatStore;
  readonly #uploads: RemoteChatUploads | undefined;
  readonly #publishToUser: (userId: string, event: DomainEvent) => void;
  readonly #onError: (error: unknown) => void;

  constructor(
    private readonly runners: RemoteTurnRunners,
    options: {
      store: RemoteChatStore;
      publishToUser: (userId: string, event: DomainEvent) => void;
      uploads?: RemoteChatUploads;
      onError?: (error: unknown) => void;
    },
  ) {
    this.#store = options.store;
    this.#uploads = options.uploads;
    this.#publishToUser = options.publishToUser;
    this.#onError = options.onError ?? (() => {});
  }

  /** A person's conversations on a host, newest first. */
  async list(userId: string, hostId: string): Promise<RemoteChatSummary[]> {
    const metas = await this.#store.list(userId, hostId);
    return metas.map((meta) => ({
      id: meta.id,
      hostId: meta.hostId,
      title: meta.title,
      provider: meta.provider,
      model: meta.model,
      effort: meta.effort,
      updatedAt: meta.updatedAt.toISOString(),
      running: this.#live.get(meta.id)?.running != null,
    }));
  }

  /** The stored conversation and its live state, for a panel that (re)opened it. */
  async history(chatId: string, userId: string): Promise<RemoteChatHistory | null> {
    const opened = await this.#store.open(chatId, userId);
    if (!opened) return null;
    const { meta, events } = opened;
    const live = this.#live.get(chatId);
    return {
      hostId: meta.hostId,
      events: events as unknown as Record<string, unknown>[],
      running: live?.running != null,
      title: meta.title,
      provider: meta.provider,
      model: meta.model,
      effort: meta.effort,
      queued: live ? live.queue.map(queuedSummary) : [],
      contextReading: meta.contextReading,
    };
  }

  /**
   * Starts a turn, or queues the message behind the running one. Resolves
   * once it has started or been queued (not finished): the reply streams
   * on the user's topic. Throws `RemoteChatBusy` when the queue is full,
   * `RemoteChatNotFound` for an id that is someone else's or another host's.
   */
  async send(input: { chatId: string; userId: string; hostId: string; workspaceId: string } & RemoteChatMessage): Promise<{ queued: RemoteChatQueued | null }> {
    let meta = await this.#store.meta(input.chatId, input.userId);
    if (!meta) {
      meta =
        (await this.#store.create({
          id: input.chatId,
          userId: input.userId,
          workspaceId: input.workspaceId,
          hostId: input.hostId,
          title: remoteChatTitle(input.text),
          provider: input.provider ?? "native",
          model: input.model ?? null,
          effort: input.effort ?? null,
        })) ??
        // Taken: by a second message racing this one, or by someone else.
        (await this.#store.meta(input.chatId, input.userId));
      if (!meta) throw new RemoteChatNotFound("not your conversation");
    }
    if (meta.hostId !== input.hostId) throw new RemoteChatNotFound("that conversation is on another server");

    const live = this.#liveFor(meta);
    const { chatId: _c, userId: _u, hostId: _h, workspaceId: _w, ...message } = input;
    if (live.running) {
      if (live.queue.length >= MAX_REMOTE_QUEUE) throw new RemoteChatBusy("the queue is full");
      const queued: QueuedMessage = { ...message, id: randomUUID(), queuedAt: new Date().toISOString() };
      live.queue.push(queued);
      this.#publishQueue(live);
      return { queued: queuedSummary(queued) };
    }
    this.#start(live, message);
    return { queued: null };
  }

  /** Takes a waiting message off the queue. False when it is not there. */
  dequeue(chatId: string, queueId: string, userId: string): boolean {
    const live = this.#live.get(chatId);
    if (!live || live.userId !== userId) return false;
    const at = live.queue.findIndex((item) => item.id === queueId);
    if (at === -1) return false;
    live.queue.splice(at, 1);
    this.#publishQueue(live);
    return true;
  }

  /** Answers the agent's question. False when there is no such open question. */
  reply(chatId: string, userId: string, requestId: string, behavior: "allow" | "deny", scope: "once" | "session"): boolean {
    const live = this.#live.get(chatId);
    if (!live || live.userId !== userId) return false;
    const resolve = live.prompts.get(requestId);
    if (!resolve) return false;
    if (behavior === "allow" && scope === "session") live.allowAll = true;
    resolve(behavior === "allow" ? { behavior: "allow" } : { behavior: "deny", message: "The person declined this." });
    return true;
  }

  /** Stops the running turn, if any. The queue stays, and does not start by itself. */
  stop(chatId: string, userId: string): boolean {
    const live = this.#live.get(chatId);
    if (!live || live.userId !== userId || !live.running) return false;
    live.running.abort();
    return true;
  }

  /** Stops and forgets a conversation of this person's. False when there is none. */
  async delete(chatId: string, userId: string): Promise<boolean> {
    const live = this.#live.get(chatId);
    if (live && live.userId === userId) {
      live.queue = [];
      live.running?.abort();
      this.#live.delete(chatId);
      await live.writes;
    }
    return this.#store.delete(chatId, userId);
  }

  /**
   * Asks the person about a tool call of the running turn, with the same
   * permission card the native loop's calls get. Denied when no turn runs.
   */
  approveTool(chatId: string, request: ApprovalRequest): Promise<ApprovalDecision> {
    const live = this.#live.get(chatId);
    if (!live?.turn) return Promise.resolve({ behavior: "deny", message: "No turn is running in this conversation." });
    return this.#approve(live, live.turn, request);
  }

  /** The running turn's executor on the host, once connected; null when no turn runs or it could not connect. */
  executorFor(chatId: string): Promise<Executor | null> {
    return this.#live.get(chatId)?.executor ?? Promise.resolve(null);
  }

  /** Stops the turns on a host that was deleted; the store drops their rows with it. */
  dropHost(hostId: string): void {
    for (const [id, live] of this.#live) {
      if (live.hostId !== hostId) continue;
      live.queue = [];
      live.running?.abort();
      this.#live.delete(id);
    }
  }

  stopAll(): void {
    for (const live of this.#live.values()) live.running?.abort();
  }

  #liveFor(meta: RemoteChatMeta): Live {
    let live = this.#live.get(meta.id);
    if (!live) {
      live = {
        id: meta.id,
        userId: meta.userId,
        hostId: meta.hostId,
        workspaceId: meta.workspaceId,
        running: null,
        turn: null,
        executor: null,
        prompts: new Map(),
        allowAll: false,
        queue: [],
        writes: Promise.resolve(),
      };
      this.#live.set(meta.id, live);
    }
    return live;
  }

  #publishQueue(live: Live): void {
    this.#publishToUser(live.userId, { type: "remote_chat.queue", chatId: live.id, queued: live.queue.map(queuedSummary) });
  }

  #start(live: Live, message: RemoteChatMessage): void {
    const controller = new AbortController();
    live.running = controller;
    void this.#turn(live, message, controller)
      .catch((error: unknown) => this.#onError(error))
      .finally(() => {
        if (live.running !== controller) return;
        live.running = null;
        live.turn = null;
        live.executor = null;
        // Stopped by the person (or deleted): the queue waits for them.
        if (controller.signal.aborted || this.#live.get(live.id) !== live) return;
        const next = live.queue.shift();
        if (!next) return;
        this.#publishQueue(live);
        this.#start(live, next);
      });
  }

  async #turn(live: Live, message: RemoteChatMessage, controller: AbortController): Promise<void> {
    const opened = await this.#store.open(live.id, live.userId);
    if (!opened) return;
    const { meta } = opened;
    const log = opened.events;
    const turnId = randomUUID();
    const threadId = live.id;
    const signal = controller.signal;
    let reading: RemoteChatContextReading | null = null;

    const emit = (event: DomainEvent) => {
      if (event.type === "context.usage" && event.usedTokens != null) reading = { tokens: event.usedTokens, limit: event.windowTokens };
      this.#publishToUser(live.userId, { type: "remote_chat.event", chatId: live.id, event: event as unknown as Record<string, unknown> });
    };
    const record = (events: readonly DomainEvent[]): Promise<void> => {
      for (const event of events) {
        log.push(event);
        emit(event);
      }
      if (log.length > MAX_REMOTE_CHAT_EVENTS) log.splice(0, log.length - MAX_REMOTE_CHAT_EVENTS);
      const batch = [...events];
      live.writes = live.writes.then(() => this.#store.append(live.id, batch)).catch((error: unknown) => this.#onError(error));
      return live.writes;
    };
    const coalescer = new DeltaCoalescer((delta) => emit(delta), { flushMs: 40 });
    const turn: LiveTurn = { id: turnId, signal, record };
    live.turn = turn;

    const provider = message.provider ?? "native";
    const patch: RemoteChatMetaPatch = {};
    if (provider !== meta.provider) {
      patch.provider = provider;
      // Another harness's session cannot be resumed by this one.
      patch.providerSessionId = null;
    }
    if ((message.model ?? null) !== meta.model) patch.model = message.model ?? null;
    if ((message.effort ?? null) !== meta.effort) patch.effort = message.effort ?? null;
    const resumeToken = patch.providerSessionId === null ? null : meta.providerSessionId;

    let typed = message.selection ? `${message.text}\n\nFrom my terminal:\n\`\`\`\n${message.selection}\n\`\`\`` : message.text;
    const setup = message.executor();
    live.executor = setup.then((made) => made.executor, () => null);

    let failure: unknown = null;
    let placed: Placed = { images: [], files: [], manifest: [] };
    let made: RemoteTurnSetup | null = null;
    try {
      made = await setup;
      placed = await this.#place(live, message.attachments ?? [], made);
    } catch (error) {
      failure = error;
    }
    if (placed.files.length) typed += `\n\nAttached files on the server:\n${placed.files.map((path) => `- ${path}`).join("\n")}`;
    const shown = placed.manifest.length ? `${typed}\n\n${ATTACHMENTS_MARKER}\n${JSON.stringify(placed.manifest)}` : typed;
    const images: MessageImage[] = placed.images.map((image) => ({ uploadId: image.uploadId, name: image.name, type: image.mediaType }));
    await record([
      { type: "user.message", threadId, text: shown, ...(images.length ? { images } : {}) },
      { type: "turn.started", threadId, turnId, provider },
    ]);

    try {
      if (failure || !made) throw failure ?? new Error("could not reach the server");
      if (Object.keys(patch).length) await this.#store.updateMeta(live.id, patch);
      const common = {
        userId: live.userId,
        workspaceId: live.workspaceId,
        chatId: live.id,
        turnId,
        ...(message.model ? { model: message.model } : {}),
        ...(message.effort ? { effort: message.effort } : {}),
        systemPrompt: made.systemPrompt,
        append: async (events: readonly DomainEvent[]) => {
          coalescer.flush();
          await record(events);
        },
        publish: (event: DomainEvent) => {
          if (isDelta(event)) coalescer.push(event);
          else emit(event);
        },
        signal,
      };
      let outcome: { usage: TokenUsage; costUsd: number };
      if (provider === "native") {
        outcome = await this.runners.native({
          ...common,
          history: log,
          executor: made.executor,
          toolset: REMOTE_TOOLSET,
          ...(this.#uploads ? { uploads: this.#uploads.stagingFor(live.userId) } : {}),
          approve: (request) => this.#approve(live, turn, request),
        });
      } else {
        const cli = this.runners.cli;
        if (!cli) throw new Error(`The server agent cannot run ${provider} yet: choose the native agent for this conversation.`);
        const result = await cli({
          ...common,
          provider,
          text: typed,
          images: placed.images.map((image) => ({ mediaType: image.mediaType, data: image.data })),
          resumeToken,
        });
        outcome = result;
        reading ??= result.contextReading ?? null;
        await this.#store.updateMeta(live.id, { providerSessionId: result.providerSessionId });
      }
      coalescer.dispose();
      if (reading) await this.#store.updateMeta(live.id, { contextReading: reading });

      // The loop appends its own completion; a cancelled one may not have.
      if (!log.some((event) => "turnId" in event && event.turnId === turnId && (event.type === "agent.turn_completed" || event.type === "agent.turn_failed"))) {
        await record([{ type: "agent.turn_completed", threadId, turnId, stopReason: signal.aborted ? "cancelled" : null, usage: outcome.usage, costUsd: outcome.costUsd }]);
      }
    } catch (error) {
      coalescer.dispose();
      const text = signal.aborted ? "Stopped." : error instanceof Error ? error.message : String(error);
      if (!signal.aborted) this.#onError(error);
      await record([{ type: "agent.turn_failed", threadId, turnId, error: text.slice(0, 2000) }]);
    } finally {
      for (const resolve of live.prompts.values()) resolve({ behavior: "deny", message: "The turn ended." });
      live.prompts.clear();
    }
  }

  /**
   * Puts the message's files where the turn can use them: pictures stay
   * staged and are shown to the model; anything else is copied to
   * `~/.ucch/uploads/<chatId>/` on the host, for the agent to read there.
   */
  async #place(live: Live, attachments: readonly RemoteChatAttachment[], setup: RemoteTurnSetup): Promise<Placed> {
    const placed: Placed = { images: [], files: [], manifest: [] };
    if (attachments.length === 0) return placed;
    if (!this.#uploads) throw new Error("attachments are not available on this server");
    for (const attachment of attachments) {
      const found = await this.#uploads.get(live.userId, attachment.uploadId);
      if (!found) throw new Error(`${attachment.name} is no longer staged; attach it again`);
      const { file, bytes } = found;
      if (isModelImageType(file.mediaType)) {
        placed.images.push({ uploadId: file.uploadId, name: file.name, mediaType: file.mediaType, data: bytes.toString("base64") });
        placed.manifest.push({ name: file.name, size: file.size, type: file.mediaType, uploadId: file.uploadId });
        continue;
      }
      if (!setup.placeFile) throw new Error("files cannot be copied to this server");
      const path = await setup.placeFile(`.ucch/uploads/${live.id}/${safeName(file.name)}`, bytes);
      placed.files.push(path);
      placed.manifest.push({ name: file.name, size: file.size, type: file.mediaType, uploadId: file.uploadId, path });
    }
    return placed;
  }

  async #approve(live: Live, turn: LiveTurn, request: ApprovalRequest): Promise<ApprovalDecision> {
    if (live.allowAll) return { behavior: "allow" };
    const { signal } = turn;
    if (signal.aborted) return { behavior: "deny", message: "The turn was cancelled." };
    const requestId = randomUUID();
    const decision = new Promise<ApprovalDecision>((resolve) => {
      const onAbort = () => resolve({ behavior: "deny", message: "The turn was cancelled." });
      signal.addEventListener("abort", onAbort, { once: true });
      live.prompts.set(requestId, (reply) => {
        signal.removeEventListener("abort", onAbort);
        resolve(reply);
      });
    });
    void turn.record([
      {
        type: "agent.permission_requested",
        threadId: live.id,
        turnId: turn.id,
        requestId,
        toolUseId: request.toolUseId,
        toolName: request.toolName,
        input: request.input,
        description: null,
      },
    ]);
    try {
      const reply = await decision;
      void turn.record([{ type: "agent.permission_resolved", threadId: live.id, turnId: turn.id, requestId, behavior: reply.behavior }]);
      return reply;
    } finally {
      live.prompts.delete(requestId);
    }
  }
}

interface Placed {
  images: { uploadId: string; name: string; mediaType: string; data: string }[];
  /** Absolute paths on the host. */
  files: string[];
  manifest: MessageAttachment[];
}

function queuedSummary(item: QueuedMessage): RemoteChatQueued {
  return { id: item.id, text: item.text, attachments: item.attachments ?? [], queuedAt: item.queuedAt };
}
