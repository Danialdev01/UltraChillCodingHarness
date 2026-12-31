import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, ne, notInArray, or } from "drizzle-orm";
import { projectDevices, projects, threads, users, type Database } from "@ucch/db";
import { LOCAL_NODE_ID, NODE_FEATURES, type Command, type ComputerHarness, type DelegateMethod, type DelegateRequest } from "@ucch/protocol";
import { NodeCallError, type Handlers } from "@ucch/node-link";
import type { Principal } from "../auth.js";
import type { EventBus } from "../bus.js";
import type { EngineResult } from "../engine.js";
import type { EventStore } from "../eventstore.js";
import { isSecretPath } from "../files.js";
import { git, snapshotCommit } from "../nodes/repo-transfer.js";
import type { NodeRegistry } from "../nodes/registry.js";
import type { NodeRow, NodeStore } from "../nodes/store.js";
import type { ProjectGit } from "../project-git.js";
import type { SubagentMachines } from "../subagents.js";
import { setSessionApart, treeFor } from "../trees.js";
import { DelegationClient, type Machine } from "./client.js";
import { DelegationHost, type DelegationPeer, type HostDeps } from "./host.js";
import { bundleOf, inboxOf, letGo, tipsOf } from "./git.js";
import { dropParts, MoveRefused, pack, partFile, type LeaveDeps } from "./leave.js";
import { ProjectFinder } from "./projects.js";
import type { ShellLink } from "./shell-link.js";
import { DeviceGrants, PublishedGrants } from "./grants.js";
import { DelegationStore, type HostRow, type OriginRow } from "./store.js";

/**
 * Both sides of delegated work in one server (plan17 D4): on main, whose
 * other ends are its people's desktops, and on a desktop, whose only other
 * end is main. What differs between the two is decided here; the sides
 * themselves are the same code.
 */

export interface ProjectHere {
  id: string;
  hash: string;
  name: string;
  path: string;
  repo: string | null;
  cloudProjectId: string | null;
  sessions: { id: string; hash: string; title: string; branch: string | null }[];
}

export interface DelegationServiceDeps {
  db: Database;
  store: EventStore;
  bus: Pick<EventBus, "subscribe">;
  dispatch(principal: Principal, command: Command): Promise<EngineResult>;
  projectGit: ProjectGit;
  workspaceRoot: string;
  spoolDir: string;
  /** Off: nothing new is started or taken; what runs is finished. */
  enabled: boolean;
  /** This machine's name, for the person at the other end. */
  self(): string;
  /** On main. */
  nodes?: { store: Pick<NodeStore, "getNode" | "listNodes" | "updateNode">; registry: Pick<NodeRegistry, "channel" | "has" | "isOnline"> };
  /** On a desktop. `owner`: the account main knows its owner by; null when it is signed out. */
  desktop?: { abilities(): Promise<string[]>; harnesses?(): Promise<ComputerHarness[]>; read?(input: DelegateRequest<"delegate.read">): Promise<{ status: number; body: string }>; link: ShellLink; owner(): string | null; userId: string; syncLinks?: string | undefined };
  ask?: HostDeps["ask"];
  server?: HostDeps["server"];
  room: HostDeps["room"];
  route: HostDeps["route"];
  audit: HostDeps["audit"];
  onChange?: HostDeps["onChange"];
  page?: HostDeps["page"];
  removeThread?: HostDeps["removeThread"];
  /** Sessions that move to the other side. */
  leave: LeaveDeps;
  notify(parentThreadId: string, childThreadId: string, text: string): Promise<void>;
  deliver(threadId: string): void;
  onPhase(phase: "start" | "run" | "return", seconds: number): void;
  onSession?(row: OriginRow): void;
  onError(error: unknown): void;
}

/** What a desktop calls main. */
const CLOUD = "the cloud server";
const HERE = new Set(["local", "here", "this computer"]);
const THE_CLOUD = new Set(["main", "cloud", "the cloud", CLOUD]);
const LISTED = 30;

export class DelegationService {
  readonly records: { origin: DelegationStore<"origin">; host: DelegationStore<"host"> };
  readonly finder: ProjectFinder;
  readonly host: DelegationHost;
  readonly client: DelegationClient;
  /** On a desktop: what its owner allows. */
  readonly grants: DeviceGrants | null;
  /** On main: what its people's computers say they allow. */
  readonly published: PublishedGrants | null;

  constructor(private readonly deps: DelegationServiceDeps) {
    const { db, store, projectGit, workspaceRoot, spoolDir, desktop, nodes, onError } = deps;
    this.records = { origin: new DelegationStore(db, "origin"), host: new DelegationStore(db, "host") };
    this.finder = new ProjectFinder({ db, workspaceRoot, native: Boolean(desktop), syncLinks: desktop?.syncLinks });
    this.published = nodes ? new PublishedGrants(db) : null;
    this.grants = desktop
      ? new DeviceGrants({
          db,
          records: this.records.host,
          ownerUserId: desktop.userId,
          stop: (ids) => this.host.revoke(null, (row) => ids.has(row.data.grantId ?? "")),
          onChange: () => void this.#publish().catch(onError),
        })
      : null;
    this.host = new DelegationHost({
      db,
      store,
      bus: deps.bus,
      records: this.records.host,
      dispatch: deps.dispatch,
      projectGit,
      workspaceRoot,
      spoolDir,
      enabled: () => deps.enabled,
      account: (peer, ownerUserId) => this.#account(peer, ownerUserId),
      findProject: (userId, wanted) => this.finder.find(userId, wanted),
      // On main the owner's own account is the limit; on their computer, what they allowed there.
      permit: async (input) => {
        if (!this.grants) return { ok: true, access: input.asked, ask: false, approveFromOrigin: true };
        // The app shows the cloud alone, so a session that came to stay here could not be opened.
        if (input.kind === "move") return { ok: false, reason: "denied", message: "sessions no longer move to a computer. Start one that runs on it instead" };
        return this.grants.permit(input);
      },
      ...(nodes
        ? {
            grants: async (nodeId: string, ownerUserId: string | null, list: DelegateRequest<"delegate.grants">) => {
              await nodes.store.updateNode(nodeId, { abilities: list.abilities, ...(list.harnesses ? { harnesses: list.harnesses } : {}) });
              return this.published!.take(nodeId, ownerUserId, list);
            },
          }
        : { revokeGrant: async (id: string) => void (await this.grants?.revoke([id])) }),
      ...(desktop?.read ? { read: async (_peer, input) => desktop.read!(input) } : {}),
      ...(deps.ask ? { ask: deps.ask } : {}),
      ...(deps.server ? { server: deps.server } : {}),
      room: deps.room,
      route: deps.route,
      ...(desktop ? { apart: (hash: string, on: boolean) => setSessionApart(workspaceRoot, hash, on) } : {}),
      leftOut: async (projectId) => {
        const { names, more } = await projectGit.ignoredIn(projectGit.repo(projectId));
        return names.length ? `Files git ignores were not copied: ${names.join(", ")}${more ? ` and ${more} more` : ""}. Install dependencies again if you need them. If the task needs a file that is missing, such as a .env, say which one instead of making it up.` : "";
      },
      audit: deps.audit,
      ...(deps.onChange ? { onChange: deps.onChange } : {}),
      ...(deps.page ? { page: deps.page } : {}),
      ...(deps.removeThread ? { removeThread: deps.removeThread } : {}),
      onError,
    });
    this.client = new DelegationClient({
      db,
      store,
      records: this.records.origin,
      dispatch: deps.dispatch,
      projectGit,
      spoolDir,
      self: deps.self,
      // A device checks whose request it is; main knows that from the link.
      ...(nodes ? { ownerUserId: (userId: string) => userId } : {}),
      link: (nodeId) => {
        if (desktop) return desktop.link.link();
        const channel = nodeId ? nodes?.registry.channel(nodeId) : null;
        return channel ? { call: (method, params, options) => channel.call(method, params as never, options) } : null;
      },
      gone: async (nodeId) => {
        if (desktop) return desktop.owner() === null;
        const node = nodeId ? await nodes?.store.getNode(nodeId) : null;
        return !node || node.status === "revoked";
      },
      describe: (projectId) => this.finder.describe(projectId),
      snapshot: async (projectId, tree, message) => ({ repo: await projectGit.repositoryOf(projectId, tree), sha: await snapshotCommit(tree, message) }),
      leave: deps.leave,
      notify: deps.notify,
      deliver: deps.deliver,
      ...(deps.onSession ? { onSession: deps.onSession } : {}),
      onPhase: deps.onPhase,
      onError,
    });
  }

  // -- as the side that runs the work -----------------------------------------------

  async #account(peer: DelegationPeer, ownerUserId: string | undefined): Promise<{ userId: string } | { error: string }> {
    const { desktop, db } = this.deps;
    if (desktop) {
      const owner = desktop.owner();
      return owner && owner === ownerUserId ? { userId: desktop.userId } : { error: "this computer is signed in to another account" };
    }
    if (!peer.ownerUserId) return { error: "this computer belongs to nobody" };
    const [user] = await db.select({ suspendedAt: users.suspendedAt }).from(users).where(eq(users.id, peer.ownerUserId)).limit(1);
    return user && !user.suspendedAt ? { userId: peer.ownerUserId } : { error: "that account cannot be used" };
  }

  /** On main: what one node may call. Only a person's own computer may, and it is that person's work. */
  handlers(nodeId: string): Handlers {
    return this.host.handlers(async () => {
      const node = await this.deps.nodes?.store.getNode(nodeId);
      if (!node || node.kind !== "personal" || !node.ownerUserId || node.status === "revoked" || node.status === "disabled" || node.status === "pending") return { error: "only a person's own computer may ask for work" };
      return { nodeId, name: node.name, ownerUserId: node.ownerUserId };
    }) as Handlers;
  }

  /** On a desktop: main asks. */
  serve(method: DelegateMethod, params: unknown): Promise<unknown> {
    if (!this.deps.desktop?.owner()) return Promise.reject(new NodeCallError("EACCES", "this computer is signed out"));
    return this.host.call({ nodeId: null, name: CLOUD, ownerUserId: null }, method, params as never);
  }

  /** Tells main what this computer allows, and drops what was taken away there. */
  async #publish(): Promise<void> {
    const { desktop } = this.deps;
    const link = desktop?.link.state.supported ? desktop.link.link() : null;
    if (!desktop || !link || !this.grants || !desktop.owner()) return;
    const harnesses = await desktop.harnesses?.().catch(() => undefined);
    const answer = (await link.call("delegate.grants", { grants: await this.grants.published(), abilities: await desktop.abilities(), ...(harnesses ? { harnesses } : {}) }, { deadlineMs: 30_000 })) as { revoked?: unknown };
    const revoked = Array.isArray(answer?.revoked) ? answer.revoked.filter((id): id is string => typeof id === "string") : [];
    await this.grants.revoke(revoked);
  }

  /** On a desktop: what is signed in there may have changed. */
  republish(): void {
    void this.#publish().catch(this.deps.onError);
  }

  /** On main: the owner takes a grant away from the web. A computer that is away hears of it when it is back. */
  async revokeGrant(nodeId: string, grantId: string): Promise<boolean> {
    if (!(await this.published?.revoke(nodeId, grantId))) return false;
    void this.deps.nodes?.registry.channel(nodeId)?.call("delegate.revoke", { grantId }, { deadlineMs: 15_000 }).catch(this.deps.onError);
    return true;
  }

  /** On a desktop: the account it is signed in to ended, or is another one. */
  async signedOut(): Promise<void> {
    await this.grants?.revokeAll();
    await this.deviceGone(null);
  }

  /** What waits for the person here, and what runs. */
  async hosted(): Promise<{ waiting: HostRow[]; running: HostRow[] }> {
    const open = await this.records.host.open();
    // One in the person's own folder stays open between its turns: it only counts while it works.
    const places = open.flatMap((row) => (row.kind === "place" && row.threadId ? [row.threadId] : []));
    const working = new Set(places.length ? (await this.deps.db.select({ id: threads.id }).from(threads).where(and(inArray(threads.id, places), notInArray(threads.status, ["idle", "error"])))).map((row) => row.id) : []);
    return { waiting: open.filter((row) => row.state === "waiting_consent"), running: open.filter((row) => ["sending", "running", "waiting_answer"].includes(row.state) && (row.kind !== "place" || working.has(row.threadId ?? ""))) };
  }

  /** A device was signed out or removed: its work here stops, and work sent to it ends. */
  async deviceGone(nodeId: string | null): Promise<void> {
    await this.host.revoke(nodeId);
    await this.client.linkChanged(nodeId);
  }

  // -- as the side that asks ---------------------------------------------------------

  /** A person's own computers, by name, and whether each can take work. */
  async computers(userId: string): Promise<(NodeRow & { online: boolean; delegates: boolean; places: boolean })[]> {
    const { nodes } = this.deps;
    if (!nodes || !this.deps.enabled) return [];
    const own = (await nodes.store.listNodes()).filter((node) => node.kind === "personal" && node.ownerUserId === userId && node.status !== "revoked" && node.status !== "disabled" && node.status !== "pending");
    return own.map((node) => ({ ...node, online: nodes.registry.isOnline(node.id), delegates: nodes.registry.has(node.id, NODE_FEATURES.delegate) || (node.capabilities ?? []).includes(NODE_FEATURES.delegate), places: (node.capabilities ?? []).includes(NODE_FEATURES.delegatePlace) }));
  }

  async #find(subject: string, name: string): Promise<(Machine & { server?: string }) | { error: string } | null> {
    const { desktop, enabled } = this.deps;
    const wanted = name.trim().toLowerCase();
    if (!desktop) {
      const found = (await this.computers(subject)).filter((node) => node.name.toLowerCase() === wanted);
      if (!found.length) return null;
      if (found.length > 1) return { error: `you have more than one computer named "${name}". Rename one under Account, Devices` };
      const node = found[0]!;
      return node.delegates ? { nodeId: node.id, name: node.name } : { error: `UCCH on ${node.name} needs an update before it can take work` };
    }
    if (HERE.has(wanted)) return null;
    const { state } = desktop.link;
    const ready = enabled && desktop.owner() !== null && !(state.online && !state.supported);
    // Any with room: here, when the cloud cannot be asked now.
    if (wanted === "auto" && !(ready && state.online)) return null;
    if (!enabled) return { error: "work for the cloud is turned off on this computer" };
    if (desktop.owner() === null) return { error: "this computer is not signed in to a cloud account, so it has no other servers. The person can sign in under Settings" };
    if (!ready) return { error: "the cloud server needs an update before it can take work from this computer" };
    return { nodeId: null, name: CLOUD, ...(THE_CLOUD.has(wanted) ? {} : { server: name.trim() }) };
  }

  /** Where the caller's sessions can move to, and what is in the way: from a computer to the cloud, never back. */
  destinations(): { id: string; name: string; online: boolean; blocked: string | null }[] {
    const { desktop, enabled } = this.deps;
    if (!enabled || !desktop) return [];
    const { state } = desktop.link;
    const blocked = desktop.owner() === null ? "Sign in to your cloud account first." : state.online && !state.supported ? "The cloud server needs an update before sessions can move to it." : null;
    return [{ id: "cloud", name: "The cloud", online: state.online, blocked }];
  }

  /** On a desktop: whether main can be asked now. */
  cloudOnline(): boolean {
    return this.deps.desktop?.link.state.online ?? true;
  }

  /** The machine such a destination names, or null. */
  destination(id: string): (Machine & { blocked: string | null }) | null {
    const found = this.destinations().find((place) => place.id === id);
    return found ? { nodeId: null, name: CLOUD, blocked: found.blocked } : null;
  }

  /** On a desktop: the projects that have a folder here, what they are in the cloud, and the sessions that live only here. */
  async projectsHere(): Promise<ProjectHere[]> {
    const { db } = this.deps;
    const rows = await db.select({ id: projects.id, hash: projects.hash, name: projects.name, path: projectDevices.localPath })
      .from(projects).innerJoin(projectDevices, and(eq(projectDevices.projectId, projects.id), eq(projectDevices.nodeId, LOCAL_NODE_ID)))
      .where(eq(projects.location, "native")).orderBy(asc(projects.name)).limit(1_000);
    return Promise.all(rows.map(async (row) => {
      const known = await this.finder.describe(row.id).catch(() => null);
      return { ...row, repo: known?.repo ?? null, cloudProjectId: known?.cloudProjectId ?? null, sessions: await this.#sessionsHere(row.id) };
    }));
  }

  async #sessionsHere(projectId: string): Promise<ProjectHere["sessions"]> {
    const rows = await this.deps.db.select({ id: threads.id, hash: threads.hash, title: threads.title, branch: threads.branch, sealedBy: threads.sealedBy })
      .from(threads)
      .where(and(eq(threads.projectId, projectId), isNull(threads.parentThreadId), isNull(threads.archivedAt), or(isNull(threads.settleState), ne(threads.settleState, "settled"))))
      .orderBy(desc(threads.lastActivityAt)).limit(100);
    const own = await Promise.all(rows.map(async (row) => {
      // Work done here for the cloud is the cloud's session.
      const hosted = await this.records.host.ofThread(row.id);
      if (hosted && hosted.kind !== "move") return false;
      // One that is over there now is not only here. One whose move got stuck still needs its owner.
      return !row.sealedBy || (await this.records.origin.ofThread(row.id))?.state !== "active";
    }));
    return rows.filter((row, at) => own[at] && row.hash).map(({ id, hash, title, branch }) => ({ id, hash: hash!, title: title ?? "Untitled", branch }));
  }

  /** Files of a folder that would be sent, are not ignored, and look like secrets. */
  async secretsIn(projectId: string, tree: string, nodeId: string | null): Promise<string[]> {
    const listed = await git(tree, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { read: true });
    const allowed = await this.client.allowedSecrets(projectId, nodeId);
    return [...new Set(listed.split("\0").filter((path) => path && isSecretPath(path) && !allowed.has(path)))];
  }

  /**
   * "Make a copy here": a new session from one whose move was never
   * confirmed. The old one stays sealed, as the other side may be running it.
   */
  async copyHere(row: OriginRow): Promise<{ hash: string } | { error: string }> {
    const { db, projectGit, workspaceRoot, spoolDir, leave } = this.deps;
    const made = row.data.move?.copiedTo;
    if (made && (await db.select({ id: threads.id }).from(threads).where(eq(threads.hash, made)).limit(1)).length) return { hash: made };
    const { move } = row.data;
    if (!move || !row.threadId || !(move.lost || row.state === "committing")) return { error: "there is no move to make a copy of" };
    const session = await leave.session(row.threadId);
    if (!session) return { error: "the session is gone" };
    const id = randomUUID();
    let repo: string | null = null;
    try {
      const packed = await pack(this.deps, session, id, move.names);
      repo = packed.repo;
      const { projectId } = session;
      const have = await tipsOf(projectGit.repo(projectId), inboxOf(workspaceRoot, projectId));
      const commits = await bundleOf({ repo, sha: packed.sha, have, file: partFile(spoolDir, id, "commits") });
      const parts = ([["commits", commits], ["events", packed.events], ["files", packed.files]] as const).flatMap(([part, bundle]) => (bundle ? [{ part, bundle, file: partFile(spoolDir, id, part) }] : []));
      const copy = await this.host.copyHere({ id, userId: row.ownerUserId!, projectId, title: `${row.title} (copy)`.slice(0, 200), from: row.title || "a session here", sha: packed.sha, move: { head: packed.head, start: packed.start }, parts });
      if ("error" in copy) return copy;
      const now = await this.records.origin.get(row.id);
      if (now) await this.records.origin.update(row.id, { data: { move: { ...(now.data.move ?? move), copiedTo: copy.hash } } });
      return { hash: copy.hash };
    } catch (error) {
      if (error instanceof MoveRefused) return { error: error.message };
      throw error;
    } finally {
      if (repo) await letGo(repo, id).catch(() => {});
      await dropParts(spoolDir, id).catch(() => {});
    }
  }

  async #folder(parentThreadId: string, nodeId: string | null): Promise<{ projectId: string; tree: string; secrets: string[] } | null> {
    const [thread] = await this.deps.db.select().from(threads).where(eq(threads.id, parentThreadId)).limit(1);
    if (!thread) return null;
    const tree = treeFor(this.deps.workspaceRoot, thread.projectId, thread);
    if (!this.deps.desktop) return { projectId: thread.projectId, tree, secrets: [] };
    // What git ignores never goes. What it does not, and looks like a secret, is asked about first.
    return { projectId: thread.projectId, tree, secrets: await this.secretsIn(thread.projectId, tree, nodeId) };
  }

  /** For the subagent runner. */
  readonly machines: Omit<SubagentMachines, "accessOf"> = {
    find: (_parentThreadId, subject, name) => this.#find(subject, name),
    folder: (parentThreadId, nodeId) => this.#folder(parentThreadId, nodeId),
    start: (input) => this.client.start(input),
    wait: (id) => this.client.wait(id),
    over: (id) => this.client.over(id),
    cancel: (id) => this.client.cancel(id),
    cancelFor: (threadId) => this.client.cancelFor(threadId),
    running: (parentThreadId) => this.client.running(parentThreadId),
  };

  /** What a person can name for a subagent, to say when a name is not found. */
  async names(userId: string): Promise<string[]> {
    return (await this.computers(userId)).slice(0, LISTED).map((node) => `${node.name} (your computer): ${node.delegates ? (node.online ? "online" : "away, it starts when it is back") : "needs an update"}${node.abilities.length ? `, ${node.abilities.join(", ")}` : ""}`);
  }

  // -- the server's life -------------------------------------------------------------

  /** Before any turn starts. */
  load(): Promise<void> {
    return this.host.load();
  }

  /** Once the server is up. */
  async resume(): Promise<void> {
    const { desktop } = this.deps;
    await this.client.resume();
    await this.host.resume();
    if (!desktop) return;
    desktop.link.onChange = (state) => {
      if (!state.online) return;
      void this.client.linkChanged(null).catch(this.deps.onError);
      void this.#publish().catch(this.deps.onError);
    };
    desktop.link.open((method, params) => this.serve(method, params));
    // A CLI signed in or out, or a new model, is told without a reason of its own.
    setInterval(() => this.republish(), 10 * 60_000).unref();
  }

  stop(): void {
    this.client.stop();
    this.host.stop();
  }
}
