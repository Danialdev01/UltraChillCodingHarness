import { readdir, stat } from "@ucch/workspace-fs/fs";
import { join } from "node:path";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { codeIndexProjects, codeIndexWorkspaces, projects, workspaces, type Database } from "@ucch/db";
import {
  buildWorkspaceMap,
  codeIndexProjectName,
  codeIndexServes,
  projectIdOfCodeIndexName,
  readAgentSettings,
  type CodeIndexProjectStatus,
  type CodeIndexState,
  type CodeIndexWorkspaceStatus,
  type CodeLinksView,
  type ServerCodeIndexLive,
  type ServerCodeIndexSettings,
} from "@ucch/protocol";
import { registry as metrics } from "../metrics.js";
import { repoLabel } from "../session-routes.js";
import { projectRoot } from "../trees.js";
import { CodeIndexError, type CbmClient } from "./cbm-client.js";
import { cbmError, isObject, num, parseJson, str } from "./cbm-json.js";
import { queryLinks, type LinkProject } from "./links.js";
import type { IndexRow } from "./tools.js";

/**
 * The code index's lifecycle (plan7 §4): which project is indexed, when,
 * and in what state. Everything CBM does for UCCH is a job here, run at
 * most `concurrency` at a time and none while the resource governor is
 * holding new work.
 *
 *   index   one project's main checkout, `ucch_<projectId>`, asynchronously
 *           in the daemon, polled every 2 s and given up after the
 *           admin's `maxDurationSec` (CBM has no total deadline of its own).
 *   delete  one project's index, when the project or the workspace's index goes.
 *   cross   a workspace's cross-project links: each project in turn is the
 *           source and the others the targets -- never `["*"]`, which
 *           would link every project on the server.
 *
 * Freshness: CBM's own watcher only follows the project of an open MCP
 * session, and the server's session has none, so a 5-minute check of each
 * checkout's HEAD against the indexed commit queues the reindex. A
 * reindex leaves the previous index serving until it succeeds.
 */

export type CodeIndexProvider = "native" | "claude" | "codex" | "omp";

export interface CodeIndexServiceDeps {
  db: Database;
  client: CbmClient;
  workspaceRoot: string;
  cacheDir: string;
  /** The whole code index root, for disk use. */
  root: string;
  settings(): ServerCodeIndexSettings;
  /** The binary's probe: its version, or why it is unusable. */
  probe(): { ok: true; version: string } | { ok: false; reason: string };
  /** The governor is holding new work: memory or CPU at its limit. */
  held(): boolean;
  /** HEAD of a checkout, or null when it has none. */
  head(cwd: string): Promise<string | null>;
  log?: (message: string, details?: Record<string, unknown>) => void;
  /** A project's index changed state: for the web's live views. */
  onChange?: (workspaceId: string) => void;
  now?: () => number;
  /** Tests: the timings, in ms. */
  timings?: Partial<Timings>;
}

interface Timings {
  pollMs: number;
  heldRetryMs: number;
  crossDebounceMs: number;
  headCheckMs: number;
  retryBaseMs: number;
}

const TIMINGS: Timings = {
  pollMs: 2_000,
  heldRetryMs: 15_000,
  crossDebounceMs: 60_000,
  headCheckMs: 5 * 60_000,
  retryBaseMs: 30_000,
};

/** A retryable failure is tried this many times more before the row is `error`. */
const RETRIES = 2;
const DISK_TTL_MS = 60_000;

type Job =
  | { kind: "index"; projectId: string; reason: string; attempt: number }
  | { kind: "delete"; projectId: string; cbmName: string }
  | { kind: "cross"; workspaceId: string; attempt: number };

/** The states a project's index rests in between jobs, and what a look at its HEAD needs of the row. */
const SETTLED = inArray(codeIndexProjects.state, ["ready", "stale"]);
const HEAD_COLUMNS = { projectId: codeIndexProjects.projectId, rootPath: codeIndexProjects.rootPath, indexedSha: codeIndexProjects.indexedSha };

const jobKey = (job: Job) => (job.kind === "cross" ? `cross:${job.workspaceId}` : `project:${job.projectId}`);

const jobsTotal = metrics.counter("code_index_jobs_total", "Code index jobs, by kind and outcome", ["kind", "outcome"]);
const jobSeconds = metrics.histogram("code_index_job_seconds", "Code index job durations, by kind", undefined, ["kind"]);

export class CodeIndexService {
  readonly #deps: CodeIndexServiceDeps;
  readonly #t: Timings;
  readonly #pending = new Map<string, Job>();
  readonly #running = new Map<string, Job>();
  readonly #progress = new Map<string, number>();
  readonly #crossTimers = new Map<string, NodeJS.Timeout>();
  readonly #links = new Map<string, { key: string; at: number; value: Awaited<ReturnType<typeof queryLinks>> }>();
  readonly #retryTimers = new Set<NodeJS.Timeout>();
  #heldTimer: NodeJS.Timeout | null = null;
  #headTimer: NodeJS.Timeout | null = null;
  #headCheck: Promise<void> | null = null;
  #disk: { at: number; bytes: number | null } | null = null;
  #stopped = false;
  #idle: Array<() => void> = [];

  constructor(deps: CodeIndexServiceDeps) {
    this.#deps = deps;
    this.#t = { ...TIMINGS, ...deps.timings };
  }

  get #now(): number {
    return (this.#deps.now ?? Date.now)();
  }

  /** Null when indexing can run; else why not. */
  unavailable(): string | null {
    const probe = this.#deps.probe();
    if (!probe.ok) return probe.reason;
    if (!this.#deps.settings().enabled) return "an administrator switched the code index off";
    return null;
  }

  // -- Status --------------------------------------------------------------

  async rows(projectIds: readonly string[]): Promise<Map<string, IndexRow>> {
    if (projectIds.length === 0) return new Map();
    const rows = await this.#deps.db
      .select()
      .from(codeIndexProjects)
      .where(inArray(codeIndexProjects.projectId, [...projectIds]));
    return new Map(
      rows.map((row) => [
        row.projectId,
        { state: row.state as CodeIndexState, indexedAt: row.indexedAt, indexedSha: row.indexedSha, rootPath: row.rootPath },
      ]),
    );
  }

  /**
   * Whether a turn of this provider in this project gets the code tools
   * (plan7 §2's effective rule; the sealed check is the caller's).
   */
  async offersTools(projectId: string, provider: CodeIndexProvider): Promise<boolean> {
    if (this.unavailable()) return false;
    if (!this.#deps.settings().providers[provider]) return false;
    const [row] = await this.#deps.db
      .select({ state: codeIndexProjects.state, indexedAt: codeIndexProjects.indexedAt, agentSettings: workspaces.agentSettings })
      .from(projects)
      .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
      .leftJoin(codeIndexProjects, eq(codeIndexProjects.projectId, projects.id))
      .where(eq(projects.id, projectId))
      .limit(1);
    if (!row || !readAgentSettings(row.agentSettings).codeIndex.enabled || !row.state) return false;
    return codeIndexServes({ state: row.state as CodeIndexState, indexedAt: row.indexedAt });
  }

  /**
   * The `<workspace_projects>` block for a session in this project (plan7
   * §6): a project workspace that links its projects, with two or more.
   */
  async workspaceMap(projectId: string): Promise<string | null> {
    const [row] = await this.#deps.db
      .select({ workspaceId: projects.workspaceId, kind: workspaces.kind, agentSettings: workspaces.agentSettings })
      .from(projects)
      .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
      .where(eq(projects.id, projectId))
      .limit(1);
    if (!row || row.kind !== "project") return null;
    const settings = readAgentSettings(row.agentSettings).codeIndex;
    if (!settings.enabled || !settings.linkProjects) return null;
    const list = await this.#deps.db
      .select({ id: projects.id, name: projects.name, stack: projects.stack, repoUrl: projects.repoUrl })
      .from(projects)
      .where(eq(projects.workspaceId, row.workspaceId))
      .orderBy(projects.createdAt);
    return buildWorkspaceMap(list.map((p) => ({ name: p.name, stack: p.stack, repo: repoLabel(p.repoUrl), self: p.id === projectId })));
  }

  async workspaceStatus(workspaceId: string): Promise<CodeIndexWorkspaceStatus | null> {
    const [workspace] = await this.#deps.db
      .select({ kind: workspaces.kind, agentSettings: workspaces.agentSettings })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .limit(1);
    if (!workspace) return null;
    const list = await this.#deps.db
      .select({
        id: projects.id,
        name: projects.name,
        hash: projects.hash,
        state: codeIndexProjects.state,
        indexedSha: codeIndexProjects.indexedSha,
        indexedAt: codeIndexProjects.indexedAt,
        nodes: codeIndexProjects.nodes,
        edges: codeIndexProjects.edges,
        sizeBytes: codeIndexProjects.sizeBytes,
        lastError: codeIndexProjects.lastError,
      })
      .from(projects)
      .leftJoin(codeIndexProjects, eq(codeIndexProjects.projectId, projects.id))
      .where(eq(projects.workspaceId, workspaceId))
      .orderBy(projects.createdAt);
    const [cross] = await this.#deps.db.select().from(codeIndexWorkspaces).where(eq(codeIndexWorkspaces.workspaceId, workspaceId)).limit(1);
    const settings = readAgentSettings(workspace.agentSettings).codeIndex;
    const unavailable = this.unavailable();
    const projectStatus: CodeIndexProjectStatus[] = list.map((p) => ({
      projectId: p.id,
      name: p.name,
      hash: p.hash,
      state: (p.state as CodeIndexState | null) ?? (settings.enabled ? "none" : "disabled"),
      progress: this.#progress.get(p.id) ?? null,
      indexedSha: p.indexedSha ?? null,
      indexedAt: p.indexedAt?.toISOString() ?? null,
      nodes: p.nodes ?? null,
      edges: p.edges ?? null,
      sizeBytes: p.sizeBytes ?? null,
      lastError: p.lastError ?? null,
    }));
    return {
      workspaceId,
      available: unavailable === null,
      unavailableReason: unavailable,
      enabled: settings.enabled,
      linkProjects: settings.linkProjects,
      linkable: workspace.kind === "project" && list.length >= 2,
      projects: projectStatus,
      cross: {
        state: (cross?.crossState as CodeIndexWorkspaceStatus["cross"]["state"] | undefined) ?? "never",
        ranAt: cross?.crossRanAt?.toISOString() ?? null,
        edges: cross?.crossEdges ?? null,
        outcome: cross?.crossOutcome ?? null,
      },
    };
  }

  async live(): Promise<ServerCodeIndexLive> {
    const probe = this.#deps.probe();
    const unavailable = this.unavailable();
    const counts = await this.#deps.db.select({ state: codeIndexProjects.state }).from(codeIndexProjects);
    const states: Partial<Record<CodeIndexState, number>> = {};
    for (const { state } of counts) states[state as CodeIndexState] = (states[state as CodeIndexState] ?? 0) + 1;
    return {
      available: unavailable === null,
      version: probe.ok ? probe.version : null,
      unavailableReason: unavailable,
      diskBytes: await this.diskBytes(),
      queue: { queued: this.#pending.size, running: this.#running.size, held: this.#pending.size > 0 && this.#deps.held() },
      states,
    };
  }

  /** The bytes under the code index root, recounted at most once a minute. */
  async diskBytes(): Promise<number | null> {
    if (this.#disk && this.#now - this.#disk.at < DISK_TTL_MS) return this.#disk.bytes;
    const bytes = await folderBytes(this.#deps.root).catch(() => null);
    this.#disk = { at: this.#now, bytes };
    return bytes;
  }

  /** A workspace's links, from the index; cached until the next cross run. */
  async links(workspaceId: string, serving?: readonly LinkProject[]): Promise<CodeLinksView> {
    const list = serving ?? (await this.#servingProjects(workspaceId));
    if (list.length < 2) return { links: [], truncated: false };
    const [cross] = await this.#deps.db
      .select({ ranAt: codeIndexWorkspaces.crossRanAt })
      .from(codeIndexWorkspaces)
      .where(eq(codeIndexWorkspaces.workspaceId, workspaceId))
      .limit(1);
    const key = `${cross?.ranAt?.getTime() ?? 0}:${list.map((p) => p.id).sort().join(",")}`;
    const cached = this.#links.get(workspaceId);
    if (cached && cached.key === key && this.#now - cached.at < 10 * 60_000) return cached.value;
    const value = await queryLinks((name, args) => this.#deps.client.call(name, args), list);
    this.#links.set(workspaceId, { key, at: this.#now, value });
    return value;
  }

  async #servingProjects(workspaceId: string): Promise<LinkProject[]> {
    const rows = await this.#deps.db
      .select({
        id: projects.id,
        name: projects.name,
        hash: projects.hash,
        state: codeIndexProjects.state,
        indexedAt: codeIndexProjects.indexedAt,
        rootPath: codeIndexProjects.rootPath,
      })
      .from(projects)
      .innerJoin(codeIndexProjects, eq(codeIndexProjects.projectId, projects.id))
      .where(eq(projects.workspaceId, workspaceId))
      .orderBy(projects.createdAt);
    return rows
      .filter((row) => codeIndexServes({ state: row.state as CodeIndexState, indexedAt: row.indexedAt }))
      .map((row) => ({ id: row.id, name: row.name, hash: row.hash, cbmName: codeIndexProjectName(row.id), rootPath: row.rootPath }));
  }

  // -- Triggers ------------------------------------------------------------

  /** A project was cloned, reindexed by hand, or its HEAD moved. */
  async index(projectId: string, reason: string): Promise<void> {
    if (this.unavailable() || this.#stopped) return;
    const project = await this.#project(projectId);
    if (!project || !project.enabled) return;
    await this.#upsert(projectId, { state: "queued" }, project.root);
    this.#push({ kind: "index", projectId, reason, attempt: 0 });
    this.#deps.onChange?.(project.workspaceId);
  }

  /** Every project of a workspace: a "Reindex all", or the index switched on. */
  async indexWorkspace(workspaceId: string, reason: string): Promise<void> {
    const list = await this.#deps.db.select({ id: projects.id }).from(projects).where(eq(projects.workspaceId, workspaceId));
    for (const { id } of list) await this.index(id, reason);
  }

  /** A project is being deleted: its index goes too. */
  async remove(projectId: string): Promise<void> {
    this.#pending.delete(`project:${projectId}`);
    this.#progress.delete(projectId);
    const deleted = await this.#deps.db.delete(codeIndexProjects).where(eq(codeIndexProjects.projectId, projectId)).returning();
    // Also when there is no row: a half-finished first index leaves a CBM project.
    if (this.unavailable() === null || deleted.length > 0) {
      this.#push({ kind: "delete", projectId, cbmName: codeIndexProjectName(projectId) });
    }
  }

  /** A workspace's code index was switched off: every index goes, freeing the disk. */
  async disableWorkspace(workspaceId: string): Promise<void> {
    const list = await this.#deps.db.select({ id: projects.id }).from(projects).where(eq(projects.workspaceId, workspaceId));
    for (const { id } of list) await this.remove(id);
    this.#pending.delete(`cross:${workspaceId}`);
    await this.#deps.db.delete(codeIndexWorkspaces).where(eq(codeIndexWorkspaces.workspaceId, workspaceId));
    this.#links.delete(workspaceId);
    this.#deps.onChange?.(workspaceId);
  }

  /**
   * A session was settled into the project's base branch: the checkout's
   * HEAD moved, so check it now rather than at the next interval.
   */
  async settled(projectId: string): Promise<void> {
    if (this.unavailable() || this.#stopped) return;
    try {
      const [row] = await this.#deps.db.select(HEAD_COLUMNS).from(codeIndexProjects).where(and(eq(codeIndexProjects.projectId, projectId), SETTLED));
      if (row) await this.#checkHead(row);
    } catch (error) {
      this.#deps.log?.("code index HEAD check failed", { projectId, error: String(error) });
    }
  }

  /** The workspace's settings changed: follow its switches. */
  async workspaceSettingsChanged(workspaceId: string, before: unknown, after: unknown): Promise<void> {
    const was = readAgentSettings(before).codeIndex;
    const now = readAgentSettings(after).codeIndex;
    if (was.enabled && !now.enabled) await this.disableWorkspace(workspaceId);
    else if (!was.enabled && now.enabled) await this.indexWorkspace(workspaceId, "enabled");
    else if (now.enabled && now.linkProjects && !was.linkProjects) this.#scheduleCross(workspaceId, 0);
  }

  // -- Boot, freshness and shutdown ----------------------------------------

  /**
   * At server start: rows left mid-job go back on the queue, projects never
   * indexed are queued, CBM projects with no project behind them are
   * deleted, and the HEAD check starts.
   */
  async start(): Promise<void> {
    if (this.unavailable()) return;
    const known = await this.#deps.db
      .select({ id: projects.id, workspaceId: projects.workspaceId, agentSettings: workspaces.agentSettings, state: codeIndexProjects.state })
      .from(projects)
      .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
      .leftJoin(codeIndexProjects, eq(codeIndexProjects.projectId, projects.id));
    const ids = new Set(known.map((p) => p.id));
    for (const project of known) {
      const enabled = readAgentSettings(project.agentSettings).codeIndex.enabled;
      if (!enabled) {
        if (project.state) await this.remove(project.id);
        continue;
      }
      if (!project.state || project.state === "none" || project.state === "queued" || project.state === "indexing") {
        await this.index(project.id, "boot");
      }
    }
    // Indexes on disk whose project is gone (deleted while the server was down).
    for (const name of await this.#cachedProjects()) {
      const projectId = projectIdOfCodeIndexName(name);
      if (projectId && !ids.has(projectId)) this.#push({ kind: "delete", projectId, cbmName: name });
    }
    this.#headTimer = setInterval(() => void this.checkHeads(), this.#t.headCheckMs);
    this.#headTimer.unref();
  }

  /** Every ready project's HEAD against its indexed commit. A pass still going is joined, not doubled. */
  checkHeads(): Promise<void> {
    this.#headCheck ??= this.#checkHeads().finally(() => (this.#headCheck = null));
    return this.#headCheck;
  }

  async #checkHeads(): Promise<void> {
    if (this.unavailable() || this.#stopped) return;
    const rows = await this.#deps.db.select(HEAD_COLUMNS).from(codeIndexProjects).where(SETTLED);
    for (const row of rows) await this.#checkHead(row);
  }

  async #checkHead(row: { projectId: string; rootPath: string; indexedSha: string | null }): Promise<void> {
    if (this.unavailable() || this.#stopped) return;
    const { projectId } = row;
    try {
      const head = await this.#deps.head(row.rootPath);
      if (!head || head === row.indexedSha) return;
      // Only while the row is as it was read: an index that ran meanwhile has the last word on it.
      const unchanged = row.indexedSha === null ? isNull(codeIndexProjects.indexedSha) : eq(codeIndexProjects.indexedSha, row.indexedSha);
      const marked = await this.#deps.db
        .update(codeIndexProjects)
        .set({ state: "stale", updatedAt: new Date() })
        .where(and(eq(codeIndexProjects.projectId, projectId), SETTLED, unchanged))
        .returning({ projectId: codeIndexProjects.projectId });
      if (marked.length > 0) await this.index(projectId, "head moved");
    } catch (error) {
      this.#deps.log?.("code index HEAD check failed", { projectId, error: String(error) });
    }
  }

  /** Resolves once nothing is queued, running or waiting on a timer to retry. */
  async drain(): Promise<void> {
    if (this.#idleNow()) return;
    await new Promise<void>((resolve) => this.#idle.push(resolve));
  }

  #idleNow(): boolean {
    return this.#pending.size === 0 && this.#running.size === 0 && this.#retryTimers.size === 0;
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#headTimer) clearInterval(this.#headTimer);
    if (this.#heldTimer) clearTimeout(this.#heldTimer);
    for (const timer of this.#crossTimers.values()) clearTimeout(timer);
    for (const timer of this.#retryTimers) clearTimeout(timer);
    this.#crossTimers.clear();
    this.#retryTimers.clear();
    this.#pending.clear();
  }

  // -- The queue -----------------------------------------------------------

  #push(job: Job): void {
    if (this.#stopped) return;
    const key = jobKey(job);
    const queued = this.#pending.get(key);
    // A delete always wins; an index already queued keeps its place.
    if (queued && !(job.kind === "delete" && queued.kind !== "delete")) return;
    this.#pending.set(key, job);
    this.#pump();
  }

  #pump(): void {
    if (this.#stopped) return;
    const concurrency = Math.max(1, this.#deps.settings().concurrency);
    for (const [key, job] of this.#pending) {
      if (this.#running.size >= concurrency) break;
      // One job per project or workspace at a time.
      if (this.#running.has(key)) continue;
      // Deletes free memory and disk: they go even while the governor holds.
      if (job.kind !== "delete" && this.#deps.held()) {
        this.#retryHeld();
        continue;
      }
      this.#pending.delete(key);
      this.#running.set(key, job);
      void this.#run(job).finally(() => {
        this.#running.delete(key);
        this.#pump();
        this.#settleIdle();
      });
    }
    this.#settleIdle();
  }

  #retryHeld(): void {
    if (this.#heldTimer) return;
    this.#heldTimer = setTimeout(() => {
      this.#heldTimer = null;
      this.#pump();
    }, this.#t.heldRetryMs);
    this.#heldTimer.unref?.();
  }

  #settleIdle(): void {
    // Held jobs keep the queue busy, but nothing will move until the
    // governor lets go: tests and shutdown wait for running work only then.
    const onlyHeld = this.#running.size === 0 && this.#retryTimers.size === 0 && this.#pending.size > 0 && this.#deps.held();
    if (!this.#idleNow() && !onlyHeld) return;
    for (const resolve of this.#idle.splice(0)) resolve();
  }

  #later(job: Job, delayMs: number): void {
    const timer = setTimeout(() => {
      this.#retryTimers.delete(timer);
      this.#push(job);
      this.#settleIdle();
    }, delayMs);
    timer.unref?.();
    this.#retryTimers.add(timer);
  }

  async #run(job: Job): Promise<void> {
    const started = performance.now();
    let outcome = "ok";
    try {
      if (job.kind === "index") outcome = await this.#runIndex(job);
      else if (job.kind === "delete") await this.#runDelete(job);
      else outcome = await this.#runCross(job);
    } catch (error) {
      outcome = "error";
      this.#deps.log?.("code index job failed", { job: jobKey(job), error: error instanceof Error ? error.message : String(error) });
    } finally {
      jobsTotal.inc({ kind: job.kind, outcome });
      jobSeconds.observe({ kind: job.kind }, (performance.now() - started) / 1000);
    }
  }

  async #runIndex(job: Extract<Job, { kind: "index" }>): Promise<string> {
    const project = await this.#project(job.projectId);
    if (!project || !project.enabled || this.unavailable()) return "skipped";
    const settings = this.#deps.settings();
    const name = codeIndexProjectName(job.projectId);
    const head = await this.#deps.head(project.root).catch(() => null);
    await this.#upsert(job.projectId, { state: "indexing" }, project.root);
    this.#progress.delete(job.projectId);
    this.#deps.onChange?.(project.workspaceId);

    const fail = async (message: string, detail: unknown, retryable: boolean): Promise<string> => {
      this.#progress.delete(job.projectId);
      if (retryable && job.attempt < RETRIES) {
        await this.#upsert(job.projectId, { state: "queued", lastError: detail }, project.root);
        this.#later({ ...job, attempt: job.attempt + 1 }, this.#t.retryBaseMs * 2 ** job.attempt);
        this.#deps.onChange?.(project.workspaceId);
        return "retry";
      }
      // A previous index still serves (CBM keeps it on a failed reindex): stale, not error.
      const [row] = await this.#deps.db
        .select({ indexedAt: codeIndexProjects.indexedAt })
        .from(codeIndexProjects)
        .where(eq(codeIndexProjects.projectId, job.projectId))
        .limit(1);
      await this.#upsert(job.projectId, { state: row?.indexedAt ? "stale" : "error", lastError: detail }, project.root);
      this.#deps.log?.("code index failed", { projectId: job.projectId, error: message });
      this.#deps.onChange?.(project.workspaceId);
      return "error";
    };

    const args = { repo_path: project.root, name, mode: settings.mode };
    let started: Awaited<ReturnType<CbmClient["call"]>>;
    try {
      started = await this.#deps.client.call("index_repository", { ...args, async: true });
    } catch (error) {
      const e = error instanceof CodeIndexError ? error : new CodeIndexError(String(error), true);
      return fail(e.message, { message: e.message }, e.retryable);
    }
    if (started.isError) {
      const error = cbmError(started.text);
      return fail(error.message, error.detail, error.retryable);
    }

    // Poll until the job ends or runs out of time.
    const deadline = this.#now + settings.maxDurationSec * 1000;
    let status: Record<string, unknown> | null = statusOf(started.text);
    while (!this.#stopped) {
      const state = str(status?.state);
      if (state === "succeeded") break;
      if (state === "failed" || state === "cancelled") {
        const error = isObject(status?.error) ? status.error : { message: str(status?.error) ?? `the index ${state}` };
        const parsed = cbmError(JSON.stringify(error));
        return fail(parsed.message, error, state === "failed" && parsed.retryable);
      }
      if (this.#now > deadline) {
        // CBM takes no cancel over MCP: stopping the daemon ends the job.
        await this.#deps.client.restart().catch(() => undefined);
        return fail(`took longer than ${settings.maxDurationSec} s`, { code: "duration_exceeded", maxDurationSec: settings.maxDurationSec }, false);
      }
      await sleep(this.#t.pollMs);
      if (this.#stopped) return "stopped";
      try {
        const polled = await this.#deps.client.call("index_repository", { ...args, status: true });
        if (polled.isError) {
          const error = cbmError(polled.text);
          if (!error.retryable) return fail(error.message, error.detail, false);
          continue;
        }
        status = statusOf(polled.text);
        const percent = num(status?.progress) ?? num(status?.percent);
        if (percent !== null) this.#progress.set(job.projectId, Math.max(0, Math.min(100, Math.round(percent))));
      } catch (error) {
        // The process restarted: the daemon's job may still be running; keep polling until the deadline.
        if (error instanceof CodeIndexError && error.retryable) continue;
        throw error;
      }
    }
    if (this.#stopped) return "stopped";

    const counts = await this.#deps.client
      .call("index_status", { project: name, format: "json" })
      .then((result) => (result.isError ? null : parseJson(result.text)))
      .catch(() => null);
    const sizeBytes = await fileBytes(join(this.#deps.cacheDir, `${name}.db`));
    this.#progress.delete(job.projectId);
    await this.#upsert(
      job.projectId,
      {
        state: "ready",
        indexedSha: head,
        indexedAt: new Date(this.#now),
        nodes: isObject(counts) ? num(counts.nodes) : null,
        edges: isObject(counts) ? num(counts.edges) : null,
        sizeBytes,
        lastError: null,
      },
      project.root,
    );
    this.#deps.onChange?.(project.workspaceId);
    if (project.linkable) this.#scheduleCross(project.workspaceId, this.#t.crossDebounceMs);
    // Moved while it was indexing: go again.
    const now = await this.#deps.head(project.root).catch(() => null);
    if (now && head && now !== head) await this.index(job.projectId, "head moved while indexing");
    return "ok";
  }

  async #runDelete(job: Extract<Job, { kind: "delete" }>): Promise<void> {
    if (this.#deps.probe().ok === false) return;
    const result = await this.#deps.client.call("delete_project", { project: job.cbmName });
    if (result.isError && !/not found|no such|unknown project|does not exist/i.test(result.text)) {
      this.#deps.log?.("code index delete failed", { project: job.cbmName, error: cbmError(result.text).message });
    }
  }

  #scheduleCross(workspaceId: string, delayMs: number): void {
    if (this.#stopped) return;
    const existing = this.#crossTimers.get(workspaceId);
    if (existing) {
      clearTimeout(existing);
      this.#retryTimers.delete(existing);
    }
    const timer = setTimeout(() => {
      this.#crossTimers.delete(workspaceId);
      this.#retryTimers.delete(timer);
      this.#push({ kind: "cross", workspaceId, attempt: 0 });
      this.#settleIdle();
    }, delayMs);
    timer.unref?.();
    this.#crossTimers.set(workspaceId, timer);
    this.#retryTimers.add(timer);
  }

  async #runCross(job: Extract<Job, { kind: "cross" }>): Promise<string> {
    const [workspace] = await this.#deps.db
      .select({ kind: workspaces.kind, agentSettings: workspaces.agentSettings })
      .from(workspaces)
      .where(eq(workspaces.id, job.workspaceId))
      .limit(1);
    if (!workspace || workspace.kind !== "project") return "skipped";
    const settings = readAgentSettings(workspace.agentSettings).codeIndex;
    if (!settings.enabled || !settings.linkProjects) return "skipped";
    const serving = (await this.#servingProjects(job.workspaceId)).filter((p) => p.rootPath);
    if (serving.length < 2) return "skipped";
    await this.#upsertCross(job.workspaceId, { crossState: "running" });
    this.#deps.onChange?.(job.workspaceId);
    const maxMs = this.#deps.settings().maxDurationSec * 1000;
    const outcomes: Record<string, unknown> = {};
    let failed: { message: string; detail: unknown; retryable: boolean } | null = null;
    let failures = 0;
    // Each project as the source, the rest as targets: CBM links a source
    // with each target and replaces the source's earlier cross edges.
    for (const source of serving) {
      const targets = serving.filter((p) => p.id !== source.id).map((p) => p.cbmName);
      try {
        const result = await this.#deps.client.call(
          "index_repository",
          { repo_path: source.rootPath, name: source.cbmName, mode: "cross-repo-intelligence", target_projects: targets },
          { timeoutMs: maxMs },
        );
        if (result.isError) {
          failed = cbmError(result.text);
          failures++;
          outcomes[source.name] = failed.detail;
          continue;
        }
        outcomes[source.name] = parseJson(result.text) ?? { text: result.text.slice(0, 500) };
      } catch (error) {
        const e = error instanceof CodeIndexError ? error : new CodeIndexError(String(error), true);
        failed = { message: e.message, detail: { message: e.message }, retryable: e.retryable };
        failures++;
        outcomes[source.name] = failed.detail;
      }
    }
    if (failed && failed.retryable && job.attempt < RETRIES) {
      await this.#upsertCross(job.workspaceId, { crossState: "queued", crossOutcome: outcomes });
      this.#later({ ...job, attempt: job.attempt + 1 }, this.#t.retryBaseMs * 2 ** job.attempt);
      return "retry";
    }
    let edges = 0;
    for (const project of serving) {
      const status = await this.#deps.client
        .call("index_status", { project: project.cbmName, format: "json" })
        .then((result) => (result.isError ? null : parseJson(result.text)))
        .catch(() => null);
      const cross = isObject(status) && isObject(status.cross_repo) ? status.cross_repo : null;
      edges += num(cross?.total_cross_edges) ?? 0;
    }
    this.#links.delete(job.workspaceId);
    await this.#upsertCross(job.workspaceId, {
      crossState: failures === serving.length ? "error" : "ready",
      crossRanAt: new Date(this.#now),
      // Each link is written into both projects' graphs: count it once.
      crossEdges: Math.round(edges / 2),
      crossOutcome: outcomes,
    });
    this.#deps.onChange?.(job.workspaceId);
    return failed ? "partial" : "ok";
  }

  // -- Rows ----------------------------------------------------------------

  async #project(projectId: string) {
    const [row] = await this.#deps.db
      .select({ id: projects.id, workspaceId: projects.workspaceId, kind: workspaces.kind, agentSettings: workspaces.agentSettings })
      .from(projects)
      .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
      .where(eq(projects.id, projectId))
      .limit(1);
    if (!row) return null;
    const settings = readAgentSettings(row.agentSettings).codeIndex;
    const count = row.kind === "project" && settings.linkProjects
      ? (await this.#deps.db.select({ id: projects.id }).from(projects).where(eq(projects.workspaceId, row.workspaceId))).length
      : 0;
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      root: projectRoot(this.#deps.workspaceRoot, row.id),
      enabled: settings.enabled,
      linkable: count >= 2,
    };
  }

  async #upsert(
    projectId: string,
    fields: Partial<{
      state: CodeIndexState;
      indexedSha: string | null;
      indexedAt: Date | null;
      nodes: number | null;
      edges: number | null;
      sizeBytes: number | null;
      lastError: unknown;
    }>,
    rootPath: string,
  ): Promise<void> {
    const values = { ...fields, updatedAt: new Date() };
    await this.#deps.db
      .insert(codeIndexProjects)
      .values({ projectId, cbmName: codeIndexProjectName(projectId), rootPath, ...values })
      .onConflictDoUpdate({ target: codeIndexProjects.projectId, set: { rootPath, ...values } })
      // The project went while the job ran: its row cannot be written.
      .catch((error: unknown) => {
        if (!/foreign key/i.test(String((error as { message?: unknown })?.message ?? error))) throw error;
      });
  }

  async #upsertCross(
    workspaceId: string,
    fields: Partial<{ crossState: string; crossRanAt: Date; crossEdges: number; crossOutcome: unknown }>,
  ): Promise<void> {
    const values = { ...fields, updatedAt: new Date() };
    await this.#deps.db
      .insert(codeIndexWorkspaces)
      .values({ workspaceId, ...values })
      .onConflictDoUpdate({ target: codeIndexWorkspaces.workspaceId, set: values })
      .catch((error: unknown) => {
        if (!/foreign key/i.test(String((error as { message?: unknown })?.message ?? error))) throw error;
      });
  }

  /** The `ucch_*` project names with a database in the cache. */
  async #cachedProjects(): Promise<string[]> {
    const names = await readdir(this.#deps.cacheDir).catch(() => [] as string[]);
    return names.filter((name) => /^ucch_.+\.db$/.test(name)).map((name) => name.slice(0, -3));
  }
}

/** `index_repository`'s status (or start) answer as an object. */
function statusOf(text: string): Record<string, unknown> | null {
  const json = parseJson(text);
  if (!isObject(json)) return null;
  // Some answers wrap the job: { job: { state } }.
  if (!str(json.state) && isObject(json.job)) return json.job;
  // A synchronous answer (no daemon job) has no state but reports success.
  if (!str(json.state) && (json.status === "indexed" || json.status === "ok" || num(json.nodes) !== null)) return { ...json, state: "succeeded" };
  return json;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function fileBytes(path: string): Promise<number | null> {
  let total = 0;
  let found = false;
  for (const suffix of ["", "-wal", "-shm"]) {
    const s = await stat(path + suffix).catch(() => null);
    if (s?.isFile()) {
      total += s.size;
      found = true;
    }
  }
  return found ? total : null;
}

async function folderBytes(path: string, depth = 0): Promise<number> {
  if (depth > 6) return 0;
  let total = 0;
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) total += await folderBytes(child, depth + 1);
    else if (entry.isFile()) total += (await stat(child).catch(() => null))?.size ?? 0;
  }
  return total;
}

/** Exported for the routes: whether a project belongs to a workspace. */
export async function projectInWorkspace(db: Database, projectId: string, workspaceId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.workspaceId, workspaceId)))
    .limit(1);
  return Boolean(row);
}
