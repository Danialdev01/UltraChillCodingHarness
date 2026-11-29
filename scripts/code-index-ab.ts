#!/usr/bin/env -S npx tsx
/**
 * The code index A/B harness (plan7 §8): a fixed task set, run once with
 * the `code_*` tools and once without, per provider, against a running UCCH
 * server -- the way a person drives it, over `/ws`.
 *
 *   npx tsx scripts/code-index-ab.ts fixtures <dir>
 *       writes the fixture repos (scripts/code-index-ab/fixtures) as git
 *       repos under <dir>, to push somewhere UCCH can clone and import:
 *       ab-small in one workspace, ab-api + ab-mobile in a project workspace.
 *
 *   npx tsx scripts/code-index-ab.ts run [--base http://127.0.0.1:3001]
 *       [--cookie dev] [--suite scripts/code-index-ab/suite.json]
 *       [--providers native,claude,codex,omp] [--arms off,on]
 *       [--tasks small-locate,...] [--repo small=workspace/project ...]
 *       [--repeat 1] [--turn-timeout 600] [--index-timeout 900]
 *       [--out documentation/perf/code-index-ab-<date>.json]
 *
 * `--arms off` alone is the baseline (todo 2). An arm is switched with the
 * admin's per-provider setting (`PATCH /api/server/code-index`
 * `providers`), never the workspace's own switch: switching a workspace's
 * index off deletes it, and the next arm would pay for a full reindex. The
 * settings are put back as they were when the run ends, however it ends.
 *
 * Why the server and not `@ucch/providers` straight (as §8 first said):
 * the `code_*` tools are answered by the server (`CodeIndexTools`), so a
 * provider driven on its own has none to offer. Driving the server measures
 * what a session really gets -- the bridge, the prompt rules, the drift
 * layer -- on all four harnesses.
 *
 * Each task runs in a fresh session with its own worktree (`baseBranch`),
 * so edits never reach a project's checkout or the index; the session is
 * archived afterwards. Graded:
 *   - `expect`: every regex matches the final reply (case-insensitive);
 *   - `changed`: every file differs in the session's worktree;
 *   - `patch`: every regex matches the session's combined diff (multiline).
 * Recorded per task: input, cache-read and output tokens, cost, tool calls,
 * Read/Grep/Glob calls, `code_*` calls, tool errors, duration, pass.
 *
 * Writes the JSON to --out, a Markdown table beside it, and prints the
 * table. The gate (§8): a provider keeps the tools on by default only with
 * at least 15% fewer tokens per task at an equal or better pass rate.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const HERE = dirname(fileURLToPath(import.meta.url));
const PROVIDERS = ["native", "claude", "codex", "omp"] as const;
type Provider = (typeof PROVIDERS)[number];
type Arm = "off" | "on";
/** The tools a person counts as "looking through files" (`FILE_LOOKUP_TOOLS` in @ucch/protocol). */
const LOOKUP = new Set(["Read", "Grep", "Glob", "LS", "read_file", "grep", "glob", "list_dir", "read", "find", "ls"]);
/** How much the gate wants the tokens to fall. */
const GATE_SAVING = 0.15;

interface Task {
  id: string;
  repo: string;
  kind: string;
  prompt: string;
  expect?: string[];
  changed?: string[];
  patch?: string[];
}
interface Suite {
  repos: Record<string, { workspace: string; project: string }>;
  tasks: Task[];
}
interface Result {
  task: string;
  repo: string;
  kind: string;
  provider: Provider;
  arm: Arm;
  attempt: number;
  pass: boolean;
  why: string | null;
  outcome: "completed" | "failed" | "timeout" | "refused" | "skipped";
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  costUsd: number;
  toolCalls: number;
  lookupCalls: number;
  codeCalls: number;
  toolErrors: number;
  seconds: number;
}

// -- fixtures ------------------------------------------------------------------------

function writeFixtures(out: string): void {
  const from = join(HERE, "code-index-ab", "fixtures");
  mkdirSync(out, { recursive: true });
  for (const name of readdirSync(from)) {
    const dest = join(out, name);
    if (existsSync(dest)) throw new Error(`${dest} exists; pick an empty directory`);
    cpSync(join(from, name), dest, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dest, stdio: "ignore" });
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("-c", "user.name=code-index-ab", "-c", "user.email=code-index-ab@localhost", "commit", "-q", "-m", "fixture");
    console.log(`wrote ${dest}`);
  }
  console.log(
    "\nPush each to a git host UCCH can clone, then import them: ab-small into a workspace named code-index-ab, and ab-api + ab-mobile into a *project* workspace named code-index-ab-pair (or say where with --repo).",
  );
}

// -- HTTP and the socket -------------------------------------------------------------

class Server {
  readonly #base: string;
  readonly #headers: Record<string, string>;

  constructor(base: string, cookie: string) {
    this.#base = base.replace(/\/+$/, "");
    this.#headers = { cookie: `ucch_session=${cookie}`, origin: this.#base };
  }

  get base(): string {
    return this.#base;
  }

  async get<T>(path: string): Promise<T> {
    const response = await fetch(`${this.#base}${path}`, { headers: this.#headers });
    if (!response.ok) throw new Error(`GET ${path}: ${response.status} ${await response.text()}`);
    return (await response.json()) as T;
  }

  async send<T>(method: "PATCH" | "POST", path: string, body: unknown): Promise<T> {
    const response = await fetch(`${this.#base}${path}`, {
      method,
      headers: { ...this.#headers, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
    return (await response.json()) as T;
  }

  async socket(): Promise<Socket> {
    const { ticket } = await this.send<{ ticket: string }>("POST", "/api/ws-ticket", {});
    const ws = new WebSocket(`${this.#base.replace(/^http/, "ws")}/ws?ticket=${encodeURIComponent(ticket)}&caps=replay1`);
    await new Promise<void>((done, fail) => {
      ws.addEventListener("open", () => done(), { once: true });
      ws.addEventListener("error", () => fail(new Error("socket error")), { once: true });
    });
    return new Socket(ws);
  }
}

type Frame = { kind: string; id?: string | null; event?: { type: string; threadId?: string } & Record<string, unknown>; events?: { event: Record<string, unknown> }[]; code?: string; message?: string };

class Socket {
  readonly #ws: WebSocket;
  readonly #pending = new Map<string, (frame: Frame) => void>();
  readonly #listeners = new Set<(frame: Frame) => void>();
  #next = 0;

  constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.addEventListener("message", (message) => {
      const frame = JSON.parse(String(message.data)) as Frame;
      if ((frame.kind === "ack" || frame.kind === "error") && frame.id) {
        this.#pending.get(frame.id)?.(frame);
        this.#pending.delete(frame.id);
      }
      for (const listener of this.#listeners) listener(frame);
    });
    ws.addEventListener("close", () => {
      for (const waiter of this.#pending.values()) waiter({ kind: "error", code: "closed", message: "socket closed" });
      this.#pending.clear();
    });
  }

  request(frame: Record<string, unknown>): Promise<Frame> {
    const id = `ab${++this.#next}`;
    return new Promise((done) => {
      this.#pending.set(id, done);
      this.#ws.send(JSON.stringify({ ...frame, id }));
    });
  }

  dispatch(command: Record<string, unknown>): Promise<Frame> {
    return this.request({ kind: "dispatch", command });
  }

  on(listener: (frame: Frame) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  close(): void {
    this.#ws.close();
  }
}

// -- one task ------------------------------------------------------------------------

interface Place {
  workspaceId: string;
  projectId: string;
  projectHash: string;
  defaultBranch: string;
}

async function runTask(
  server: Server,
  socket: Socket,
  place: Place,
  task: Task,
  provider: Provider,
  arm: Arm,
  attempt: number,
  turnTimeoutMs: number,
): Promise<Result> {
  const result: Result = {
    task: task.id, repo: task.repo, kind: task.kind, provider, arm, attempt,
    pass: false, why: null, outcome: "completed",
    inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, costUsd: 0,
    toolCalls: 0, lookupCalls: 0, codeCalls: 0, toolErrors: 0, seconds: 0,
  };
  const created = await socket.dispatch({
    type: "thread.create",
    projectId: place.projectId,
    title: `code-index-ab ${task.id} ${provider} ${arm}`,
    baseBranch: place.defaultBranch,
  });
  const made = created.events?.find((e) => e.event.type === "thread.created")?.event as { threadId?: string; hash?: string } | undefined;
  if (created.kind !== "ack" || !made?.threadId) {
    return { ...result, outcome: "refused", why: `thread.create: ${created.message ?? created.code ?? "no thread"}` };
  }
  const threadId = made.threadId;
  await socket.request({ kind: "subscribe", topic: { name: "thread", threadId } });

  const started = performance.now();
  let reply = "";
  const ended = new Promise<Result["outcome"]>((done) => {
    const timer = setTimeout(() => {
      off();
      done("timeout");
    }, turnTimeoutMs);
    const off = socket.on((frame) => {
      const event = frame.event;
      if (frame.kind !== "push" || !event || event.threadId !== threadId) return;
      if (event.type === "agent.text_delta") reply += String(event.text ?? "");
      if (event.type === "agent.message") {
        // The complete text of the response: what the grader reads, deltas or not.
        const text = (event.content as { type?: string; text?: string }[])
          .filter((block) => block?.type === "text")
          .map((block) => block.text ?? "")
          .join("");
        if (text) reply = text;
      }
      if (event.type === "agent.tool_use" && !event.subagentId) {
        const name = String(event.name ?? "");
        result.toolCalls++;
        if (LOOKUP.has(name)) result.lookupCalls++;
        if (/(^|__)code_[a-z]+$/.test(name)) result.codeCalls++;
      }
      if (event.type === "agent.tool_result" && event.isError === true) result.toolErrors++;
      if (event.type === "agent.turn_completed" || event.type === "agent.turn_failed") {
        const usage = event.usage as { inputTokens?: number; outputTokens?: number; cacheReadInputTokens?: number; cacheCreationInputTokens?: number } | undefined;
        result.inputTokens += usage?.inputTokens ?? 0;
        result.outputTokens += usage?.outputTokens ?? 0;
        result.cacheReadTokens += usage?.cacheReadInputTokens ?? 0;
        result.cacheWriteTokens += usage?.cacheCreationInputTokens ?? 0;
        result.costUsd += Number(event.costUsd ?? 0);
        clearTimeout(timer);
        off();
        done(event.type === "agent.turn_completed" ? "completed" : "failed");
      }
    });
  });
  const sent = await socket.dispatch({ type: "thread.send", threadId, text: task.prompt, provider });
  if (sent.kind !== "ack") {
    await archive(socket, threadId);
    return { ...result, outcome: "refused", why: `thread.send: ${sent.message ?? sent.code}` };
  }
  result.outcome = await ended;
  result.seconds = Math.round((performance.now() - started) / 100) / 10;
  if (result.outcome === "timeout") await socket.dispatch({ type: "thread.cancel", threadId });

  result.why = result.outcome === "completed" ? await grade(server, place, made.hash ?? null, task, reply) : `turn ${result.outcome}`;
  result.pass = result.why === null;
  await archive(socket, threadId);
  return result;
}

async function archive(socket: Socket, threadId: string): Promise<void> {
  await socket.dispatch({ type: "thread.update", threadId, archived: true });
}

/** Null when it passes, else what was missing. */
async function grade(server: Server, place: Place, session: string | null, task: Task, reply: string): Promise<string | null> {
  for (const pattern of task.expect ?? []) {
    if (!new RegExp(pattern, "i").test(reply)) return `reply lacks /${pattern}/`;
  }
  if (!task.changed && !task.patch) return null;
  if (!session) return "no session hash to read the diff from";
  const query = `session=${encodeURIComponent(session)}`;
  const status = await server.get<{ files: { path: string }[] }>(`/api/projects/${place.projectHash}/git/status?${query}`);
  const changed = new Set(status.files.map((file) => file.path));
  for (const file of task.changed ?? []) {
    if (!changed.has(file)) return `${file} unchanged`;
  }
  let patch = "";
  for (const file of changed) {
    const diff = await server.get<{ patch?: string }>(
      `/api/projects/${place.projectHash}/git/diff?${query}&path=${encodeURIComponent(file)}`,
    );
    patch += `${diff.patch ?? ""}\n`;
  }
  for (const pattern of task.patch ?? []) {
    if (!new RegExp(pattern, "im").test(patch)) return `diff lacks /${pattern}/`;
  }
  return null;
}

// -- the run -------------------------------------------------------------------------

interface CodeIndexStatus {
  available: boolean;
  unavailableReason: string | null;
  enabled: boolean;
  projects: { projectId: string; name: string; state: string; indexedAt: string | null }[];
}

async function place(server: Server, workspace: string, project: string): Promise<Place> {
  const { workspaces } = await server.get<{ workspaces: { id: string; name: string; hash: string; archived?: boolean }[] }>("/api/workspaces");
  const ws = workspaces.find((w) => !w.archived && (w.name === workspace || w.hash === workspace || w.id === workspace));
  if (!ws) throw new Error(`no workspace "${workspace}"`);
  const { projects } = await server.get<{ projects: { id: string; name: string; hash: string; defaultBranch: string }[] }>(
    `/api/workspaces/${ws.id}/projects`,
  );
  const p = projects.find((candidate) => candidate.name === project || candidate.hash === project);
  if (!p) throw new Error(`no project "${project}" in ${workspace}`);
  return { workspaceId: ws.id, projectId: p.id, projectHash: p.hash, defaultBranch: p.defaultBranch };
}

/** Waits until the project's index serves (ready or stale), or says why not. */
async function indexReady(server: Server, at: Place, timeoutMs: number): Promise<string | null> {
  const until = Date.now() + timeoutMs;
  let asked = false;
  for (;;) {
    const status = await server.get<CodeIndexStatus>(`/api/workspaces/${at.workspaceId}/code-index`);
    if (!status.available) return status.unavailableReason ?? "the code index is unavailable";
    if (!status.enabled) return "the workspace's code index is off";
    const row = status.projects.find((p) => p.projectId === at.projectId);
    if (row && (row.state === "ready" || row.state === "stale")) return null;
    if (row && (row.state === "none" || row.state === "error") && !asked) {
      await server.send("POST", `/api/workspaces/${at.workspaceId}/code-index/reindex`, { projectId: at.projectId });
      asked = true;
    }
    if (Date.now() > until) return `index still ${row?.state ?? "missing"}`;
    await new Promise((done) => setTimeout(done, 5000));
  }
}

function mean(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length;
}

function table(results: Result[]): string {
  const lines = [
    "| Provider | Arm | Tasks | Pass | Input tok | Cache-read tok | Output tok | Total tok/task | Tool calls | Read/Grep/Glob | code_* | Tool errors | Cost/task |",
    "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
  ];
  const verdicts: string[] = [];
  for (const provider of PROVIDERS) {
    const totals: Partial<Record<Arm, { tokens: number; pass: number }>> = {};
    for (const arm of ["off", "on"] as const) {
      const rows = results.filter((r) => r.provider === provider && r.arm === arm && r.outcome !== "skipped");
      if (rows.length === 0) continue;
      const tokens = mean(rows.map((r) => r.inputTokens + r.cacheReadTokens + r.cacheWriteTokens + r.outputTokens));
      const pass = rows.filter((r) => r.pass).length / rows.length;
      totals[arm] = { tokens, pass };
      const avg = (pick: (r: Result) => number) => Math.round(mean(rows.map(pick)));
      lines.push(
        `| ${provider} | ${arm} | ${rows.length} | ${Math.round(pass * 100)}% | ${avg((r) => r.inputTokens)} | ${avg((r) => r.cacheReadTokens)} | ${avg((r) => r.outputTokens)} | ${Math.round(tokens)} | ${mean(rows.map((r) => r.toolCalls)).toFixed(1)} | ${mean(rows.map((r) => r.lookupCalls)).toFixed(1)} | ${mean(rows.map((r) => r.codeCalls)).toFixed(1)} | ${mean(rows.map((r) => r.toolErrors)).toFixed(1)} | $${mean(rows.map((r) => r.costUsd)).toFixed(4)} |`,
      );
    }
    const { off, on } = totals;
    if (off && on) {
      const saving = off.tokens > 0 ? 1 - on.tokens / off.tokens : 0;
      const keep = saving >= GATE_SAVING && on.pass >= off.pass;
      verdicts.push(
        `- **${provider}:** ${Math.round(saving * 100)}% ${saving >= 0 ? "fewer" : "more"} tokens per task, pass ${Math.round(off.pass * 100)}% → ${Math.round(on.pass * 100)}%: ${keep ? "keep the tools on by default" : "turn the tools off by default (Admin → Code index → providers)"}.`,
      );
    }
  }
  return [...lines, "", ...(verdicts.length > 0 ? ["Gate (≥15% fewer tokens at an equal or better pass rate):", ...verdicts] : [])].join("\n");
}

async function run(values: Record<string, string | string[] | boolean | undefined>): Promise<void> {
  const suite = JSON.parse(readFileSync(resolve(String(values.suite)), "utf8")) as Suite;
  for (const entry of (values.repo as string[] | undefined) ?? []) {
    const match = /^([^=]+)=([^/]+)\/(.+)$/.exec(entry);
    if (!match) throw new Error(`--repo wants key=workspace/project, not ${entry}`);
    suite.repos[match[1]!] = { workspace: match[2]!, project: match[3]! };
  }
  const only = values.tasks ? new Set(String(values.tasks).split(",")) : null;
  const tasks = suite.tasks.filter((task) => !only || only.has(task.id));
  const providers = String(values.providers).split(",") as Provider[];
  for (const provider of providers) if (!PROVIDERS.includes(provider)) throw new Error(`unknown provider ${provider}`);
  const arms = String(values.arms).split(",") as Arm[];
  for (const arm of arms) if (arm !== "off" && arm !== "on") throw new Error(`unknown arm ${arm}`);
  const repeat = Math.max(1, Number(values.repeat));
  const turnTimeoutMs = Number(values["turn-timeout"]) * 1000;
  const indexTimeoutMs = Number(values["index-timeout"]) * 1000;
  const out = resolve(String(values.out));

  const server = new Server(String(values.base), String(values.cookie));
  const places = new Map<string, Place>();
  for (const key of new Set(tasks.map((task) => task.repo))) {
    const repo = suite.repos[key];
    if (!repo) throw new Error(`the suite has no repo "${key}"`);
    places.set(key, await place(server, repo.workspace, repo.project));
  }

  // The admin's per-provider switches are what the arms flip; put them back at the end.
  const before = await server.get<{ settings: { providers: Record<Provider, boolean> }; canEdit: boolean }>("/api/server/code-index");
  if (!before.canEdit && arms.length > 1) throw new Error("switching arms needs a server admin's session");
  const restore = async () => {
    if (before.canEdit) await server.send("PATCH", "/api/server/code-index", { providers: before.settings.providers });
  };
  const socket = await server.socket();
  const results: Result[] = [];
  let stopping = false;
  process.once("SIGINT", () => {
    stopping = true;
    console.error("\nstopping after this task (Ctrl-C again to quit at once)");
    process.once("SIGINT", () => void restore().finally(() => process.exit(130)));
  });
  try {
    for (const arm of arms) {
      for (const provider of providers) {
        if (before.canEdit) await server.send("PATCH", "/api/server/code-index", { providers: { [provider]: arm === "on" } });
        for (const task of tasks) {
          for (let attempt = 1; attempt <= repeat && !stopping; attempt++) {
            const at = places.get(task.repo)!;
            const notReady = arm === "on" ? await indexReady(server, at, indexTimeoutMs) : null;
            const result = notReady
              ? ({ task: task.id, repo: task.repo, kind: task.kind, provider, arm, attempt, pass: false, why: notReady, outcome: "skipped", inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, costUsd: 0, toolCalls: 0, lookupCalls: 0, codeCalls: 0, toolErrors: 0, seconds: 0 } satisfies Result)
              : await runTask(server, socket, at, task, provider, arm, attempt, turnTimeoutMs);
            results.push(result);
            console.log(
              `${provider.padEnd(6)} ${arm.padEnd(3)} ${task.id.padEnd(24)} ${result.pass ? "pass" : "FAIL"}  ${result.inputTokens + result.cacheReadTokens + result.outputTokens} tok  ${result.toolCalls} tools (${result.codeCalls} code_*)  ${result.seconds}s${result.why ? `  -- ${result.why}` : ""}`,
            );
          }
        }
      }
    }
  } finally {
    socket.close();
    await restore();
  }

  const summary = table(results);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify({ ranAt: new Date().toISOString(), base: server.base, providers, arms, repeat, results }, null, 2)}\n`);
  writeFileSync(out.replace(/\.json$/, "") + ".md", `# Code index A/B, ${new Date().toISOString().slice(0, 10)}\n\n${summary}\n`);
  console.log(`\n${summary}\n\nwrote ${out}`);
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    base: { type: "string", default: process.env.UCCH_BASE ?? "http://127.0.0.1:3001" },
    cookie: { type: "string", default: "dev" },
    suite: { type: "string", default: join(HERE, "code-index-ab", "suite.json") },
    providers: { type: "string", default: PROVIDERS.join(",") },
    arms: { type: "string", default: "off,on" },
    tasks: { type: "string" },
    repo: { type: "string", multiple: true },
    repeat: { type: "string", default: "1" },
    "turn-timeout": { type: "string", default: "600" },
    "index-timeout": { type: "string", default: "900" },
    out: { type: "string", default: `documentation/perf/code-index-ab-${new Date().toISOString().slice(0, 10)}.json` },
  },
});

const [command, target] = positionals;
if (command === "fixtures" && target) writeFixtures(resolve(target));
else if (command === "run") await run(values);
else {
  console.error("usage: npx tsx scripts/code-index-ab.ts fixtures <dir> | run [options] (see the header)");
  process.exit(2);
}
