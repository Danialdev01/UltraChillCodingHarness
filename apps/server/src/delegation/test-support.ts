import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { nodes, openDatabase, projects, runMigrations, threads, users, workspaceMembers, workspaces, type Database } from "@ucch/db";
import { NodeCallError } from "@ucch/node-link";
import { DELEGATE_METHODS, type Command, type DelegateMethod, type DomainEvent } from "@ucch/protocol";
import type { Principal } from "../auth.js";
import { EventBus } from "../bus.js";
import { applyProjection, OrchestrationEngine } from "../engine.js";
import { EventStore } from "../eventstore.js";
import { snapshotCommit } from "../nodes/repo-transfer.js";
import { ProjectGit } from "../project-git.js";
import { setNativeFolder, setSessionApart, treeFor } from "../trees.js";
import { WorktreeReactor } from "../worktrees.js";
import { DelegationClient, type DelegationLink } from "./client.js";
import { DelegationHost, type HostDeps } from "./host.js";
import { ProjectFinder } from "./projects.js";
import { DelegationStore } from "./store.js";

/**
 * Two whole UCCHs for the delegation tests, less their agents: each has its
 * own database, log, engine and repositories, and a script stands in for the
 * agent. The link between them speaks JSON, and can be cut, or lose an answer
 * after the other side has acted on it.
 */

export const run = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t", "-c", "commit.gpgSign=false", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/**
 * The embedded database the desktop uses. Opening one takes seconds, so a
 * test file keeps those it has: a side takes a free one, emptied, and gives
 * it back when its test is over.
 */
let migrated: Promise<string> | null = null;
const kept: { db: Database; free: boolean }[] = [];
const closeDatabase = (db: Database) => (db as unknown as { $client?: { close?(): Promise<void> } }).$client?.close?.();

async function openCopy(): Promise<Database> {
  const spare = kept.find((one) => one.free);
  if (spare) {
    spare.free = false;
    // Row by row: `truncate` rewrites every table's files, over a hundred of them.
    await spare.db.execute(sql`do $$ declare name text; begin
      set local session_replication_role = replica;
      for name in select tablename from pg_tables where schemaname = 'public' loop execute format('delete from %I', name); end loop;
    end $$`);
    // The one row the migrations leave in an empty database.
    await spare.db.execute(sql`insert into nodes (id, name, status, availability) values ('local', 'This server', 'active', 'always_on')`);
    return spare.db;
  }
  const previous = process.env.DATABASE_DRIVER;
  process.env.DATABASE_DRIVER = "pglite";
  try {
    migrated ??= mkdtemp(join(tmpdir(), "ucch-delegation-db-")).then(async (dir) => {
      await runMigrations(join(dir, "first"));
      return dir;
    });
    const dir = await migrated;
    const folder = join(dir, String(kept.length));
    await cp(join(dir, "first"), folder, { recursive: true });
    const db = await openDatabase(folder);
    kept.push({ db, free: false });
    return db;
  } finally {
    if (previous === undefined) delete process.env.DATABASE_DRIVER;
    else process.env.DATABASE_DRIVER = previous;
  }
}

export async function dropTemplate(): Promise<void> {
  for (const { db } of kept.splice(0)) await closeDatabase(db);
  if (migrated) await rm(await migrated, { recursive: true, force: true });
  migrated = null;
}

const SPENT = { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };

export interface Turn {
  threadId: string;
  turnId: string;
  text: string;
  tree: string;
  signal: AbortSignal;
  emit(...events: Record<string, unknown>[]): Promise<void>;
  /** Asks a person, as a tool call does; resolves with their answer. */
  permission(requestId: string): Promise<string>;
}
export type Script = (turn: Turn) => Promise<string | void>;

export async function until<T>(what: string, check: () => Promise<T | null | undefined | false> | T | null | undefined | false, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

export interface SideOptions {
  root: string;
  name: string;
  /** A desktop: its project is a folder of the person's own. */
  native?: boolean;
  /** Overrides of the host's side. */
  host?: Partial<HostDeps>;
}

export class Side {
  db!: Database;
  store!: EventStore;
  bus!: EventBus;
  engine!: OrchestrationEngine;
  worktrees!: WorktreeReactor;
  git!: ProjectGit;
  host!: DelegationHost;
  client!: DelegationClient;
  records!: { origin: DelegationStore<"origin">; host: DelegationStore<"host"> };
  finder!: ProjectFinder;
  userId = "";
  projectId = "";
  project = "";
  workspaceId = "";
  readonly ws: string;
  /** A desktop's links to cloud projects. */
  readonly links: string;
  readonly notified: { parent: string; child: string; text: string }[] = [];
  readonly errors: unknown[] = [];
  readonly audits: string[] = [];
  readonly asked: string[] = [];
  script: Script = async () => "done";
  link: DelegationLink | null = null;
  removed = false;
  /** Why no session may leave. */
  refusal: string | null = null;
  peerNodeId: string | null = null;
  #turns = new Map<string, AbortController>();
  #permissions = new Map<string, (answer: string) => void>();
  down = false;

  constructor(readonly options: SideOptions) {
    this.ws = join(options.root, options.name, "ws");
    this.links = join(options.root, options.name, "links");
  }

  get principal(): Principal {
    return { userId: this.userId, sessionId: "browser", scopes: ["read", "write", "exec", "admin"] };
  }

  async open(): Promise<this> {
    await mkdir(this.ws, { recursive: true });
    this.db = await openCopy();
    const tag = randomBytes(4).toString("hex");
    const [user] = await this.db.insert(users).values({ login: `u-${tag}` }).returning();
    const [workspace] = await this.db.insert(workspaces).values({ ownerUserId: user!.id, name: "Home", slug: `w-${tag}`, hash: `ws${tag}0000` }).returning();
    await this.db.insert(workspaceMembers).values({ workspaceId: workspace!.id, userId: user!.id, role: "owner" });
    this.userId = user!.id;
    this.workspaceId = workspace!.id;
    this.boot();
    return this;
  }

  /** A project of this side's, from a repository. */
  async addProject(from: string, name = "app"): Promise<string> {
    const tag = randomBytes(4).toString("hex");
    const [project] = await this.db
      .insert(projects)
      .values({ hash: `pr${tag}0000`, workspaceId: this.workspaceId, userId: this.userId, name, defaultBranch: "main", ...(this.options.native ? { location: "native" } : { repoUrl: "https://example.com/acme/app.git" }) })
      .returning();
    const dir = this.options.native ? join(this.options.root, this.options.name, name) : join(this.ws, project!.id);
    run(this.options.root, "clone", "-q", from, dir);
    run(dir, "remote", "set-url", "origin", "git@example.com:acme/app.git");
    if (this.options.native) setNativeFolder(this.ws, project!.id, { path: dir, distro: null });
    if (!this.projectId) {
      this.projectId = project!.id;
      this.project = dir;
    }
    return project!.id;
  }

  /** On the cloud's side: a project whose folder is on the laptop, linked to it there. */
  async addNative(laptop: Side, nodeId: string): Promise<string> {
    const tag = randomBytes(4).toString("hex");
    await this.db.insert(nodes).values({ id: nodeId, name: "laptop", kind: "personal", ownerUserId: this.userId, status: "active" }).onConflictDoNothing();
    const [project] = await this.db.insert(projects).values({ hash: `pn${tag}0000`, workspaceId: this.workspaceId, userId: this.userId, name: "app here", location: "native", homeNodeId: nodeId }).returning();
    const [local] = await laptop.db.select({ hash: projects.hash }).from(projects).where(eq(projects.id, laptop.projectId));
    await mkdir(laptop.links, { recursive: true });
    await writeFile(join(laptop.links, `${local!.hash}.json`), JSON.stringify({ id: project!.id }));
    return project!.id;
  }

  /** The server's process, new: everything in memory is gone. */
  boot(): void {
    this.down = false;
    this.bus = new EventBus();
    this.store = new EventStore(this.db, this.bus);
    this.git = new ProjectGit(this.ws);
    this.records = { origin: new DelegationStore(this.db, "origin"), host: new DelegationStore(this.db, "host") };
    this.finder = new ProjectFinder({ db: this.db, workspaceRoot: this.ws, native: Boolean(this.options.native), syncLinks: this.links });
    const onError = (error: unknown) => void (this.down || this.errors.push(error));
    this.worktrees = new WorktreeReactor(
      async (event, projectId) => {
        if (!this.down) await this.store.append({ projectId, threadId: event.threadId }, [event], (tx) => applyProjection(tx, [event], null));
      },
      { workspaceRoot: this.ws, projectGit: this.git, received: (id, hash) => this.host.received(id, hash) },
    );
    const alive = { down: false };
    this.#alive = alive;
    this.engine = new OrchestrationEngine(
      this.db,
      this.store,
      {
        react: (command, events) => {
          this.worktrees.react(command, events);
          for (const event of events) if (event.type === "user.message") void this.#turn(event.threadId, event.text, alive);
          if (command.type === "thread.cancel") this.#turns.get(command.threadId)?.abort();
          if (command.type === "thread.permission_reply") this.#permissions.get(command.requestId)?.(command.behavior);
        },
      },
      onError,
      { redirect: (principal, command, mayWrite) => this.client.redirect(principal, command, mayWrite) },
    );
    const dispatch = (principal: Principal, command: Command) => (this.down ? Promise.reject(new Error("down")) : this.engine.dispatch(principal, command));
    this.host = new DelegationHost({
      db: this.db,
      store: this.store,
      bus: this.bus,
      records: this.records.host,
      dispatch,
      projectGit: this.git,
      workspaceRoot: this.ws,
      spoolDir: join(this.options.root, this.options.name, "spool"),
      enabled: () => true,
      account: async () => ({ userId: this.userId }),
      findProject: (userId, wanted) => this.finder.find(userId, wanted),
      permit: async ({ asked }) => ({ ok: true, access: asked, ask: false, approveFromOrigin: true }),
      ask: (row) => void this.asked.push(row.id),
      room: async () => null,
      route: async () => ({ provider: "claude", model: "claude-opus-5-6" }),
      ...(this.options.native ? { apart: (hash: string, on: boolean) => setSessionApart(this.ws, hash, on) } : {}),
      audit: (action) => void this.audits.push(action),
      onError,
      ...this.options.host,
    });
    this.client = new DelegationClient({
      db: this.db,
      store: this.store,
      records: this.records.origin,
      dispatch,
      projectGit: this.git,
      spoolDir: join(this.options.root, this.options.name, "spool"),
      self: () => this.options.name,
      link: () => this.link,
      gone: async () => this.removed,
      describe: (projectId) => this.finder.describe(projectId),
      snapshot: async (projectId, tree, message) => ({ repo: await this.git.repositoryOf(projectId, tree), sha: await snapshotCommit(tree, message) }),
      leave: {
        session: async (threadId) => {
          const [t] = await this.db.select().from(threads).where(eq(threads.id, threadId)).limit(1);
          if (!t) return null;
          const tree = treeFor(this.ws, t.projectId, t);
          return { threadId, projectId: t.projectId, tree, branch: t.branch ?? run(tree, "branch", "--show-current"), baseBranch: t.baseBranch ?? "main", shared: !t.branch, refusal: this.refusal };
        },
        busy: async (threadId) => {
          const [t] = await this.db.select({ status: threads.status }).from(threads).where(eq(threads.id, threadId)).limit(1);
          return Boolean(t && !["idle", "error"].includes(t.status));
        },
        quiesce: async () => {},
      },
      notify: async (parent, child, text) => void this.notified.push({ parent, child, text }),
      onError,
      retry: { minMs: 20, maxMs: 200 },
    });
  }
  #alive = { down: false };

  /** The process dies: nothing it had begun goes on. */
  crash(): void {
    this.down = true;
    this.#alive.down = true;
    this.host.stop();
    this.client.stop();
    for (const turn of this.#turns.values()) turn.abort();
    this.#turns.clear();
  }

  /** What the real server does at boot, as far as it matters here. */
  async restart(): Promise<void> {
    this.crash();
    await this.client.idle();
    // A real process takes its git with it; here it is only waited out.
    await this.worktrees.drain();
    await this.host.idle();
    await new Promise((resolve) => setTimeout(resolve, 50));
    this.boot();
    await this.host.load();
    await this.client.resume();
    await this.host.resume();
  }

  /** `baseBranch`: a session with a folder and a branch of its own. */
  async thread(baseBranch?: string): Promise<string> {
    const made = await this.engine.dispatch(this.principal, { type: "thread.create", projectId: this.projectId, title: "Parent", ...(baseBranch ? { baseBranch } : {}) });
    await this.worktrees.drain();
    if (!made.ok) throw new Error(made.message);
    const event = made.events[0]!.event;
    return event.type === "thread.created" ? event.threadId : "";
  }

  async #turn(threadId: string, text: string, alive: { down: boolean }): Promise<void> {
    const [thread] = await this.db.select().from(threads).where(eq(threads.id, threadId)).limit(1);
    const turnId = randomUUID();
    const abort = new AbortController();
    this.#turns.set(threadId, abort);
    const emit = async (...raw: Record<string, unknown>[]) => {
      if (alive.down) throw new Error("the process is gone");
      const events = raw.map((event) => ({ threadId, turnId, ...event }) as unknown as DomainEvent);
      await this.store.append({ projectId: thread!.projectId, threadId }, events, (tx) => applyProjection(tx, events, null));
    };
    try {
      await emit({ type: "turn.started", provider: "claude", model: "claude-opus-5-6", credentialUserId: this.userId });
      const said = await this.script({
        threadId,
        turnId,
        text,
        tree: treeFor(this.ws, thread!.projectId, thread!),
        signal: abort.signal,
        emit,
        permission: async (requestId) => {
          await emit({ type: "agent.permission_requested", requestId, toolUseId: null, toolName: "Bash", input: { command: "make" }, description: null });
          const answer = await new Promise<string>((resolve) => {
            this.#permissions.set(requestId, resolve);
            abort.signal.addEventListener("abort", () => resolve("deny"), { once: true });
          });
          await emit({ type: "agent.permission_resolved", requestId, behavior: answer });
          return answer;
        },
      });
      if (abort.signal.aborted) await emit({ type: "agent.turn_completed", stopReason: "cancelled", usage: SPENT, costUsd: 0.01 });
      else {
        if (said) await emit({ type: "agent.message", content: [{ type: "text", text: said }] });
        await emit({ type: "agent.turn_completed", stopReason: "end_turn", usage: SPENT, costUsd: 0.01 });
      }
    } catch (error) {
      if (!alive.down) await emit({ type: "agent.turn_failed", error: error instanceof Error ? error.message : String(error) }).catch(() => {});
    } finally {
      if (this.#turns.get(threadId) === abort) this.#turns.delete(threadId);
    }
  }

  async history(threadId: string): Promise<DomainEvent[]> {
    return (await this.store.readThread(threadId)).map((stored) => stored.event);
  }

  async close(): Promise<void> {
    this.crash();
    await this.client.idle();
    await this.worktrees.drain();
    await this.host.idle();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const mine = kept.find((one) => one.db === this.db);
    if (mine) mine.free = true;
  }
}

/** The way from one side to another, as `NodeRegistry` or the shell's relay gives it. */
export class Wire implements DelegationLink {
  calls: DelegateMethod[] = [];
  /** Acts on a call before (`false`: it never arrives) or after it (`false`: its answer is lost). */
  before: (method: DelegateMethod) => boolean | Promise<boolean> = () => true;
  after: (method: DelegateMethod) => boolean | Promise<boolean> = () => true;

  constructor(
    private readonly host: () => Side,
    private readonly peer: { nodeId: string | null; name: string; ownerUserId: string | null },
  ) {}

  async call(method: DelegateMethod, params: unknown, options: { deadlineMs: number; signal?: AbortSignal }): Promise<unknown> {
    this.calls.push(method);
    const side = this.host();
    const lost = () => new NodeCallError("ENODE_DOWN", "link closed");
    if (side.down || !(await this.before(method))) throw lost();
    const work = side.host.call(this.peer, method, JSON.parse(JSON.stringify(params)) as never);
    const aborted = new Promise<never>((_, reject) => options.signal?.addEventListener("abort", () => reject(new NodeCallError("ECANCELLED", "cancelled")), { once: true }));
    work.catch(() => {});
    const reply = await Promise.race([work, aborted]);
    if (side.down || !(await this.after(method))) throw lost();
    // As the wire would carry it.
    return DELEGATE_METHODS[method].result.parse(JSON.parse(JSON.stringify(reply)));
  }
}

export async function pair(options: { laptop?: Partial<SideOptions>; server?: Partial<SideOptions>; from?: "laptop" | "server" } = {}) {
  const root = await mkdtemp(join(tmpdir(), "ucch-delegation-"));
  const seed = join(root, "seed");
  await mkdir(seed);
  run(seed, "init", "-qb", "main");
  await writeFile(join(seed, "README.md"), "hello\n");
  await writeFile(join(seed, ".gitignore"), ".env\nnode_modules\n");
  run(seed, "add", "-A");
  run(seed, "commit", "-qm", "first");
  const laptop = await new Side({ root, name: "laptop", native: true, ...options.laptop }).open();
  const server = await new Side({ root, name: "cloud", ...options.server }).open();
  await laptop.addProject(seed);
  await server.addProject(seed);
  const toServer = new Wire(() => server, { nodeId: "device-1", name: "laptop", ownerUserId: server.userId });
  const toLaptop = new Wire(() => laptop, { nodeId: null, name: "cloud", ownerUserId: null });
  laptop.link = toServer;
  server.link = toLaptop;
  return {
    root,
    laptop,
    server,
    toServer,
    toLaptop,
    close: async () => {
      await laptop.close();
      await server.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}
