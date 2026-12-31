import { mkdir, rm as rmLocal } from "node:fs/promises";
import { join } from "node:path";
import { and, asc, eq, gt, inArray, sql } from "drizzle-orm";
import { events as eventLog, projects, threads, type Database } from "@ucch/db";
import {
  DELEGATION_CHUNK,
  DELEGATION_CONSENT_MS,
  DELEGATION_FOLLOW_MS,
  DELEGATION_KEEP_MS,
  DELEGATION_MAX_EVENTS_BYTES,
  DELEGATION_PARENT,
  DELEGATE_METHODS,
  isFinalDelegation,
  isTransient,
  lowestAccess,
  modeOfAccess,
  type AgentPermissionMode,
  type Command,
  type DelegateAnswer,
  type DelegateMethod,
  type DelegateParams,
  type DelegateRequest,
  type DelegationAccess,
  type DelegationProject,
  type DelegationReason,
  type DelegationResult,
  type DomainEvent,
  type ProviderId,
} from "@ucch/protocol";
import { NodeCallError } from "@ucch/node-link";
import { rm } from "@ucch/workspace-fs/fs";
import type { Principal } from "../auth.js";
import type { EventBus } from "../bus.js";
import { applyProjection, type EngineResult } from "../engine.js";
import type { EventStore } from "../eventstore.js";
import { messageText } from "../omp-memory.js";
import type { ProjectGit } from "../project-git.js";
import { Arrivals } from "./arrive.js";
import { bundleOf, inboxOf, MissingCommits, pieceOf, receive, receivedAt, tipsOf, Upload, type Bundle } from "./git.js";
import { isCopied } from "./mirror.js";
import type { FoundProject } from "./projects.js";
import type { DelegationStore, HostData, HostMove, HostRow } from "./store.js";

/**
 * The side that runs delegated work (plan17 D4-D6): an ordinary session of
 * its own, in a clone of its own, under the level it was allowed. Every call
 * can be repeated. Nothing here waits for the other side, so the work goes on
 * while the link is down.
 */

/** Who is asking: a personal device at main, or main at a device. */
export interface DelegationPeer {
  /** Null: main, asking a desktop. */
  nodeId: string | null;
  name: string;
  /** The person whose device it is, which main checked; null when the caller has to say so and be checked here. */
  ownerUserId: string | null;
}

/** What a request is allowed, by the grants of the machine it came to. Main has none: its owner's own account is the limit. */
export type Permission =
  | { ok: true; access: DelegationAccess; ask: boolean; grantId?: string; approveFromOrigin: boolean }
  | { ok: false; reason: DelegationReason; message: string };

export interface HostDeps {
  db: Database;
  store: EventStore;
  bus: Pick<EventBus, "subscribe">;
  records: DelegationStore<"host">;
  dispatch(principal: Principal, command: Command): Promise<EngineResult>;
  projectGit: ProjectGit;
  workspaceRoot: string;
  /** This server's own disk, for bundles on their way in and out. */
  spoolDir: string;
  /** Off: nothing new is taken. */
  enabled(): boolean;
  /** The account here that the peer's owner is, or why not. */
  account(peer: DelegationPeer, ownerUserId: string | undefined): Promise<{ userId: string } | { error: string }>;
  findProject(userId: string, wanted: DelegationProject): Promise<FoundProject>;
  permit(input: { userId: string; projectId: string; kind: HostRow["kind"]; asked: DelegationAccess; id: string }): Promise<Permission>;
  /** A person here is to be asked; `decide` brings their answer. */
  ask?(row: HostRow): void;
  /** Which of this server's own machines, when one was named. */
  server?(userId: string, projectId: string, name: string): Promise<{ nodeId: string | null; name: string } | { error: string; choices: string[] }>;
  /** Why there is no room for so many bytes, or null. */
  room(bytes: number): Promise<string | null>;
  /** The harness and model for the task, chosen here: only this side knows what is signed in. */
  route(userId: string, input: { model?: string | undefined; provider?: string | undefined; description: string; task: string }): Promise<{ provider: ProviderId; model: string | null } | { error: string }>;
  /** The folder is kept out of the person's own (`setSessionApart`). */
  apart?(hash: string, on: boolean): void;
  /** A session's page here, as a path; null when it has none to link to. */
  page?(threadId: string): Promise<string | null>;
  /** Deletes a session that was to move here and never did. */
  removeThread?(threadId: string): Promise<void>;
  /** On a computer: reads a project's folder for its page in the cloud. */
  read?(peer: DelegationPeer, input: DelegateRequest<"delegate.read">): Promise<{ status: number; body: string }>;
  /** Names of files the folder goes without. */
  leftOut?(projectId: string): Promise<string>;
  /** On main: a computer's list of what its owner allows. Answers with those taken away on the web. */
  grants?(nodeId: string, ownerUserId: string | null, list: DelegateRequest<"delegate.grants">): Promise<string[]>;
  /** On a computer: its owner took one away on the web. */
  revokeGrant?(grantId: string): Promise<void>;
  audit(action: string, row: Pick<HostRow, "id" | "title" | "projectId" | "ownerUserId" | "peerName" | "peerNodeId">, details?: Record<string, unknown>): void;
  onChange?(row: HostRow): void;
  onError(error: unknown): void;
  now?: () => number;
}

const PREAMBLE = [
  "You are working for an agent on another machine, which sent you one task. Your final reply is returned to it.",
  "You cannot see its conversation; everything you need is below. Work in this folder, which is a copy made for the task: the changes you leave in it are sent back.",
  `If you cannot go on without an answer, call ucch_message with sessionId "${DELEGATION_PARENT}" and your question, then end your turn: the answer arrives as your next message.`,
  "Finish with a concise report of what you did and found.",
].join(" ");

/** The most of the events' text one answer carries: a link message stays small, and one big event still goes alone. */
const FOLLOW_BYTES = 1024 * 1024;
const FOLLOW_EVENTS = 500;
/** News is given a moment to gather, so a stream of text is not an answer per word. */
const GATHER_MS = 60;
/** Kept this long when the other side never says it has the result. */
const FORGOTTEN_MS = 30 * 24 * 60 * 60_000;
/** Offers are taken one after another: two at once would both fit under a grant that allows one. */
const OFFERS = "offers";
const NOBODY = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };

export class DelegationHost {
  /** The level each hosted session is held to: asked on every tool call, so kept here. */
  readonly #access = new Map<string, DelegationAccess>();
  readonly #locks = new Map<string, Promise<unknown>>();
  readonly #watched = new Map<string, () => void>();
  readonly #live = new Map<string, DomainEvent[]>();
  readonly #waiting = new Map<string, Set<() => void>>();
  #timer: ReturnType<typeof setInterval> | null = null;
  #closed = false;

  readonly #arrivals: Arrivals;

  constructor(private readonly deps: HostDeps) {
    const { db, store, records, projectGit, workspaceRoot, onError } = deps;
    this.#arrivals = new Arrivals({
      db,
      store,
      records,
      projectGit,
      workspaceRoot,
      update: (id, patch, from) => this.#update(id, patch, from),
      session: async (row) => (await this.#sessionOf(row.id)) ?? this.#makeSession(row),
      arrived: (row, part) => this.arrived(row, part),
      dropFiles: (id) => this.#dropFiles(id),
      apart: (hash, on) => deps.apart?.(hash, on),
      page: async (threadId) => (await deps.page?.(threadId)) ?? null,
      removeThread: async (threadId) => {
        if (deps.removeThread) await deps.removeThread(threadId);
        else await db.delete(threads).where(eq(threads.id, threadId));
      },
      onError,
      closed: () => this.#closed,
    });
  }

  #now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** The mode a hosted session's questions are judged under, whatever the account here allows; null for any other session. */
  modeOf(threadId: string): AgentPermissionMode | null {
    const access = this.#access.get(threadId);
    return access ? modeOfAccess(access) : null;
  }

  /** Whether a session is another machine's work. */
  hosts(threadId: string): boolean {
    return this.#access.has(threadId);
  }

  /** What a link serves for one peer. */
  handlers(peer: () => Promise<DelegationPeer | { error: string }>): Partial<Record<DelegateMethod, (params: never) => Promise<unknown>>> {
    return Object.fromEntries((Object.keys(DELEGATE_METHODS) as DelegateMethod[]).map((method) => [method, async (params: never) => this.call(await known(peer), method, params)]));
  }

  async call<M extends DelegateMethod>(peer: DelegationPeer, method: M, input: DelegateParams<M>): Promise<DelegateAnswer<M>> {
    const params = DELEGATE_METHODS[method].params.parse(input) as never;
    return (await this.#serve[method](peer, params)) as DelegateAnswer<M>;
  }

  readonly #serve: { [M in DelegateMethod]: (peer: DelegationPeer, params: DelegateRequest<M>) => Promise<DelegateAnswer<M>> } = {
    "delegate.offer": (peer, p) => this.#lock(p.id, () => this.#lock(OFFERS, () => this.#offer(peer, p))),
    "delegate.put": (peer, p) => this.#lock(p.id, () => this.#put(peer, p)),
    "delegate.start": (peer, p) => this.#lock(p.id, () => this.#start(peer, p)),
    "delegate.follow": (peer, p) => this.#follow(peer, p),
    "delegate.send": (peer, p) => this.#lock(p.id, () => this.#send(peer, p)),
    "delegate.answer": (peer, p) => this.#lock(p.id, () => this.#answer(peer, p)),
    "delegate.cancel": (peer, p) => this.#lock(p.id, () => this.#cancel(peer, p)),
    "delegate.fetch": (peer, p) => this.#fetch(peer, p),
    "delegate.ack": (peer, p) => this.#lock(p.id, () => this.#ack(peer, p)),
    "delegate.grants": async (peer, p) => {
      if (!this.deps.grants || !peer.nodeId) throw new NodeCallError("EUNSUPPORTED", "only main keeps that list");
      return { revoked: await this.deps.grants(peer.nodeId, peer.ownerUserId, p) };
    },
    "delegate.revoke": async (peer, p) => {
      if (!this.deps.revokeGrant || peer.nodeId) throw new NodeCallError("EUNSUPPORTED", "nothing to take away here");
      await this.deps.revokeGrant(p.grantId);
      return { ok: true };
    },
    "delegate.read": async (peer, p) => {
      if (!this.deps.read || peer.nodeId) throw new NodeCallError("EUNSUPPORTED", "no folder to read here");
      return this.deps.read(peer, p);
    },
    "delegate.commit": (peer, p) => this.#lock(p.id, () => this.#commit(peer, p)),
  };

  /** One call at a time for each delegation: two at once would both make a session. */
  #lock<T>(id: string, work: () => Promise<T>): Promise<T> {
    const next = (this.#locks.get(id) ?? Promise.resolve()).then(work, work);
    this.#locks.set(id, next);
    void next.catch(() => {}).finally(() => this.#locks.get(id) === next && this.#locks.delete(id));
    return next;
  }

  async #mine(peer: DelegationPeer, id: string): Promise<HostRow> {
    const row = await this.deps.records.get(id);
    // Another device's is as unknown to this one as none at all.
    if (!row || row.peerNodeId !== peer.nodeId) throw new NodeCallError("ENOENT", "this machine knows nothing of that task");
    // Its session was deleted here: there is nothing left to follow.
    if (!row.threadId && (row.state === "running" || row.state === "waiting_answer")) return (await this.#update(id, { state: "failed", reason: "not_found", error: "its session was deleted on that machine" })) ?? row;
    return row;
  }

  #status(row: HostRow) {
    return { state: row.state, access: row.access, message: row.error, reason: row.reason, threadId: row.threadId, hash: row.remoteHash, server: row.data.serverName ?? null, path: row.data.path ?? null };
  }

  async #update(id: string, patch: Parameters<DelegationStore<"host">["update"]>[1], from?: Parameters<DelegationStore<"host">["update"]>[2]): Promise<HostRow | null> {
    const row = await this.deps.records.update(id, patch, from);
    if (row) {
      this.#poke(id);
      this.deps.onChange?.(row);
    }
    return row;
  }

  #poke(id: string): void {
    for (const wake of [...(this.#waiting.get(id) ?? [])]) wake();
  }

  #principal(row: { ownerUserId: string | null }): Principal {
    if (!row.ownerUserId) throw new Error("the account this work belongs to is gone");
    return { userId: row.ownerUserId, sessionId: "delegation", scopes: ["exec"], internal: true };
  }

  part(id: string, name: string): string {
    return join(this.deps.spoolDir, "in", `${id}.${name}`);
  }

  #resultFile(id: string): string {
    return join(this.deps.spoolDir, "result", `${id}.bundle`);
  }

  // -- offer, put, start --------------------------------------------------------

  async #offer(peer: DelegationPeer, p: DelegateRequest<"delegate.offer">): Promise<DelegateAnswer<"delegate.offer">> {
    const refuse = (reason: DelegationReason, message: string, choices: string[] = []) => ({ state: "refused" as const, reason, message, choices });
    let row = await this.deps.records.get(p.id);
    if (row && row.peerNodeId !== peer.nodeId) throw new NodeCallError("ENOENT", "this machine knows nothing of that task");
    if (!row) {
      if (!this.deps.enabled()) return refuse("disabled", "this machine does not take work from others");
      const account = await this.deps.account(peer, p.ownerUserId);
      if ("error" in account) return refuse("denied", account.error);
      const place = p.kind === "place";
      if (place && peer.nodeId) return refuse("denied", "only a person's own computer has folders to work in");
      if (!place && (!p.sha || !p.deadlineAt)) throw new NodeCallError("EINVAL", "this work names no commit to start from");
      // The person's own folder is worked in: only the link they made names it, never a likeness.
      const project = await this.deps.findProject(account.userId, place ? { name: p.project.name, roots: [], ...(p.project.cloudProjectId ? { cloudProjectId: p.project.cloudProjectId } : {}) } : p.project);
      if ("reason" in project && place) return refuse("no_project", `${p.project.name} has no folder on that computer any more`);
      if ("reason" in project) return refuse(project.reason, project.message, project.choices);
      const allowed = await this.deps.permit({ userId: account.userId, projectId: project.id, kind: p.kind, asked: p.access, id: p.id });
      if (!allowed.ok) return refuse(allowed.reason, allowed.message);
      let server: { nodeId: string | null; name: string } | null = null;
      if (p.server) {
        const found = this.deps.server ? await this.deps.server(account.userId, project.id, p.server) : { error: "this machine has no other servers", choices: [] };
        if ("error" in found) return refuse("no_server", found.error, found.choices);
        server = found;
      }
      ({ row } = await this.deps.records.create({
        id: p.id,
        kind: p.kind,
        state: "requested",
        access: lowestAccess(p.access, allowed.access),
        title: p.title,
        projectId: project.id,
        ownerUserId: account.userId,
        peerNodeId: peer.nodeId,
        peerName: peer.name,
        baseSha: place ? null : p.sha!,
        deadlineAt: place ? null : new Date(Math.min(Date.parse(p.deadlineAt!), this.#now() + FORGOTTEN_MS)),
        data: {
          from: p.from,
          project: p.project,
          approveFromOrigin: allowed.approveFromOrigin,
          ...(place && p.ownBranch ? { ownBranch: true } : {}),
          ...(allowed.ask ? { ask: true } : {}),
          ...(allowed.grantId ? { grantId: allowed.grantId } : {}),
          ...(server ? { serverName: server.name, ...(server.nodeId ? { server: server.nodeId } : {}) } : {}),
        },
      }));
      this.deps.audit("delegation.offered", row, { kind: p.kind, access: row.access });
    }
    if (row.state === "requested" && p.bytes !== undefined) {
      const full = await this.deps.room(p.bytes);
      if (full) row = (await this.#update(p.id, { state: "refused", reason: "disk", error: full })) ?? row;
      else if (row.data.ask) {
        row = (await this.#update(p.id, { state: "waiting_consent", data: { bytes: p.bytes, consentUntil: new Date(this.#now() + DELEGATION_CONSENT_MS).toISOString() } })) ?? row;
        this.deps.ask?.(row);
      } else row = (await this.#update(p.id, { state: "sending", data: { bytes: p.bytes } })) ?? row;
    }
    const needs = row.state === "requested" || row.state === "waiting_consent" || row.state === "sending";
    const have = needs && row.kind !== "place" && row.projectId && !row.data.full ? await tipsOf(this.deps.projectGit.repo(row.projectId), inboxOf(this.deps.workspaceRoot, row.projectId)) : [];
    return { ...this.#status(row), have };
  }

  /** The person here said yes or no. False when it is no longer waiting for them. */
  async decide(id: string, allow: boolean): Promise<boolean> {
    return this.#lock(id, async () => {
      const row = await this.#update(id, allow ? { state: "sending" } : { state: "refused", reason: "denied", error: "the person at that computer said no" }, { from: ["waiting_consent"] });
      if (row) this.deps.audit(allow ? "delegation.accepted" : "delegation.refused", row);
      return row !== null;
    });
  }

  async #put(peer: DelegationPeer, p: DelegateRequest<"delegate.put">): Promise<DelegateAnswer<"delegate.put">> {
    const row = await this.#mine(peer, p.id);
    if (row.state !== "sending") throw new NodeCallError("EINVAL", `this task is not waiting for files (${row.state})`);
    if (p.part !== "commits" && row.kind !== "move") throw new NodeCallError("EINVAL", "only a session that moves has more than commits");
    if (p.part === "events" && p.total > DELEGATION_MAX_EVENTS_BYTES) throw new NodeCallError("EFULL", "its conversation is too long to move");
    if (row.data.move?.begun) return { received: p.total };
    const parts = row.data.parts ?? {};
    const had = parts[p.part];
    if (had?.total !== p.total || had.sha256 !== p.sha256) {
      const full = await this.deps.room(p.total);
      if (full) throw new NodeCallError("EFULL", full);
      await this.deps.records.update(p.id, { data: { parts: { ...parts, [p.part]: { total: p.total, sha256: p.sha256 } } } });
    }
    return { received: await new Upload(this.part(p.id, p.part)).write({ offset: p.offset, total: p.total, sha256: p.sha256, data: Buffer.from(p.data, "base64") }) };
  }

  /** A part that is all here, or null when none was announced. */
  async arrived(row: HostRow, part: "commits" | "events" | "files"): Promise<string | null> {
    const announced = row.data.parts?.[part];
    if (!announced) return null;
    const file = await new Upload(this.part(row.id, part)).done(announced.total, announced.sha256);
    if (!file) throw new NodeCallError("EINVAL", "not everything has arrived yet");
    return file;
  }

  async #start(peer: DelegationPeer, p: DelegateRequest<"delegate.start">): Promise<DelegateAnswer<"delegate.start">> {
    let row = await this.#mine(peer, p.id);
    if (row.state !== "sending") {
      if (row.state === "requested" || row.state === "waiting_consent") throw new NodeCallError("EINVAL", `this task may not start yet (${row.state})`);
      return this.#status(row);
    }
    if (row.kind === "place") return this.#startPlace(row, p);
    if (!p.sha || row.baseSha !== p.sha) throw new NodeCallError("EINVAL", "this task was offered from another commit");
    if ((row.kind === "move") !== Boolean(p.move)) throw new NodeCallError("EINVAL", "a session that moves, and only that, comes with its history");
    if (row.data.move?.begun) return this.#status(row);
    const file = await this.arrived(row, "commits");
    try {
      await mkdir(this.deps.spoolDir, { recursive: true, mode: 0o700 });
      await receive({ workspaceRoot: this.deps.workspaceRoot, projectId: row.projectId!, id: row.id, file, sha: p.sha });
    } catch (error) {
      if (!(error instanceof MissingCommits)) throw error;
      await new Upload(this.part(row.id, "commits")).drop();
      if (!row.data.full) {
        row = (await this.#update(row.id, { data: { full: true, parts: null } })) ?? row;
        return { ...this.#status(row), resend: true };
      }
      return this.#status((await this.#update(row.id, { state: "failed", reason: "error", error: `its commits could not be read: ${error.message}` })) ?? row);
    }

    if (p.move) return this.#status(await this.#receiveMove(row, p.move));

    return this.#open(row, p, await this.#sessionOf(row.id) ?? (await this.#makeSession(row)));
  }

  /** A session in the project's own folder: a new one, or one that is there already. */
  async #startPlace(row: HostRow, p: DelegateRequest<"delegate.start">): Promise<DelegateAnswer<"delegate.start">> {
    if (!p.adopt) return this.#open(row, p, (await this.#sessionOf(row.id)) ?? (await this.#makeSession(row)));
    const [thread] = await this.deps.db.select().from(threads).where(eq(threads.id, p.adopt)).limit(1);
    if (!thread || thread.projectId !== row.projectId || thread.parentThreadId || thread.sealedBy) {
      return this.#status((await this.#update(row.id, { state: "failed", reason: "not_found", error: "that session is no longer on that computer" })) ?? row);
    }
    const before = await this.deps.records.ofThread(thread.id);
    // The cloud had it under another record, which is about to end: asked again in a moment.
    if (before && before.id !== row.id && !isFinalDelegation(before.state) && before.state !== "returning") throw new NodeCallError("EBUSY", "that session is still being let go");
    return this.#open(row, p, { threadId: thread.id, hash: thread.hash, branch: thread.branch ?? "" });
  }

  async #open(row: HostRow, p: DelegateRequest<"delegate.start">, made: { threadId: string; hash: string; branch: string } | { error: string }): Promise<DelegateAnswer<"delegate.start">> {
    if ("error" in made) return this.#status((await this.#update(row.id, { state: "failed", reason: "error", error: made.error })) ?? row);
    this.#access.set(made.threadId, row.access);
    row =
      (await this.#update(row.id, {
        state: "running",
        threadId: made.threadId,
        remoteHash: made.hash,
        data: {
          startedAt: new Date(this.#now()).toISOString(),
          // What is in the person's own folder is never packed or taken back.
          ...(row.kind === "place" ? {} : { branch: made.branch }),
          messages: [row.id],
          queue: p.adopt ? [] : [{ messageId: row.id, text: p.task, first: true, ...(p.model ? { model: p.model } : {}), ...(p.provider ? { provider: p.provider } : {}) }],
        },
      })) ?? row;
    this.deps.audit("delegation.started", row, { access: row.access });
    void new Upload(this.part(row.id, "commits")).drop().catch(this.deps.onError);
    this.#watch(row);
    this.#pumpSoon(row.id);
    return this.#status(row);
  }

  // -- a session that moves here (D8) ----------------------------------------------

  /** Everything is here: the copy is made while the other side waits for `prepared`. */
  async #receiveMove(row: HostRow, move: HostMove): Promise<HostRow> {
    // Whether all of it arrived is said now, while it can still be sent.
    for (const part of ["events", "files"] as const) await this.arrived(row, part);
    const begun = (await this.#update(row.id, { data: { startedAt: new Date(this.#now()).toISOString(), move: { head: move.head, start: move.start, ...(move.copy ? { copy: true } : {}), begun: true } } })) ?? row;
    this.#prepareSoon(row.id);
    return begun;
  }

  #prepareSoon(id: string): void {
    void this.#lock(id, () => this.#arrivals.prepare(id)).catch(this.deps.onError);
  }

  /** The other side's last word on a move. What is answered is stored already. */
  async #commit(peer: DelegationPeer, p: DelegateRequest<"delegate.commit">): Promise<DelegateAnswer<"delegate.commit">> {
    const row = await this.#mine(peer, p.id);
    if (row.kind !== "move") throw new NodeCallError("EINVAL", "only a session that moves is taken over");
    if (p.decision === "abort") return this.#status(await this.#stop(row, { state: "cancelled" }));
    if (row.state !== "prepared") {
      if (!isFinalDelegation(row.state)) throw new NodeCallError("EINVAL", `the copy is not ready yet (${row.state})`);
      return this.#status(row);
    }
    const active = await this.#arrivals.activate(row);
    this.#poke(p.id);
    this.deps.onChange?.(active);
    if (active.state === "active") this.deps.audit("delegation.moved_here", active);
    return this.#status(active);
  }

  /**
   * A new session from one here whose move was never confirmed ("Make a copy
   * here"). It is made as an arriving one is, from files already on this disk.
   */
  async copyHere(input: { id: string; userId: string; projectId: string; title: string; from: string; sha: string; move: { head: string; start: string }; parts: { part: "commits" | "events" | "files"; file: string; bundle: Bundle }[] }): Promise<{ threadId: string; hash: string } | { error: string }> {
    const { id, userId, projectId, title, from, sha } = input;
    return this.#lock(id, async () => {
      const parts: HostData["parts"] = {};
      for (const { part, file, bundle } of input.parts) {
        await new Upload(this.part(id, part)).adopt(file, bundle.sha256);
        parts[part] = { total: bundle.bytes, sha256: bundle.sha256 };
      }
      const { row } = await this.deps.records.create({
        id, kind: "move", state: "sending", access: "strict", title, projectId, ownerUserId: userId, peerNodeId: null, peerName: from, baseSha: sha,
        deadlineAt: new Date(this.#now() + DELEGATION_KEEP_MS), data: { from, parts },
      });
      try {
        await receive({ workspaceRoot: this.deps.workspaceRoot, projectId, id, file: await this.arrived(row, "commits"), sha });
        await this.deps.records.update(id, { data: { move: { ...input.move, copy: true, begun: true } } });
      } catch (error) {
        await this.#arrivals.drop(row, { state: "failed", reason: "error", error: error instanceof Error ? error.message : String(error) });
      }
      await this.#arrivals.prepare(id);
      const made = await this.deps.records.get(id);
      return made?.state === "active" && made.threadId && made.remoteHash ? { threadId: made.threadId, hash: made.remoteHash } : { error: made?.error ?? "the copy could not be made" };
    });
  }

  /** The session a delegation already has: made, though the server stopped before it was written down. */
  async #sessionOf(id: string): Promise<{ threadId: string; hash: string; branch: string } | null> {
    const [row] = await this.deps.db
      .select({ threadId: threads.id, hash: threads.hash, branch: threads.branch })
      .from(eventLog)
      .innerJoin(threads, eq(threads.id, eventLog.threadId))
      .where(and(eq(eventLog.type, "thread.created"), sql`${eventLog.payload} ->> 'delegationId' = ${id}`))
      .limit(1);
    return row ? { ...row, branch: row.branch ?? "" } : null;
  }

  async #makeSession(row: HostRow): Promise<{ threadId: string; hash: string; branch: string } | { error: string }> {
    const created = await this.deps.dispatch(this.#principal(row), {
      type: "thread.create",
      projectId: row.projectId!,
      title: row.title || (row.kind === "move" ? "Session from another machine" : "Task from another machine"),
      delegationId: row.id,
      ...(row.kind === "place" ? { place: true as const, ...(await this.#ownBase(row)) } : {}),
      ...(row.kind === "move" ? { arriving: true as const } : row.access === "readOnly" ? { readOnly: true as const } : {}),
      ...(row.data.server ? { serverNodeId: row.data.server } : {}),
    });
    if (!created.ok) return { error: `its session could not be made: ${created.message}` };
    const event = created.events.find((stored) => stored.event.type === "thread.created")?.event;
    if (event?.type !== "thread.created" || !event.hash) return { error: "its session could not be made" };
    return { threadId: event.threadId, hash: event.hash, branch: event.branch ?? "" };
  }

  /** A branch to fork from, when the person's sessions have their own and the folder has a commit. */
  async #ownBase(row: HostRow): Promise<{ baseBranch?: string }> {
    if (!row.data.ownBranch) return {};
    const [project] = await this.deps.db.select({ branch: projects.defaultBranch }).from(projects).where(eq(projects.id, row.projectId!)).limit(1);
    const has = project && (await this.deps.projectGit.commitOf(row.projectId!, project.branch).catch(() => null));
    return has ? { baseBranch: project.branch } : {};
  }

  /** For `WorktreeReactor`: where the session's folder is cloned from. */
  async received(id: string, hash: string): Promise<{ from: string; sha: string } | null> {
    const row = await this.deps.records.get(id);
    if (!row?.projectId || !row.baseSha) return null;
    this.deps.apart?.(hash, true);
    return receivedAt(this.deps.workspaceRoot, row.projectId, row.baseSha);
  }

  // -- the session's messages -----------------------------------------------------

  #pumpSoon(id: string): void {
    void this.#pump(id).catch(this.deps.onError);
  }

  /** Sends the next waiting message when the session can take one. Called whenever that may have changed. */
  async #pump(id: string): Promise<void> {
    await this.#lock(id, async () => {
      const row = await this.deps.records.get(id);
      const next = row?.data.queue?.[0];
      if (!row?.threadId || !next || this.#closed || !["running", "waiting_answer"].includes(row.state) || row.data.stopping) return;
      const [thread] = await this.deps.db.select({ status: threads.status, tree: threads.worktreeState, provider: threads.provider }).from(threads).where(eq(threads.id, row.threadId)).limit(1);
      // The folder's own event, or the turn's end, calls this again.
      if (!thread || thread.tree === "creating" || (thread.status !== "idle" && thread.status !== "error")) return;
      let text = next.text;
      let provider = next.provider as ProviderId | undefined;
      let model = next.model;
      if (next.first) {
        const task = row.kind === "task";
        const route = await this.deps.route(row.ownerUserId!, { model: next.model, provider: next.provider, description: row.title, task: next.text });
        if ("error" in route) return this.#end(row, "failed", route.error);
        ({ provider } = route);
        model = route.model ?? undefined;
        const without = await this.deps.leftOut?.(row.projectId!).catch(() => "");
        if (task) text = [PREAMBLE, ...(without ? [without] : []), `<task>\n${next.text.trim()}\n</task>`].join("\n\n");
      }
      const sent = await this.deps.dispatch(this.#principal(row), { type: "thread.send", threadId: row.threadId, text, ...(provider && !thread.provider ? { provider } : {}), ...(model ? { model } : {}) });
      if (!sent.ok) {
        if (sent.code === "conflict") return; // A turn got in first: its end calls this again.
        return this.#end(row, "failed", `it could not start: ${sent.message}`);
      }
      await this.#update(id, { state: "running", data: { queue: row.data.queue!.slice(1), question: null } });
    });
  }

  async #send(peer: DelegationPeer, p: DelegateRequest<"delegate.send">): Promise<DelegateAnswer<"delegate.send">> {
    const row = await this.#mine(peer, p.id);
    if (row.data.messages?.includes(p.messageId) || isFinalDelegation(row.state) || row.state === "returning") return this.#status(row);
    if (!row.threadId) throw new NodeCallError("EINVAL", "the session has not started yet");
    return this.#status(await this.#enqueue(row, p.messageId, p.text, { ...(p.model ? { model: p.model } : {}) }));
  }

  async #enqueue(row: HostRow, messageId: string, text: string, how: { model?: string } = {}): Promise<HostRow> {
    const updated =
      (await this.#update(row.id, {
        data: { messages: [...(row.data.messages ?? []).slice(-200), messageId], queue: [...(row.data.queue ?? []), { messageId, text, ...how }] },
      })) ?? row;
    this.#pumpSoon(row.id);
    return updated;
  }

  /** A hosted agent's question (`ucch_message` to "parent"). It is answered after its turn. */
  async question(threadId: string, messageId: string, text: string): Promise<{ text: string } | { error: string }> {
    const found = await this.deps.records.ofThread(threadId);
    if (!found) return { error: "this session does not work for another machine" };
    return this.#lock(found.id, async () => {
      const row = await this.deps.records.get(found.id);
      if (!row || (row.state !== "running" && row.state !== "waiting_answer")) return { error: "the task is over" };
      if (row.kind !== "task") return { error: "a person follows this session: ask in your reply" };
      if (row.data.question) return { error: "one question is still open. End your turn and wait for its answer" };
      await this.#update(row.id, { state: "waiting_answer", data: { question: { id: messageId, text } } });
      return { text: "Your question was sent. End your turn now: the answer arrives as your next message." };
    });
  }

  async #answer(peer: DelegationPeer, p: DelegateRequest<"delegate.answer">): Promise<DelegateAnswer<"delegate.answer">> {
    const row = await this.#mine(peer, p.id);
    if (p.kind === "question") {
      // Answered already, or a question that is not open: nothing to do twice.
      if (row.data.question?.id !== p.questionId || row.data.messages?.includes(p.questionId)) return this.#status(row);
      const updated = await this.#enqueue(row, p.questionId, `The agent that sent you the task answers:\n${p.text}`);
      return this.#status(updated);
    }
    if (!row.threadId || row.state === "returning" || isFinalDelegation(row.state)) return this.#status(row);
    if (p.kind === "permission") {
      if (row.data.approveFromOrigin === false) throw new NodeCallError("EACCES", "permission requests are answered on that computer");
      // Once only, whatever was asked for: another machine never raises the level.
      await this.deps.dispatch(this.#principal(row), { type: "thread.permission_reply", threadId: row.threadId, requestId: p.requestId, behavior: p.behavior, ...(p.message ? { message: p.message } : {}) });
    } else if (p.optionId) {
      await this.deps.dispatch(this.#principal(row), { type: "thread.choice_reply", threadId: row.threadId, requestId: p.requestId, optionId: p.optionId });
    }
    return this.#status(row);
  }

  // -- following ------------------------------------------------------------------

  async #follow(peer: DelegationPeer, p: DelegateRequest<"delegate.follow">): Promise<DelegateAnswer<"delegate.follow">> {
    const until = this.#now() + Math.min(p.waitMs, DELEGATION_FOLLOW_MS);
    const first = await this.#mine(peer, p.id);
    let row = first;
    let wake!: () => void;
    let woken = new Promise<void>((resolve) => { wake = resolve; });
    const listeners = this.#waiting.get(p.id) ?? new Set();
    this.#waiting.set(p.id, listeners);
    const listener = () => wake();
    listeners.add(listener);
    try {
      for (;;) {
        const page = await this.#page(row, p.cursor);
        const live = this.#live.get(p.id) ?? [];
        const left = until - this.#now();
        const news = page.events.length > 0 || page.cursor !== p.cursor || live.length > 0 || row.state !== (p.known ?? first.state);
        if (news || left <= 0 || this.#closed || isFinalDelegation(row.state) || row.state === "returning") {
          this.#live.delete(p.id);
          return {
            ...this.#status(row),
            ...page,
            live: page.more ? [] : live,
            question: row.data.question && !row.data.messages?.includes(row.data.question.id) ? row.data.question : null,
            approveFromOrigin: row.data.approveFromOrigin !== false,
            // Only once everything before it has been taken.
            result: page.more ? null : (row.data.result ?? null),
          };
        }
        await Promise.race([woken, new Promise((resolve) => setTimeout(resolve, left).unref())]);
        woken = new Promise<void>((resolve) => { wake = resolve; });
        await new Promise((resolve) => setTimeout(resolve, Math.min(GATHER_MS, Math.max(0, until - this.#now()))));
        row = await this.#mine(peer, p.id);
      }
    } finally {
      listeners.delete(listener);
      if (listeners.size === 0) this.#waiting.delete(p.id);
    }
  }

  /** The session's events after `cursor`, oldest first, in the log's own numbers. */
  async #page(row: HostRow, cursor: number): Promise<{ events: { seq: number; event: unknown }[]; cursor: number; more: boolean }> {
    // A session that moves brings its conversation; there is none to send back.
    if (!row.threadId || row.kind === "move") return { events: [], cursor, more: false };
    const rows = await this.deps.db
      .select({ seq: eventLog.seq, type: eventLog.type, payload: eventLog.payload, bytes: sql<number>`octet_length(${eventLog.payload}::text)::int` })
      .from(eventLog)
      .where(and(eq(eventLog.threadId, row.threadId), gt(eventLog.seq, cursor)))
      .orderBy(asc(eventLog.seq))
      .limit(FOLLOW_EVENTS);
    const events: { seq: number; event: unknown }[] = [];
    let bytes = 0;
    let at = cursor;
    for (const stored of rows) {
      if (isCopied(stored.type)) {
        if (events.length && bytes + stored.bytes > FOLLOW_BYTES) return { events, cursor: at, more: true };
        events.push({ seq: stored.seq, event: stored.payload });
        bytes += stored.bytes;
      }
      at = stored.seq;
    }
    return { events, cursor: at, more: rows.length === FOLLOW_EVENTS };
  }

  /** Listens to a hosted session for as long as it is open: for its text, and for its end. */
  #watch(row: HostRow): void {
    if (!row.threadId || this.#watched.has(row.id)) return;
    const { id, threadId } = row;
    const stop = this.deps.bus.subscribe({ name: "thread", threadId }, ({ event }) => {
      if (isCopied(event.type)) {
        const live = this.#live.get(id) ?? [];
        // What was streamed is in the event that follows it.
        if (!isTransient(event.type)) this.#live.delete(id);
        else if (live.length < 1_000) this.#live.set(id, [...live, event]);
        this.#poke(id);
      }
      switch (event.type) {
        case "thread.worktree_ready":
          this.#pumpSoon(id);
          break;
        case "thread.worktree_failed":
          this.#settle(id, "failed", `its folder could not be made: ${event.error}`, true);
          break;
        case "agent.turn_completed":
          // Stopped for resources, or by a restart: it goes on by itself.
          if (event.stopReason === "paused" || event.stopReason === "interrupted") break;
          this.#settle(id, event.stopReason === "cancelled" ? "aborted" : "completed", event.stopReason === "cancelled" ? "Stopped." : null);
          break;
        case "agent.turn_failed":
          // Tried again by itself; or at a limit, where a person picks how it goes on.
          if (!event.willRetry && !event.limit) this.#settle(id, "failed", event.error);
          break;
        case "turn.dequeued":
          if (event.reason === "cancelled") this.#settle(id, "aborted", "Stopped.");
          else if (event.reason === "error") this.#settle(id, "failed", "its turn could not start");
          break;
        case "thread.resume_cancelled":
          if (event.error) this.#settle(id, "failed", `it could not go on: ${event.error}`);
          break;
        case "thread.compaction_finished":
          this.#pumpSoon(id);
          break;
      }
    });
    this.#watched.set(id, stop);
  }

  #unwatch(id: string): void {
    this.#watched.get(id)?.();
    this.#watched.delete(id);
  }

  /** A turn is over: the task is too, unless something still waits for the session. */
  #settle(id: string, status: DelegationResult["status"], text: string | null, hopeless = false): void {
    void this.#lock(id, async () => {
      const row = await this.deps.records.get(id);
      if (!row || this.#closed || isFinalDelegation(row.state) || row.state === "returning") return;
      if (row.data.stopping) return this.#end(row, stoppedAs(row), stopped(row));
      // Another message waits: an answer, or a person's next one.
      if (row.data.queue?.length && status !== "failed") return void this.#pumpSoon(id);
      // A person's session is over when they say so, not when a turn is.
      if (row.kind !== "task" && !hopeless) return this.#poke(id);
      if (row.data.question && status === "completed") return this.#poke(id);
      return this.#end(row, status, text);
    }).catch(this.deps.onError);
  }

  // -- the end --------------------------------------------------------------------

  /** What the session last said, and what it cost, from its log: a restart loses nothing of it. */
  async #account(threadId: string): Promise<{ text: string; usage: typeof NOBODY; costUsd: number; toolCalls: number }> {
    let text = "";
    const usage = { ...NOBODY };
    let costUsd = 0;
    let toolCalls = 0;
    for (const { event } of await this.deps.store.threadHistory(threadId)) {
      if (event.type === "turn.started") text = "";
      else if (event.type === "agent.tool_use") {
        text = "";
        toolCalls += 1;
      } else if (event.type === "agent.message") text = [text, messageText(event.content) ?? ""].filter(Boolean).join("\n\n");
      else if (event.type === "agent.turn_completed" || event.type === "agent.turn_failed") {
        costUsd += event.costUsd ?? 0;
        for (const key of Object.keys(usage) as (keyof typeof usage)[]) usage[key] += event.usage?.[key] ?? 0;
      }
    }
    return { text: text.trim(), usage, costUsd, toolCalls };
  }

  /** Seals the work and has the result ready to be asked for. Under the delegation's lock. */
  async #end(row: HostRow, status: DelegationResult["status"], said: string | null): Promise<void> {
    const { id } = row;
    this.#unwatch(id);
    const spent = row.threadId ? await this.#account(row.threadId) : { text: "", usage: NOBODY, costUsd: 0, toolCalls: 0 };
    let commits: Pick<DelegationResult, "sha" | "base" | "files" | "moreFiles" | "bundle"> = { sha: null, base: null, files: [], moreFiles: 0, bundle: null };
    let trouble = "";
    if (row.threadId && row.projectId && row.data.branch) {
      const [thread] = await this.deps.db.select({ hash: threads.hash, tree: threads.worktreeState }).from(threads).where(eq(threads.id, row.threadId)).limit(1);
      if (thread?.tree === "ready") {
        try {
          const { base, head, files } = await this.deps.projectGit.sealReceived(row.projectId, thread.hash, row.data.branch, `Task: ${row.title}`);
          const bundle = head === base ? null : await bundleOf({ repo: this.#treeOf(row.projectId, thread.hash), sha: head, have: [base], file: this.#resultFile(id) });
          commits = { sha: head, base, files: files.slice(0, 50).map((f) => f.slice(0, 4_096)), moreFiles: Math.max(0, files.length - 50), bundle };
        } catch (error) {
          this.deps.onError(error);
          trouble = `\n\nIts changes could not be packed: ${error instanceof Error ? error.message : String(error)}. They are kept there, in its session.`;
        }
      }
    }
    const text = status === "completed" ? spent.text || "It finished without a report." : [said ?? "It failed.", spent.text].filter(Boolean).join("\n\n");
    const result: DelegationResult = {
      status,
      text: text + trouble,
      ...commits,
      usage: spent.usage,
      costUsd: spent.costUsd,
      toolCalls: spent.toolCalls,
      durationMs: Math.max(0, this.#now() - Date.parse(row.data.startedAt ?? row.createdAt.toISOString())),
    };
    await this.#update(id, { state: "returning", resultSha: commits.sha, data: { result, queue: null, question: null } });
    this.deps.audit("delegation.finished", row, { status, files: commits.files.length + commits.moreFiles });
  }

  #treeOf(projectId: string, hash: string): string {
    return this.deps.projectGit.treeOf(projectId, hash);
  }

  async #cancel(peer: DelegationPeer, p: DelegateRequest<"delegate.cancel">): Promise<DelegateAnswer<"delegate.cancel">> {
    const row = await this.#mine(peer, p.id);
    if (p.scope === "turn") {
      if (row.threadId && !isFinalDelegation(row.state)) await this.deps.dispatch(this.#principal(row), { type: "thread.cancel", threadId: row.threadId });
      return this.#status(row);
    }
    return this.#status(await this.#stop(row, { state: "cancelled" }));
  }

  /** Under the lock. A task that has finished stays finished: its result is kept. */
  async #stop(row: HostRow, before: { state: "cancelled" | "expired" | "refused"; reason?: DelegationReason; error?: string }): Promise<HostRow> {
    if (isFinalDelegation(row.state) || row.state === "returning" || row.data.stopping) return row;
    if (row.kind === "move") {
      this.deps.audit("delegation.cancelled", row);
      return this.#arrivals.drop(row, before);
    }
    if (!row.threadId) {
      this.deps.audit("delegation.cancelled", row);
      void this.#dropFiles(row.id);
      return (await this.#update(row.id, before)) ?? row;
    }
    const updated = (await this.#update(row.id, { data: { stopping: true, ...(before.error ? { stopSaid: before.error } : {}), queue: null, question: null } })) ?? row;
    this.deps.audit("delegation.cancelled", row);
    const [thread] = await this.deps.db.select({ status: threads.status }).from(threads).where(eq(threads.id, row.threadId)).limit(1);
    if (thread && thread.status !== "idle" && thread.status !== "error") {
      await this.deps.dispatch(this.#principal(row), { type: "thread.cancel", threadId: row.threadId });
      return updated;
    }
    // Nothing runs, so nothing will say that it ended.
    await this.#end(updated, stoppedAs(updated), stopped(updated));
    return (await this.deps.records.get(row.id)) ?? updated;
  }

  async #fetch(peer: DelegationPeer, p: DelegateRequest<"delegate.fetch">): Promise<DelegateAnswer<"delegate.fetch">> {
    const row = await this.#mine(peer, p.id);
    const bundle = row.data.result?.bundle;
    if (!bundle) throw new NodeCallError("ENOENT", "that task has no changes to fetch");
    const data = await pieceOf(this.#resultFile(row.id), p.offset, DELEGATION_CHUNK);
    return { data: data.toString("base64"), total: bundle.bytes, sha256: bundle.sha256 };
  }

  async #ack(peer: DelegationPeer, p: DelegateRequest<"delegate.ack">): Promise<DelegateAnswer<"delegate.ack">> {
    const row = await this.#mine(peer, p.id);
    if (row.ackedAt || (row.state !== "returning" && !isFinalDelegation(row.state))) return this.#status(row);
    const status = row.data.result?.status;
    const state = status === "aborted" ? "cancelled" : status === "failed" ? "failed" : "done";
    const acked = (await this.#update(p.id, { ackedAt: new Date(this.#now()), ...(row.state === "returning" ? { state } : {}) })) ?? row;
    void rmLocal(this.#resultFile(p.id), { force: true }).catch(this.deps.onError);
    return this.#status(acked);
  }

  /** The peer may no longer ask anything here: what runs for it is stopped. `null` is main itself. */
  async revoke(nodeId: string | null, match: (row: HostRow) => boolean = () => true): Promise<number> {
    let stopped = 0;
    for (const open of await this.deps.records.openOf(nodeId)) {
      if (!match(open)) continue;
      await this.#lock(open.id, async () => {
        const row = await this.deps.records.get(open.id);
        if (!row || isFinalDelegation(row.state)) return;
        stopped += 1;
        this.#unwatch(row.id);
        if (row.kind === "move") await this.#arrivals.drop(row, { state: "failed", reason: "revoked", error: "access was taken away" });
        else await this.#update(row.id, { state: "failed", reason: "revoked", error: "access was taken away" });
        if (row.threadId && row.kind !== "move") await this.deps.dispatch(this.#principal(row), { type: "thread.cancel", threadId: row.threadId });
        this.deps.audit("delegation.cancelled", row, { reason: "revoked" });
      }).catch(this.deps.onError);
    }
    return stopped;
  }

  /** A person here stops one, or all: the other side hears that it was stopped. */
  async stopHere(id?: string): Promise<void> {
    for (const open of await this.deps.records.open()) {
      if (id && open.id !== id) continue;
      await this.#lock(open.id, async () => {
        const row = await this.deps.records.get(open.id);
        if (row) await this.#stop(row, { state: "refused", reason: "denied", error: "the person at that computer stopped it" });
      }).catch(this.deps.onError);
    }
  }

  // -- a restart, and time --------------------------------------------------------

  /** At boot, before any turn: the levels the sessions here are held to, and where their folders are. */
  async load(): Promise<void> {
    for (const kept of await this.deps.records.withThread()) {
      // One that moved here is its owner's like any other.
      if (kept.kind !== "move") this.#access.set(kept.threadId, kept.access);
      // One in the person's own project is found like any other of theirs.
      if (kept.kind !== "place") this.deps.apart?.(kept.hash, true);
    }
  }

  /** Once the server is up: goes on with what a restart interrupted. */
  async resume(): Promise<void> {
    for (const row of await this.deps.records.open()) {
      try {
        if (row.state === "waiting_consent") this.deps.ask?.(row);
        if (row.kind === "move") {
          if (row.state === "sending" && row.data.move?.begun) this.#prepareSoon(row.id);
          else if (row.state === "prepared" && row.data.move?.copy) void this.#lock(row.id, async () => this.#arrivals.activate((await this.deps.records.get(row.id)) ?? row)).catch(this.deps.onError);
          continue;
        }
        if (!row.threadId || row.state === "returning") continue;
        this.#watch(row);
        await this.#catchUp(row);
      } catch (error) {
        this.deps.onError(error);
      }
    }
    this.#timer = setInterval(() => void this.sweep().catch(this.deps.onError), 30_000);
    this.#timer.unref?.();
  }

  /** What the session came to while nobody listened. */
  async #catchUp(row: HostRow): Promise<void> {
    const [thread] = await this.deps.db.select({ hash: threads.hash, status: threads.status, tree: threads.worktreeState, error: threads.worktreeError }).from(threads).where(eq(threads.id, row.threadId!)).limit(1);
    if (!thread) return void (await this.#lock(row.id, () => this.#update(row.id, { state: "failed", reason: "not_found", error: "its session was deleted" })));
    if (thread.tree === "creating") return this.#remake(row, thread.hash);
    if (thread.tree === "error") return this.#settle(row.id, "failed", `its folder could not be made: ${thread.error ?? "unknown error"}`, true);
    const history = (await this.deps.store.threadHistory(row.threadId!)).map(({ event }) => event);
    const last = history.findLast((event) => ["user.message", "agent.turn_completed", "agent.turn_failed", "turn.dequeued"].includes(event.type));
    const queue = row.data.queue ?? [];
    if (last?.type === "turn.dequeued" && last.reason === "restart") {
      // The message was taken, and its turn never opened: once more.
      const lost = history.findLast((event) => event.type === "user.message");
      if (lost?.type === "user.message" && !queue.length) await this.deps.records.update(row.id, { data: { queue: [{ messageId: row.id, text: lost.text }] } });
      return this.#pumpSoon(row.id);
    }
    // Sent, though the server stopped before it was crossed off.
    if (queue.length && history.findLast((event) => event.type === "user.message" && event.text.includes(queue[0]!.text.trim()))) {
      await this.deps.records.update(row.id, { data: { queue: queue.slice(1) } });
      if (thread.status !== "idle" && thread.status !== "error") return;
    }
    if (thread.status !== "idle" && thread.status !== "error") return;
    if (last?.type === "agent.turn_completed" && last.stopReason !== "interrupted" && last.stopReason !== "paused") {
      return this.#settle(row.id, last.stopReason === "cancelled" ? "aborted" : "completed", last.stopReason === "cancelled" ? "Stopped." : null);
    }
    if (last?.type === "agent.turn_failed" && !last.willRetry && !last.limit) return this.#settle(row.id, "failed", last.error);
    if (row.data.stopping) return this.#settle(row.id, "aborted", "Stopped.");
    this.#pumpSoon(row.id);
  }

  /** What was making its folder went with the last process: half a one is not a place to work, so it is made again. */
  async #remake(row: HostRow, hash: string): Promise<void> {
    const threadId = row.threadId!;
    const projectId = row.projectId!;
    let made: DomainEvent;
    try {
      const received = row.kind === "place" ? null : await this.received(row.id, hash);
      if (!received && row.kind !== "place") throw new Error("the commits it starts from are gone");
      const [thread] = await this.deps.db.select({ branch: threads.branch, base: threads.baseBranch }).from(threads).where(eq(threads.id, threadId)).limit(1);
      await rm(this.#treeOf(projectId, hash), { recursive: true, force: true });
      if (received) await this.deps.projectGit.cloneReceived(projectId, hash, thread!.branch!, thread!.base!, received);
      else await this.deps.projectGit.addWorktree(projectId, hash, thread!.branch!, thread!.base!);
      made = { type: "thread.worktree_ready", threadId };
    } catch (error) {
      made = { type: "thread.worktree_failed", threadId, error: error instanceof Error ? error.message : String(error) };
    }
    // Heard by `#watch`, like any folder's.
    await this.deps.store.append({ projectId, threadId }, [made], (tx) => applyProjection(tx, [made], null));
  }

  /** For tests, and a clean stop: what was begun has ended. */
  async idle(): Promise<void> {
    while (this.#locks.size) await Promise.allSettled([...this.#locks.values()]);
  }

  /** Requests nobody answered, tasks past their time, and folders nobody needs. */
  async sweep(): Promise<void> {
    const now = this.#now();
    for (const open of await this.deps.records.open()) {
      const consentOver = open.state === "waiting_consent" && Date.parse(open.data.consentUntil ?? "") <= now;
      const late = open.deadlineAt !== null && open.deadlineAt.getTime() <= now && open.state !== "returning";
      if (!consentOver && !late) continue;
      await this.#lock(open.id, async () => {
        const row = await this.deps.records.get(open.id);
        if (!row) return;
        if (consentOver && row.state === "waiting_consent") {
          await this.#update(row.id, { state: "expired", reason: "consent_timeout", error: "nobody at that computer answered the request" });
          this.deps.audit("delegation.expired", row);
        } else if (late) await this.#stop(row, { state: "expired", reason: "deadline", error: "it took too long" });
      }).catch(this.deps.onError);
    }
    for (const row of await this.deps.records.stale(new Date(now - DELEGATION_KEEP_MS), new Date(now - FORGOTTEN_MS))) await this.#clean(row).catch(this.deps.onError);
  }

  async #dropFiles(id: string): Promise<void> {
    await Promise.allSettled([...(["commits", "events", "files"] as const).map((part) => new Upload(this.part(id, part)).drop()), rmLocal(this.#resultFile(id), { force: true })]);
  }

  /** A finished task's folder goes, and its session is put away. One a person went on with is theirs to keep. */
  async #clean(row: HostRow): Promise<void> {
    if (row.kind === "move") {
      await this.#arrivals.clear(row);
      return this.deps.records.remove(row.id);
    }
    await this.#dropFiles(row.id);
    const [thread] = row.threadId ? await this.deps.db.select().from(threads).where(eq(threads.id, row.threadId)).limit(1) : [];
    const theirs = thread && (thread.lastActivityAt.getTime() > (row.finishedAt?.getTime() ?? 0) + 60_000 || !["idle", "error"].includes(thread.status));
    if (thread && !theirs && thread.worktreeState === "ready") {
      const tree = this.#treeOf(thread.projectId, thread.hash);
      await this.deps.projectGit.removeWorktree(thread.projectId, tree, null);
      await this.deps.db.update(threads).set({ worktreeState: "settled", settleState: "settled", settledAt: new Date(this.#now()) }).where(and(eq(threads.id, thread.id), inArray(threads.status, ["idle", "error"])));
      const archived: DomainEvent[] = [{ type: "thread.updated", threadId: thread.id, archived: true }];
      await this.deps.store.append({ projectId: thread.projectId, threadId: thread.id }, archived, (tx) => applyProjection(tx, archived, null));
    }
    if (thread && !theirs) {
      this.#access.delete(thread.id);
      this.deps.apart?.(thread.hash, false);
    }
    // One a person went on with keeps its record: its level still holds, and its folder is still found.
    if (!theirs) await this.deps.records.remove(row.id);
  }

  stop(): void {
    this.#closed = true;
    if (this.#timer) clearInterval(this.#timer);
    for (const id of [...this.#watched.keys()]) this.#unwatch(id);
    for (const id of [...this.#waiting.keys()]) this.#poke(id);
  }
}

/** A person who ends their own session wants its changes: it is finished, not cut off. */
const stoppedAs = (row: HostRow): DelegationResult["status"] => ((row.kind === "session" || row.kind === "place") && !row.data.stopSaid ? "completed" : "aborted");
const stopped = (row: HostRow) => (row.data.stopSaid ? `Stopped: ${row.data.stopSaid}.` : "Stopped.");

async function known(peer: () => Promise<DelegationPeer | { error: string }>): Promise<DelegationPeer> {
  const found = await peer();
  if ("error" in found) throw new NodeCallError("EACCES", found.error);
  return found;
}

export type { HostData };
