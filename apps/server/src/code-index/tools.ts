import { execFile } from "node:child_process";
import { stat } from "@ucch/workspace-fs/fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { projects, threads, workspaces, type Database } from "@ucch/db";
import { pageOutput } from "../agent-database-output.js";
import type { OutputStore, ToolResult } from "@ucch/agent";
import {
  CODE_INDEX_DEFAULT_HITS,
  CODE_INDEX_DEFAULT_TOKENS,
  CodeIndexToolArgs,
  codeIndexProjectName,
  codeIndexServes,
  isCodeIndexTool,
  readAgentSettings,
  type CodeIndexState,
  type CodeIndexToolName,
  type WorkspacePermission,
} from "@ucch/protocol";
import { registry as metrics } from "../metrics.js";
import { treeFor } from "../trees.js";
import { CodeIndexError, type CbmToolResult } from "./cbm-client.js";
import { cbmError, findTables, isObject, num, parseJson, startLine, str, type JsonObject, type Row } from "./cbm-json.js";
import { queryLinks, type LinkProject } from "./links.js";
import { PathGuard } from "./paths.js";

/**
 * The server's half of the `code_*` tools (plan7 §5): the security
 * boundary between an agent and the code index. Every harness's call lands
 * here, named by its session alone.
 *
 *  1. The session decides the workspace, the project and the person; the
 *     person must still be able to see the workspace.
 *  2. `project` is a name looked up among that workspace's projects only,
 *     and turned into the CBM name here. No argument reaches CBM as given:
 *     the schema drops every key it does not name, and CBM's arguments are
 *     built from scratch.
 *  3. Every path in an answer must resolve inside that project's checkout,
 *     and every cross-project edge must have both ends in the workspace.
 *  4. The session's own changes are laid over the index: files it changed
 *     since the indexed commit are marked, and `code_search` also searches
 *     them directly, so the index never hides the agent's own edits.
 *  5. The answer is compact text, capped at `max_tokens`.
 */

/** The index as the tools need to see it: one row per project. */
export interface IndexRow {
  state: CodeIndexState;
  indexedAt: Date | string | null;
  indexedSha: string | null;
  rootPath: string;
}

export interface CodeIndexToolsDeps {
  outputs?: OutputStore;
  db: Database;
  call(name: string, args: Record<string, unknown>, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<CbmToolResult>;
  workspaceRoot: string;
  workspaceAllows(workspaceId: string, userId: string, permission: WorkspacePermission): Promise<boolean>;
  /** Null when the feature is on; else why it is not (no binary, switched off by an admin). */
  unavailable(): string | null;
  rows(projectIds: readonly string[]): Promise<Map<string, IndexRow>>;
  /** Runs git in a checkout; resolves stdout. Tests stub it. */
  git?(cwd: string, args: string[]): Promise<string>;
  /** Runs rg in a checkout; resolves stdout (exit 1, no match, is ""). Tests stub it. */
  rg?(cwd: string, args: string[]): Promise<string>;
  /** Links of a workspace, cached by the service. */
  links?(workspaceId: string, projects: readonly LinkProject[]): ReturnType<typeof queryLinks>;
}

const callSeconds = metrics.histogram("code_index_call_seconds", "code_* tool calls, by tool and outcome", undefined, ["tool", "outcome"]);
const resultTokens = metrics.counter("code_index_result_tokens_total", "Tokens (bytes / 4) the code_* tools answered with, by tool", ["tool"]);

/** CBM's own call deadline inside a tool: the bridge waits 30 s in all. */
const CBM_TIMEOUT_MS = 20_000;
/** How long one session's changed files are reused across a burst of calls. */
const DRIFT_TTL_MS = 3_000;
const DRIFT_NOTE = "(changed in this session: read the file for current code)";
const MAX_CHANGED_FILES = 2_000;
const MAX_RG_FILES = 300;

class Refusal extends Error {}

interface Source {
  threadId: string;
  userId: string;
  workspaceId: string;
  workspaceKind: string;
  enabled: boolean;
  linkProjects: boolean;
  projectId: string;
  worktree: string;
}

interface Target {
  id: string;
  name: string;
  hash: string;
  cbm: string;
  self: boolean;
  guard: PathGuard;
  row: IndexRow;
}

interface Context {
  source: Source;
  target: Target;
  /** Repository-relative files this session changed since the index, for its own project; empty for another's. */
  changed: ReadonlySet<string>;
  limit: number;
  maxBytes: number;
  signal?: AbortSignal | undefined;
}

const execText = (file: string) => (cwd: string, args: string[]): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(file, args, { cwd, timeout: 10_000, maxBuffer: 8 * 1024 * 1024, encoding: "utf8" }, (error, stdout) => {
      // rg exits 1 for "no match"; that is an empty answer, not a failure.
      if (error && !(file === "rg" && (error as { code?: unknown }).code === 1)) reject(error);
      else resolve(String(stdout ?? ""));
    });
  });

export class CodeIndexTools {
  readonly #drift = new Map<string, { at: number; sha: string | null; worktree: string; files: Set<string> }>();

  constructor(private readonly deps: CodeIndexToolsDeps) {}

  /** Forgets a session's changed files: its worktree is gone. */
  forgetSession(threadId: string): void {
    this.#drift.delete(threadId);
  }

  /** Forgets the changed files of every session in this worktree. */
  forgetWorktree(worktree: string): void {
    for (const [threadId, entry] of this.#drift) if (entry.worktree === worktree) this.#drift.delete(threadId);
  }

  async call(threadId: string, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    const started = performance.now();
    let outcome = "ok";
    try {
      if (!isCodeIndexTool(name)) throw new Refusal(`There is no code index tool called ${JSON.stringify(name)}.`);
      const parsed = CodeIndexToolArgs[name].safeParse(args ?? {});
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new Refusal(`${name}: ${issue ? `${issue.path.join(".") || "arguments"}: ${issue.message}` : "invalid arguments"}. Check the tool schema and correct the arguments.`);
      }
      const unavailable = this.deps.unavailable();
      if (unavailable) throw new Refusal(`The code index is unavailable (${unavailable}); use grep and read.`);
      const source = await this.#source(threadId);
      if (!(await this.deps.workspaceAllows(source.workspaceId, source.userId, "workspace.view"))) {
        throw new Refusal("This session's person can no longer see this workspace. Ask the owner about access.");
      }
      if (!source.enabled) throw new Refusal("The code index is off in this workspace; use grep and read.");
      const content = await this.#dispatch(source, name, parsed.data as Record<string, unknown>, signal);
      resultTokens.inc({ tool: name }, Math.ceil(Buffer.byteLength(content) / 4));
      return { content, isError: false };
    } catch (error) {
      if (error instanceof Refusal) {
        outcome = "refused";
        return { content: error.message, isError: true };
      }
      if (error instanceof CodeIndexError) {
        outcome = "error";
        return { content: `The code index could not answer (${error.message}); use grep and read.`, isError: true };
      }
      outcome = "error";
      throw error;
    } finally {
      callSeconds.observe({ tool: name, outcome }, (performance.now() - started) / 1000);
    }
  }

  async #source(threadId: string): Promise<Source> {
    const [row] = await this.deps.db
      .select({
        projectId: threads.projectId,
        hash: threads.hash,
        worktreeState: threads.worktreeState,
        treeHash: threads.treeHash,
        createdBy: threads.createdByUserId,
        creator: projects.userId,
        workspaceId: projects.workspaceId,
        workspaceKind: workspaces.kind,
        agentSettings: workspaces.agentSettings,
      })
      .from(threads)
      .innerJoin(projects, eq(projects.id, threads.projectId))
      .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
      .where(eq(threads.id, threadId))
      .limit(1);
    if (!row) throw new Refusal("This session is gone. Open a new session.");
    const settings = readAgentSettings(row.agentSettings).codeIndex;
    return {
      threadId,
      userId: row.createdBy ?? row.creator,
      workspaceId: row.workspaceId,
      workspaceKind: row.workspaceKind,
      enabled: settings.enabled,
      linkProjects: settings.linkProjects,
      projectId: row.projectId,
      worktree: treeFor(this.deps.workspaceRoot, row.projectId, {
        projectId: row.projectId,
        hash: row.hash,
        worktreeState: row.worktreeState,
        treeHash: row.treeHash,
      }),
    };
  }

  async #workspaceProjects(workspaceId: string) {
    return this.deps.db
      .select({ id: projects.id, name: projects.name, hash: projects.hash })
      .from(projects)
      .where(eq(projects.workspaceId, workspaceId))
      .orderBy(projects.createdAt);
  }

  async #dispatch(source: Source, name: CodeIndexToolName, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    const list = await this.#workspaceProjects(source.workspaceId);
    const rows = await this.deps.rows(list.map((project) => project.id));
    if (name === "code_links") return this.#links(source, list, rows, args);

    const wanted = str(args.project);
    let project = list.find((p) => p.id === source.projectId);
    if (wanted) {
      const lower = wanted.toLowerCase();
      // Only this workspace's projects: a name from anywhere else is not found.
      const matches = list.filter((p) => p.name.toLowerCase() === lower || p.hash.toLowerCase() === lower);
      if (matches.length !== 1) {
        const names = list.map((p) => p.name).join(", ");
        throw new Refusal(
          matches.length > 1
            ? `More than one project in this workspace is named ${JSON.stringify(wanted)}; pass its hash instead. Projects: ${list.filter((p) => p.name.toLowerCase() === lower).map((p) => `${p.name} (${p.hash})`).join(", ")}.`
            : `No such project in this workspace: ${JSON.stringify(wanted)}. Projects: ${names}.`,
        );
      }
      project = matches[0];
    }
    if (!project) throw new Refusal("This session's project is gone. Open a session in an existing project.");
    const row = rows.get(project.id);
    if (!row || !codeIndexServes({ state: row.state, indexedAt: row.indexedAt })) {
      const why = row?.state === "error" ? "has no index: its last index failed" : "is still building";
      throw new Refusal(`The index for ${project.name} ${why}; use grep and read.`);
    }
    const self = project.id === source.projectId;
    const target: Target = {
      id: project.id,
      name: project.name,
      hash: project.hash,
      cbm: codeIndexProjectName(project.id),
      self,
      guard: new PathGuard(row.rootPath),
      row,
    };
    const ctx: Context = {
      source,
      target,
      changed: self ? await this.#changedFiles(source, row.indexedSha) : new Set(),
      limit: Math.min(num(args.limit) ?? (name === "code_search" ? 30 : CODE_INDEX_DEFAULT_HITS), 30),
      maxBytes: (num(args.max_tokens) ?? CODE_INDEX_DEFAULT_TOKENS) * 4,
      signal,
    };
    switch (name) {
      case "code_search":
        return this.#search(ctx, args);
      case "code_symbol":
        return this.#symbol(ctx, args);
      case "code_outline":
        return this.#outline(ctx, args);
      case "code_trace":
        return this.#trace(ctx, args);
      case "code_architecture":
        return this.#architecture(ctx, args);
      case "code_impact":
        return this.#impact(ctx, args);
    }
  }

  // -- CBM ---------------------------------------------------------------

  async #cbm(ctx: Context, tool: string, args: Record<string, unknown>): Promise<unknown> {
    // The project is always the server's: whatever the agent sent is gone.
    const result = await this.deps.call(tool, { ...args, project: ctx.target.cbm }, { timeoutMs: CBM_TIMEOUT_MS, ...(ctx.signal ? { signal: ctx.signal } : {}) });
    if (result.isError) {
      const error = cbmError(result.text);
      throw new Refusal(`${tool.replace(/_/g, " ")}: ${error.message}. Narrow the request or use grep and read.`);
    }
    return parseJson(result.text) ?? { text: result.text };
  }

  // -- The drift layer ---------------------------------------------------

  async #changedFiles(source: Source, indexedSha: string | null): Promise<Set<string>> {
    const cached = this.#drift.get(source.threadId);
    if (cached && cached.sha === indexedSha && Date.now() - cached.at < DRIFT_TTL_MS) return cached.files;
    const git = this.deps.git ?? execText("git");
    const files = new Set<string>();
    const add = (out: string) => {
      for (const file of out.split("\u0000")) if (file && files.size < MAX_CHANGED_FILES) files.add(file);
    };
    // The worktree against the indexed commit: committed, staged and unstaged together.
    const base = indexedSha && /^[0-9a-f]{7,64}$/i.test(indexedSha) ? indexedSha : "HEAD";
    await git(source.worktree, ["diff", "--name-only", "--no-renames", "-z", base, "--"])
      .then(add)
      .catch(() => git(source.worktree, ["diff", "--name-only", "--no-renames", "-z", "HEAD", "--"]).then(add).catch(() => undefined));
    await git(source.worktree, ["ls-files", "--others", "--exclude-standard", "-z"]).then(add).catch(() => undefined);
    this.#drift.set(source.threadId, { at: Date.now(), sha: indexedSha, worktree: source.worktree, files });
    return files;
  }

  #mark(ctx: Context, file: string): string {
    return ctx.changed.has(file) ? `  ${DRIFT_NOTE}` : "";
  }

  /** `project:path:line` for another project, `path:line` for the session's own. */
  #loc(ctx: Context, file: string, line: number | null): string {
    return `${ctx.target.self ? "" : `${ctx.target.name}:`}${file}${line ? `:${line}` : ""}`;
  }

  #header(ctx: Context): string {
    return ctx.target.self ? "" : `Project ${ctx.target.name} (paths are relative to its root; you cannot edit it).`;
  }

  // -- The tools -----------------------------------------------------------

  async #search(ctx: Context, args: Record<string, unknown>): Promise<string> {
    const query = String(args.query);
    const detailed = args.response_format === "detailed";
    const kind = str(args.kind) ?? "auto";
    const path = str(args.path);
    const tokens = Math.max(128, Math.floor(ctx.maxBytes / 4));
    const hits: { file: string; line: number | null; text: string }[] = [];
    const seen = new Set<string>();
    const push = (file: string, line: number | null, text: string) => {
      const key = `${file}:${line ?? ""}`;
      if (seen.has(key)) return;
      seen.add(key);
      hits.push({ file, line, text: !detailed && text.length > 160 ? text.slice(0, 160) + "…" : text });
    };

    if (kind === "auto" || kind === "symbol") {
      const json = await this.#cbm(ctx, "search_graph", {
        query,
        limit: ctx.limit,
        format: "json",
        fields: ["signature"],
        max_output_tokens: tokens,
        ...(str(args.label) ? { label: str(args.label) } : {}),
        ...(path ? { file_pattern: path } : {}),
      });
      for (const row of rowsOf(json)) {
        const file = ctx.target.guard.relative(str(row.file) ?? str(row.file_path));
        if (!file) continue;
        const signature = detailed ? oneLine(str(row.signature)) : null;
        push(file, startLine(row), [str(row.label), str(row.qn) ?? str(row.name), signature].filter(Boolean).join("  "));
      }
    }
    if (kind === "auto" || kind === "text") {
      const json = await this.#cbm(ctx, "search_code", {
        pattern: query,
        mode: "compact",
        result_limit: ctx.limit,
        format: "json",
        max_output_tokens: tokens,
        ...(path ? { file_pattern: path } : {}),
      }).catch((error: unknown) => {
        // The symbol half already answered: a text search CBM refused (a
        // pattern it cannot take) only leaves that half.
        if (kind === "auto" && error instanceof Refusal) return null;
        throw error;
      });
      for (const row of rowsOf(json)) {
        const file = ctx.target.guard.relative(str(row.file) ?? str(row.file_path));
        if (!file) continue;
        const match = firstMatch(row.matches);
        push(file, match?.line ?? startLine(row), [str(row.label), str(row.qn), match?.text ? `| ${match.text}` : null].filter(Boolean).join("  "));
      }
    }

    const lines = [this.#header(ctx)].filter(Boolean);
    const entries = new Set<number>();
    for (const hit of hits.slice(0, ctx.limit)) {
      entries.add(lines.length);
      lines.push(`${this.#loc(ctx, hit.file, hit.line)}  ${hit.text}${this.#mark(ctx, hit.file)}`);
    }
    const fresh = await this.#searchChanged(ctx, query, path);
    if (fresh.length) {
      lines.push("", "In files changed in this session (searched directly, not from the index):");
      for (const line of fresh) {
        entries.add(lines.length);
        lines.push(line);
      }
    }
    if (hits.length === 0 && fresh.length === 0) lines.push(`No hits for ${JSON.stringify(query)} in ${ctx.target.name}'s index. Try other words, kind=text, or grep.`);
    if (hits.length >= ctx.limit) lines.push(`Index limit ${ctx.limit}. ${ctx.limit < 30 ? "Raise limit up to 30 or narrow path." : "Narrow path or query."}`);
    return pageOutput(this.deps.outputs, ctx.source.threadId, "code_search", lines, entries, Math.min(ctx.limit, 20), ctx.maxBytes);
  }

  /** `rg` over this session's changed files only, so a fresh edit is found too. */
  async #searchChanged(ctx: Context, query: string, path: string | null): Promise<string[]> {
    if (!ctx.target.self || ctx.changed.size === 0) return [];
    const files: string[] = [];
    for (const file of ctx.changed) {
      if (files.length >= MAX_RG_FILES) break;
      if (path && !globMatch(path, file)) continue;
      const exists = await stat(join(ctx.source.worktree, file)).then((s) => s.isFile(), () => false);
      if (exists) files.push(file);
    }
    if (files.length === 0) return [];
    const rg = this.deps.rg ?? execText("rg");
    const out = await rg(ctx.source.worktree, [
      "--no-config",
      "--line-number",
      "--no-heading",
      "--with-filename",
      "--fixed-strings",
      "--smart-case",
      "--max-count",
      "3",
      "--max-columns",
      "200",
      "--max-columns-preview",
      "-e",
      query,
      "--",
      ...files,
    ]).catch(() => "");
    const lines: string[] = [];
    for (const line of out.split("\n")) {
      const match = /^(.+?):(\d+):(.*)$/.exec(line);
      if (!match || !files.includes(match[1]!)) continue;
      lines.push(`${match[1]}:${match[2]}  | ${match[3]!.trim().slice(0, 160)}  (changed in this session)`);
      if (lines.length >= ctx.limit) break;
    }
    return lines;
  }

  async #symbol(ctx: Context, args: Record<string, unknown>): Promise<string> {
    const name = String(args.name);
    const snippet = await this.#cbm(ctx, "get_code_snippet", {
      qualified_name: name,
      source_mode: "auto",
      format: "json",
      max_output_tokens: Math.max(128, Math.floor((ctx.maxBytes * 0.7) / 4)),
    });
    const root = isObject(snippet) ? snippet : {};
    const file = ctx.target.guard.relative(str(root.file_path) ?? str(root.file));
    if (!file) throw new Refusal(`code symbol: ${name} is not in ${ctx.target.name}'s checkout. Use code_search to locate it.`);
    const qn = str(root.qualified_name) ?? name;
    const start = num(root.start_line);
    const end = num(root.end_line);
    const lines = [this.#header(ctx)].filter(Boolean);
    lines.push(`${this.#loc(ctx, file, start)}${end && start && end > start ? `-${end}` : ""}  ${str(root.label) ?? ""}  ${qn}${this.#mark(ctx, file)}`);
    const trace = await this.#cbm(ctx, "trace_path", {
      function_name: qn,
      direction: "both",
      depth: 1,
      limit: ctx.limit,
      format: "json",
      max_output_tokens: 600,
    }).catch(() => null);
    const legs = legsOf(trace);
    const names = (rows: Row[]) => rows.filter((row) => num(row.hop) !== 0).map((row) => str(row.qn) ?? str(row.name)).filter(Boolean);
    const callers = names(legs.callers);
    const callees = names(legs.callees);
    lines.push(`callers (${num(root.callers) ?? callers.length}): ${callers.slice(0, ctx.limit).join(", ") || "none indexed"}`);
    lines.push(`callees (${num(root.callees) ?? callees.length}): ${callees.slice(0, ctx.limit).join(", ") || "none indexed"}`);
    const source = str(root.source);
    if (source) {
      lines.push("", ctx.changed.has(file) ? `Source as indexed ${DRIFT_NOTE}:` : "Source:", source);
      if (root.source_truncated === true && num(root.next_start_line)) lines.push(`… more from line ${num(root.next_start_line)}: read the file.`);
    }
    return cap(lines, ctx.maxBytes);
  }

  async #outline(ctx: Context, args: Record<string, unknown>): Promise<string> {
    const path = ctx.target.guard.input(String(args.path));
    if (!path) throw new Refusal(`code outline: ${JSON.stringify(args.path)} is not inside ${ctx.target.name}. Pass a repository-relative path.`);
    const directory = await stat(join(ctx.target.guard.root, path)).then((s) => s.isDirectory(), () => false);
    const lines = [this.#header(ctx)].filter(Boolean);
    if (!directory) {
      const json = await this.#cbm(ctx, "get_file_outline", { file_path: path, limit: Math.min(200, ctx.limit * 4), format: "json" });
      const rows = rowsOf(json);
      lines.push(`${this.#loc(ctx, path, null)}${this.#mark(ctx, path)}`);
      for (const row of rows) lines.push(`  ${startLine(row) ?? "?"}  ${str(row.label) ?? ""}  ${str(row.name) ?? str(row.qn) ?? "?"}`);
      if (rows.length === 0) lines.push("  (no declarations indexed)");
      const total = isObject(json) ? num(json.total) : null;
      if (total && total > rows.length) lines.push(`  … ${total - rows.length} more; read the file.`);
      return cap(lines, ctx.maxBytes);
    }
    const pattern = path === "." ? "**" : `${path}/**`;
    const json = await this.#cbm(ctx, "search_graph", { file_pattern: pattern, limit: Math.min(200, ctx.limit * 4), format: "json", exclude_entry_points: false });
    const byFile = new Map<string, string[]>();
    for (const row of rowsOf(json)) {
      const file = ctx.target.guard.relative(str(row.file) ?? str(row.file_path));
      if (!file) continue;
      const entries = byFile.get(file) ?? [];
      entries.push(`  ${startLine(row) ?? "?"}  ${str(row.label) ?? ""}  ${str(row.name) ?? str(row.qn) ?? "?"}`);
      byFile.set(file, entries);
    }
    for (const [file, entries] of [...byFile].sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`${this.#loc(ctx, file, null)}${this.#mark(ctx, file)}`, ...entries);
    }
    if (byFile.size === 0) lines.push(`No declarations indexed under ${path}.`);
    return cap(lines, ctx.maxBytes);
  }

  async #trace(ctx: Context, args: Record<string, unknown>): Promise<string> {
    const name = String(args.name);
    const direction = str(args.direction) ?? "both";
    const json = await this.#cbm(ctx, "trace_path", {
      function_name: name,
      direction: direction === "callers" ? "inbound" : direction === "callees" ? "outbound" : "both",
      depth: num(args.depth) ?? 2,
      mode: str(args.mode) ?? "calls",
      limit: ctx.limit,
      format: "json",
      max_output_tokens: Math.max(128, Math.floor(ctx.maxBytes / 4)),
    });
    const root = isObject(json) ? json : {};
    const legs = legsOf(json);
    const lines = [this.#header(ctx)].filter(Boolean);
    for (const [leg, label] of [
      ["callers", "Callers"],
      ["callees", "Callees"],
    ] as const) {
      const rows = legs[leg].filter((row) => num(row.hop) !== 0);
      if (direction !== "both" && leg !== direction) continue;
      const total = num(root[`${leg}_total`]);
      lines.push(`${label} of ${str(root.function) ?? name}${total !== null ? ` (${total}${root[`${leg}_total_relation`] === "gte" ? "+" : ""})` : ""}:`);
      for (const row of rows.slice(0, ctx.limit)) lines.push(`  hop ${num(row.hop) ?? "?"}  ${str(row.qn) ?? str(row.name)}`);
      if (rows.length === 0) lines.push("  none indexed");
    }
    if (root.has_more === true || root.truncated === true) lines.push("… more: raise limit or depth, or narrow with code_symbol.");
    return cap(lines, ctx.maxBytes);
  }

  async #architecture(ctx: Context, args: Record<string, unknown>): Promise<string> {
    const path = str(args.path) ? ctx.target.guard.input(String(args.path)) : null;
    if (str(args.path) && !path) throw new Refusal(`code architecture: ${JSON.stringify(args.path)} is not inside ${ctx.target.name}. Pass a repository-relative path.`);
    const json = await this.#cbm(ctx, "get_architecture", {
      aspects: ["languages", "packages", "entry_points", "routes", "clusters"],
      format: "json",
      ...(path && path !== "." ? { path } : {}),
    });
    const lines = [this.#header(ctx), `Architecture of ${ctx.target.name}${path && path !== "." ? ` under ${path}` : ""}:`].filter(Boolean);
    renderGeneric(json, ctx.target.guard, lines, "", 0);
    return cap(lines, ctx.maxBytes);
  }

  async #impact(ctx: Context, args: Record<string, unknown>): Promise<string> {
    const symbols = new Set<string>((Array.isArray(args.symbols) ? args.symbols : []).map(String));
    let files = (Array.isArray(args.files) ? args.files : []).map(String);
    const fromSession = symbols.size === 0 && files.length === 0;
    if (fromSession) {
      if (!ctx.target.self) throw new Refusal("code impact: name files or symbols for another project.");
      files = [...ctx.changed];
      if (files.length === 0) return "This session has changed no files since the index; name files or symbols.";
    }
    const lines = [this.#header(ctx)].filter(Boolean);
    const skipped: string[] = [];
    for (const raw of files.slice(0, 8)) {
      const file = ctx.target.guard.input(raw);
      if (!file) {
        skipped.push(raw);
        continue;
      }
      const json = await this.#cbm(ctx, "get_file_outline", { file_path: file, limit: 40, format: "json" }).catch(() => null);
      for (const row of rowsOf(json)) {
        const label = str(row.label) ?? "";
        if (!/^(Function|Method|Class|Interface|Struct|Trait|Enum|Type)/.test(label)) continue;
        const qn = str(row.qn) ?? str(row.name);
        if (qn) symbols.add(qn);
        if (symbols.size >= 12) break;
      }
    }
    if (symbols.size === 0) {
      return [...lines, `No indexed symbols in ${files.length ? files.join(", ") : "those files"}${fromSession ? " (new files are not in the index yet)" : ""}.`].join("\n");
    }
    const affected = new Map<string, { hop: number; test: boolean; of: Set<string> }>();
    for (const symbol of [...symbols].slice(0, 12)) {
      const json = await this.#cbm(ctx, "trace_path", {
        function_name: symbol,
        direction: "inbound",
        depth: num(args.depth) ?? 2,
        include_tests: true,
        limit: 50,
        format: "json",
        max_output_tokens: 1200,
      }).catch(() => null);
      for (const row of legsOf(json).callers) {
        const hop = num(row.hop) ?? 0;
        const qn = str(row.qn) ?? str(row.name);
        if (!qn || hop === 0 || symbols.has(qn)) continue;
        const entry = affected.get(qn) ?? { hop, test: row.test === true, of: new Set<string>() };
        entry.hop = Math.min(entry.hop, hop);
        entry.test ||= row.test === true;
        entry.of.add(symbol.split(".").pop() ?? symbol);
        affected.set(qn, entry);
      }
    }
    const tests = [...affected.values()].filter((entry) => entry.test).length;
    lines.push(
      `Changing ${symbols.size} symbol${symbols.size === 1 ? "" : "s"}${fromSession ? " in the files this session changed" : ""} reaches ${affected.size} caller${affected.size === 1 ? "" : "s"}${tests ? ` (${tests} in tests)` : ""}:`,
    );
    const sorted = [...affected].sort(([, a], [, b]) => a.hop - b.hop || Number(b.test) - Number(a.test));
    for (const [qn, entry] of sorted.slice(0, ctx.limit)) {
      lines.push(`  hop ${entry.hop}${entry.test ? "  test" : ""}  ${qn}  ← ${[...entry.of].slice(0, 3).join(", ")}`);
    }
    if (sorted.length > ctx.limit) lines.push(`  … ${sorted.length - ctx.limit} more; raise limit.`);
    if (skipped.length) lines.push(`Skipped (not inside ${ctx.target.name}): ${skipped.join(", ")}`);
    return cap(lines, ctx.maxBytes);
  }

  async #links(
    source: Source,
    list: { id: string; name: string; hash: string }[],
    rows: Map<string, IndexRow>,
    args: Record<string, unknown>,
  ): Promise<string> {
    if (source.workspaceKind !== "project" || list.length < 2) return "This workspace has one project: there is nothing to link.";
    if (!source.linkProjects) return "Linking projects is off in this workspace's settings (Agents → Code index).";
    const serving: LinkProject[] = list
      .filter((project) => {
        const row = rows.get(project.id);
        return row && codeIndexServes({ state: row.state, indexedAt: row.indexedAt });
      })
      .map((project) => ({ ...project, cbmName: codeIndexProjectName(project.id), rootPath: rows.get(project.id)!.rootPath }));
    if (serving.length < 2) return "Fewer than two of this workspace's projects are indexed yet; use grep and read.";
    const limit = Math.min(num(args.limit) ?? CODE_INDEX_DEFAULT_HITS, 30);
    const maxBytes = (num(args.max_tokens) ?? CODE_INDEX_DEFAULT_TOKENS) * 4;
    const all = this.deps.links
      ? await this.deps.links(source.workspaceId, serving)
      : await queryLinks((tool, toolArgs) => this.deps.call(tool, toolArgs, { timeoutMs: CBM_TIMEOUT_MS }), serving);
    const contract = str(args.contract)?.toLowerCase() ?? null;
    const projectName = str(args.project)?.toLowerCase() ?? null;
    if (projectName && !list.some((p) => p.name.toLowerCase() === projectName || p.hash.toLowerCase() === projectName)) {
      throw new Refusal(`No such project in this workspace: ${JSON.stringify(args.project)}. Projects: ${list.map((p) => p.name).join(", ")}.`);
    }
    const matching = all.links.filter(
      (link) =>
        (!contract || link.contract.toLowerCase().includes(contract)) &&
        (!projectName ||
          [link.from, link.to].some((end) => end.projectName.toLowerCase() === projectName || end.projectHash.toLowerCase() === projectName)),
    );
    if (matching.length === 0) {
      return all.links.length === 0
        ? "No links between this workspace's projects were found in the index (it links HTTP, gRPC, GraphQL, tRPC, async and channel calls)."
        : `No links match${contract ? ` ${JSON.stringify(args.contract)}` : ""}${projectName ? ` in ${JSON.stringify(args.project)}` : ""}.`;
    }
    const lines: string[] = [];
    const own = (end: { projectId: string }) => (end.projectId === source.projectId ? " (this session)" : "");
    let last = "";
    for (const link of matching.slice(0, limit)) {
      if (link.contract !== last) {
        lines.push(link.contract);
        last = link.contract;
      }
      const end = (e: typeof link.from) => `${e.projectName}${own(e)} ${e.file}${e.line ? `:${e.line}` : ""} ${e.symbol.split(".").pop()}`;
      lines.push(`  ${end(link.from)} → ${end(link.to)}`);
    }
    if (matching.length > limit) lines.push(`… ${matching.length - limit} more; narrow with contract or project.`);
    return cap(lines, maxBytes);
  }
}

// -- Rendering ----------------------------------------------------------------

/** Every row of every table in a CBM answer. */
function rowsOf(json: unknown): Row[] {
  return findTables(json).flatMap((table) => table.rows);
}

/** A trace's two legs. */
function legsOf(json: unknown): { callers: Row[]; callees: Row[] } {
  const root = isObject(json) ? json : {};
  const leg = (key: string) => findTables(root[key], 2).flatMap((table) => table.rows);
  return { callers: leg("callers"), callees: leg("callees") };
}

function oneLine(text: string | null): string | null {
  if (!text) return null;
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
}

/** A search_code row's first matching line, whatever shape CBM gave it. */
function firstMatch(matches: unknown): { line: number | null; text: string | null } | null {
  if (!Array.isArray(matches) || matches.length === 0) return null;
  const first = matches[0];
  if (typeof first === "string") return { line: null, text: oneLine(first) };
  if (Array.isArray(first)) return { line: num(first[0]), text: oneLine(typeof first[1] === "string" ? first[1] : null) };
  if (isObject(first)) return { line: num(first.line) ?? num(first.l), text: oneLine(str(first.text) ?? str(first.content) ?? str(first.t)) };
  return null;
}

/** Keys that are CBM's own bookkeeping, not something an agent reads. */
const NOISE = /^(qn_rule|cols|columns|output_budget|max_output_bytes|max_output_tokens|.*_ref_rule|.*_refs|fields_omitted|columns_omitted|engine_limit|page_limit|format)$/;
/** Values under these keys are paths: kept only inside the project, and relative. */
const PATH_KEY = /(^|_)(file|path|file_path|root_path|source_file|dir|directory)$/;

/** Any CBM answer as indented `key: value` lines, every path checked. */
function renderGeneric(value: unknown, guard: PathGuard, lines: string[], indent: string, depth: number): void {
  if (depth > 5 || lines.length > 400) return;
  if (!isObject(value)) return;
  for (const table of findTables(value, 0)) {
    for (const row of table.rows.slice(0, 40)) {
      const cells: string[] = [];
      let dropped = false;
      for (const [key, cell] of Object.entries(row)) {
        if (cell === null || cell === undefined || cell === "" || key === "qn_prefix" || NOISE.test(key)) continue;
        if (typeof cell === "object") continue;
        const text = String(cell);
        if (PATH_KEY.test(key) || looksAbsolute(text)) {
          const safe = guard.relative(text);
          if (!safe) {
            dropped = true;
            break;
          }
          cells.push(safe);
          continue;
        }
        cells.push(key === "name" || key === "qn" ? text : `${key}=${text}`);
      }
      if (!dropped && cells.length) lines.push(`${indent}- ${cells.join("  ")}`);
    }
  }
  for (const [key, inner] of Object.entries(value)) {
    if (NOISE.test(key) || key === "groups" || key === "rows") continue;
    if (inner === null || inner === undefined || inner === "") continue;
    if (Array.isArray(inner) && inner.every(Array.isArray)) continue; // a table's rows, rendered above
    if (typeof inner !== "object") {
      const text = String(inner);
      if (PATH_KEY.test(key) || looksAbsolute(text)) {
        const safe = guard.relative(text);
        if (safe) lines.push(`${indent}${key}: ${safe}`);
        continue;
      }
      lines.push(`${indent}${key}: ${oneLine(text)}`);
      continue;
    }
    if (Array.isArray(inner)) {
      const scalars = inner.filter((item) => typeof item !== "object" || item === null);
      if (scalars.length === inner.length) {
        const shown = scalars
          .map((item) => String(item))
          .map((item) => (PATH_KEY.test(key) || looksAbsolute(item) ? guard.relative(item) : item))
          .filter((item): item is string => Boolean(item));
        if (shown.length) lines.push(`${indent}${key}: ${shown.slice(0, 30).join(", ")}${shown.length > 30 ? ", …" : ""}`);
        continue;
      }
      lines.push(`${indent}${key}:`);
      for (const item of inner.slice(0, 30)) {
        if (isObject(item)) {
          const before = lines.length;
          renderGeneric(item, guard, lines, `${indent}  `, depth + 1);
          if (lines.length > before) lines[before] = lines[before]!.replace(/^(\s*)/, "$1- ");
        }
      }
      continue;
    }
    lines.push(`${indent}${key}:`);
    renderGeneric(inner as JsonObject, guard, lines, `${indent}  `, depth + 1);
  }
}

function looksAbsolute(text: string): boolean {
  return text.startsWith("/") && text.indexOf("/", 1) > 0 && !/\s/.test(text);
}

/** `src/**`-style globs, as CBM's file_pattern takes them, for the drift search's own filter. */
function globMatch(glob: string, file: string): boolean {
  const pattern = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\/?/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/\u0000/g, ".*");
  return new RegExp(`^${pattern}$`).test(file) || (!glob.includes("/") && new RegExp(`(^|/)${pattern}$`).test(file));
}

/** The lines, cut to `maxBytes` with a note of what was left out. */
export function cap(lines: readonly string[], maxBytes: number): string {
  const out: string[] = [];
  let size = 0;
  let index = 0;
  for (; index < lines.length; index++) {
    const line = lines[index]!;
    const bytes = Buffer.byteLength(line) + 1;
    if (size + bytes > maxBytes) break;
    out.push(line);
    size += bytes;
  }
  if (index < lines.length) {
    if (out.length === 0) out.push(lines[0]!.slice(0, Math.max(40, Math.floor(maxBytes / 2))));
    out.push(`… ${lines.length - index} more line${lines.length - index === 1 ? "" : "s"} left out: raise max_tokens or narrow the request.`);
  }
  const text = out.join("\n").trim();
  return text || "(nothing)";
}
