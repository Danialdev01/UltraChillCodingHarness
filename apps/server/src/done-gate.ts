import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "@ucch/workspace-fs/fs";
import { join, posix } from "node:path";
import { ExecInterruptedError, type Executor } from "@ucch/agent";
import { PROJECT_COMMANDS_FILE, ProjectCommandsFile, type GateCheckTiming, type ProjectCheckScope } from "@ucch/protocol";
import { PROJECT_CHECK_TIMEOUT_SECONDS, progressFileFor } from "@ucch/protocol/plain";
import { agentPath } from "./agent-sync.js";
import { runGit } from "./git-exec.js";
import { registry as metrics } from "./metrics.js";
import { CheckQueue } from "./turn-scheduler.js";
import { cpuLoad, gateBaselines, gateCheckSeconds, gateQueueSeconds } from "./turn-timing.js";

/**
 * The done gate: what still stands between a turn and "finished".
 *
 * The project's checks run on the tree as it is. Only when one fails is the
 * tree the turn started from laid out beside it, and the same check run there:
 * an error found in both was not this turn's, and is left out. The two are
 * compared error by error, not by exit code, so a broken build cannot hide a
 * new mistake, and a baseline that fails for a reason of its own hides nothing.
 *
 * Cheaper since plan15: checks wait in one queue for the whole server and
 * run at low priority; a comparison is kept on disk for a day and shared by
 * every turn that starts from the same tree; a turn that needs a copy
 * another turn is laying out waits for it; and `{changed}` and
 * `{changedPackages}` let a check cover only what the turn changed.
 */

export const GATE_REPORT_MAX_BYTES = 4096;
/**
 * How long a turn's checks may hold it open in all, its repair rounds, their
 * comparisons and the server's queue included (`GATE_MAX_SECONDS`). What did
 * not finish is said to be unfinished, never passed. The setting stays within
 * the 1,850 s a CLI's stop hook waits for its answer.
 */
export const GATE_BUDGET_MS = 5 * 60_000;
const SETUP_MS = 60_000;
const OUTPUT_BYTES = 4 * 1024 * 1024;
const OPEN_ITEMS_BYTES = 1024;
const INFO_BYTES = 640;
const SUBAGENT_BYTES = 400;
const LINE_CHARS = 300;
const BASELINES = "cache/done-gate";
/** Comparison outcomes, shared across turns and sessions (plan15 Phase 2). */
const RESULTS = `${BASELINES}/results`;
const RESULT_TTL_MS = 24 * 60 * 60 * 1000;
const RESULTS_MAX_BYTES = 64 * 1024 * 1024;

export interface GateInput {
  executor: Executor;
  stack: string | null;
  threadId: string;
  /** What the turn changed, its subagents' changes included. */
  paths: string[];
  /** `turns.checkpoint_before`: the commit `{base}` names. HEAD when there is none. */
  base: string | null;
  /** The tree the turn started from, uncommitted work included, and the git directory holding it. Without it nothing is compared, and the report says so. */
  shadow?: { dir: string; tree: string } | undefined;
  signal: AbortSignal;
  /** The server's queue for checks (`GATE_MAX_PARALLEL`); without one they run at once. */
  queue?: CheckQueue | undefined;
  observe?: GateObserver | undefined;
  /** What is left of the turn's time for checks; `GATE_BUDGET_MS` when absent. */
  budgetMs?: number | undefined;
  /** Subagents that left their changes to this turn's gate (parent-gated), and the paths each changed. */
  subagents?: { label: string; paths: string[] }[] | undefined;
  /**
   * The thread belongs to a run (plan15 L2): these are what stands open in
   * it, from the run's feature list, and they replace the progress file's
   * open items. `[~] skipped` items in the progress file count as open too.
   */
  run?: { file: string; open: string[] } | undefined;
}

/** What a gate tells the turn as it goes, for its progress line and its timing. */
export interface GateObserver {
  /** A check waits for the server's queue, behind `ahead` others. */
  queued?(ahead: number): void;
  /** A check runs. */
  running?(): void;
  /** One check's run took this long. */
  check?(timing: GateCheckTiming): void;
  /** The checks with no answer, by label: time ran out, or they could not run. */
  unfinished?(labels: string[]): void;
  /** What was found that is not the turn's to fix (plan15 L5d). */
  info?(text: string): void;
}

export interface GateCheck {
  label: string;
  command: string;
  cwd: string;
  scope?: ProjectCheckScope | undefined;
  timeoutMs: number;
}

interface Outcome {
  ok: boolean;
  exitCode: number;
  timedOut: boolean;
  output: string;
}

/** A check's answer for the turn's start, with the workspace's path as it prints there. */
type Before = Outcome & { root: string };

interface Failure {
  check: GateCheck;
  reason: string;
  errors: string[];
}

const JS_STACKS = new Set(["node", "nextjs", "nuxt", "astro", "svelte", "angular", "react", "vue", "vite"]);

/** The commands marked `"check": true`, else the stack's defaults that this project can run. */
export async function checksFor(executor: Executor, stack: string | null): Promise<GateCheck[]> {
  // Through the executor: the workspace may be on another server.
  const file = ProjectCommandsFile.safeParse(await readJson(executor, PROJECT_COMMANDS_FILE));
  const marked = file.success ? file.data.commands.filter((command) => command.check) : [];
  if (marked.length > 0) {
    return marked.map((command) => ({
      label: command.label,
      command: command.command,
      cwd: command.cwd || ".",
      scope: command.scope,
      timeoutMs: (command.timeoutSeconds ?? PROJECT_CHECK_TIMEOUT_SECONDS) * 1000,
    }));
  }
  if (!stack || !JS_STACKS.has(stack)) return [];
  const pkg = (await readJson(executor, "package.json")) as Record<string, Record<string, unknown> | undefined> | null;
  // A default the project has no script for would fail on every turn, and
  // pnpm in an npm or yarn project could rewrite its node_modules.
  const pnpm = String(pkg?.packageManager ?? "").startsWith("pnpm@") ||
    (await executor.readFile("pnpm-lock.yaml", { maxBytes: 1 }).then(() => true, () => false));
  if (!pkg || !pnpm) return [];
  const preset = (scope: ProjectCheckScope, command: string): GateCheck => ({
    label: scope, command, cwd: ".", scope, timeoutMs: PROJECT_CHECK_TIMEOUT_SECONDS * 1000,
  });
  return [
    ...(pkg.scripts?.typecheck ? [preset("typecheck", "pnpm typecheck")] : []),
    ...(pkg.scripts?.lint ? [preset("lint", "pnpm lint")] : []),
    ...(pkg.devDependencies?.vitest || pkg.dependencies?.vitest
      ? [preset("test-changed", "pnpm exec vitest run --changed {base}")] : []),
  ];
}

async function readJson(executor: Executor, path: string): Promise<unknown> {
  try {
    return JSON.parse(await executor.readFile(path)) as unknown;
  } catch {
    return null;
  }
}

/**
 * The steps a progress file still has open. `- [x]` is settled, and so is
 * `- [~] skipped: why` -- except in a run's thread (plan15 L2), where a
 * skipped item is still work the run has not done.
 */
export function openItems(text: string, options: { skippedOpen?: boolean } = {}): string[] {
  const pattern = options.skippedOpen ? /^\s*[-*+]\s+\[[ ~]\]\s*(.*\S)/ : /^\s*[-*+]\s+\[ \]\s*(.*\S)/;
  return text.split("\n").flatMap((line) => {
    const item = pattern.exec(line)?.[1];
    return item ? [item] : [];
  });
}

/** How many items a progress file marks `- [~]` skipped: reported outside runs, so the person sees them. */
export function skippedItems(text: string): number {
  return text.split("\n").filter((line) => /^\s*[-*+]\s+\[~\]/.test(line)).length;
}

/** Baselines of the turn's earlier rounds: its start does not change. Gone with the turn's signal. */
const remembered = new WeakMap<AbortSignal, Map<string, Before>>();

/** The server's check queue, with its gauge: made once, at boot. */
export function createGateQueue(max: number): CheckQueue {
  const queue = new CheckQueue(max);
  metrics.gauge("done_gate_checks", "Done-gate checks running and waiting for the server's check queue", ["state"], (gauge) => {
    const stats = queue.stats();
    gauge.set({ state: "running" }, stats.running);
    gauge.set({ state: "waiting" }, stats.waiting);
  });
  return queue;
}

/** One gate's run: what every check of it shares. */
interface Run {
  input: GateInput;
  deadline: number;
  /** The packages the turn's paths are in, read once when something asks. */
  packages(): Promise<Package[]>;
  /** Waits for a place in the server's queue. */
  slot(): Promise<{ release(): void; queuedSeconds: number }>;
}

/**
 * What the agent still has to fix, at most 4 KB. Empty when every check passed
 * and nothing is open; null when there was nothing to check, or no answer (the
 * turn was stopped, or time ran out) -- never to be shown as a pass.
 */
export async function runDoneGate(input: GateInput, budgetMs = input.budgetMs ?? GATE_BUDGET_MS): Promise<string | null> {
  const { executor, signal } = input;
  if (signal.aborted || input.paths.length === 0) return null;
  const deadline = Date.now() + budgetMs;
  let copy: SharedCopy | undefined;
  let packages: Promise<Package[]> | undefined;
  let running = false;
  const run: Run = {
    input, deadline,
    packages: () => packages ??= packagesOf(executor, input.paths),
    slot: async () => {
      const asked = performance.now();
      const release = input.queue ? await input.queue.acquire({
        // No longer than the turn has left for its checks.
        signal: AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, deadline - Date.now()))]),
        onAhead: (ahead) => {
          running = false;
          input.observe?.queued?.(ahead);
        },
      }) : () => {};
      if (!running) {
        running = true;
        input.observe?.running?.();
      }
      const queuedSeconds = Math.round(performance.now() - asked) / 1000;
      if (input.queue) gateQueueSeconds.observe(undefined, queuedSeconds);
      return { release, queuedSeconds };
    },
  };
  try {
    const checks = await checksFor(executor, input.stack);
    const progress = await executor.readFile(progressFileFor(input.threadId)).catch(() => "");
    // In a run the feature list is what is open, and a skipped step is not done.
    const open = input.run ? [...input.run.open, ...openItems(progress, { skippedOpen: true })] : openItems(progress);
    const skipped = input.run ? 0 : skippedItems(progress);
    const base = await baseRef(executor, input.base, signal);

    const failed: { check: GateCheck; now: Outcome }[] = [];
    let unanswered = checks.length === 0;
    const unfinished: string[] = [];
    // The tests last: they take the longest, and the quick answers should not wait behind them.
    const ordered = [...checks.filter((check) => check.scope !== "test-changed"), ...checks.filter((check) => check.scope === "test-changed")];
    for (const check of ordered) {
      const now = await runCheck(run, check, check.cwd, base, "now");
      if (!now) {
        unanswered = true;
        unfinished.push(oneLine(check.label, 80));
      } else if (!now.ok) failed.push({ check, now });
    }
    if (signal.aborted) return null;
    if (unfinished.length > 0) input.observe?.unfinished?.(unfinished);

    const known = remembered.get(signal) ?? new Map<string, Before>();
    remembered.set(signal, known);
    const failures: Failure[] = [];
    const info: string[] = [];
    let compared = true;
    for (const { check, now } of failed) {
      // pnpm stopped at the first failing package, which may have failed before
      // the turn and hide one that did not. Both sides in the same mode: pnpm
      // prints each its own way. Not when the package it stopped at is one the
      // turn changed: what it printed is then the turn's to answer for.
      const first = stoppedAt(now.output, executor.root());
      const everyPackage = first !== null &&
        !(await run.packages()).some((pkg) => (first.name !== undefined && pkg.name === first.name) || pkg.dir === first.dir);
      const seen = (everyPackage && await runCheck(run, check, check.cwd, base, "every_package", true)) || now;
      const key = JSON.stringify([everyPackage, input.shadow, check.command, check.cwd, PLACEHOLDER.test(check.command) ? [base, input.paths] : null]);
      let before = known.get(key);
      if (!before) {
        before = await baselineFor(run, check, key, everyPackage, () => copy ??= shareCopy(input, base, deadline)) ?? undefined;
        if (signal.aborted) return null;
        if (before) known.set(key, before);
      }
      if (!before) compared = false;
      const roots = [executor.root(), before?.root];
      const { fresh, old } = splitErrors(seen, before, roots);
      // Nothing to compare with: what names only files the turn never touched
      // was most likely there before it (plan15 L5d). Compared, a new error is
      // the turn's wherever it is -- a changed type breaks its users.
      const elsewhere = before ? [] : fresh.filter((line) => outsideChange(line, input.paths, check.cwd));
      const errors = fresh.filter((line) => !elsewhere.includes(line));
      info.push(...[...old, ...elsewhere].map((line) => `${oneLine(check.label, 24)}: ${line}`));
      // Out of time in both: the check is slow, and the turn did not make it so.
      if (errors.length === 0 && !(now.timedOut && !before?.timedOut)) continue;
      failures.push({
        check, errors,
        reason: now.timedOut ? `did not finish in ${check.timeoutMs / 1000} s` : `exit ${now.exitCode}`,
      });
    }
    if (signal.aborted) return null;
    const skippedNote = skipped > 0 ? `${progressFileFor(input.threadId)} marks ${skipped} item${skipped === 1 ? "" : "s"} skipped.` : "";
    if (info.length > 0 || skippedNote) {
      input.observe?.info?.([info.length > 0 ? list(info, INFO_BYTES).trimEnd() : "", skippedNote].filter(Boolean).join("\n"));
    }
    if (failures.length === 0 && open.length === 0) return unanswered ? null : "";
    return formatReport(failures, open, {
      compared, progressFile: input.run?.file ?? progressFileFor(input.threadId), info, run: input.run !== undefined,
      ...(input.subagents?.length ? { subagents: input.subagents } : {}),
    });
  } catch (error) {
    if (signal.aborted) return null;
    throw error;
  } finally {
    await copy?.release();
  }
}

/** The checkpoint when the project's git has it, else HEAD's commit: what the turn left uncommitted. */
async function baseRef(executor: Executor, base: string | null, signal: AbortSignal): Promise<string> {
  const wanted = base && /^[0-9a-f]{7,64}$/.test(base) ? base : "HEAD";
  // A commit id rather than HEAD, so a result kept on disk names the commit it was for.
  const found = await executor.exec(["git", "rev-parse", "--verify", "--quiet", `${wanted}^{commit}`], { timeoutMs: 10_000, signal });
  const sha = found.stdout.trim();
  if (found.exitCode === 0 && /^[0-9a-f]{40,64}$/.test(sha)) return sha;
  return wanted === "HEAD" ? "HEAD" : baseRef(executor, null, signal);
}

/**
 * A pnpm setting as every version reads it: pnpm_config_* from 11, npm_config_*
 * before. The capitals are for a script that calls pnpm again: pnpm 10 hands
 * its scripts npm_config_* emptied, and leaves NPM_CONFIG_* alone.
 */
const pnpmSetting = (name: string, value: string) =>
  [`pnpm_config_${name}`, `npm_config_${name}`, `NPM_CONFIG_${name.toUpperCase()}`].map((key) => ` ${key}=${value}`).join("");
// CI: no prompts, no watch mode, no snapshots written. And no install on the way.
const CHECK_ENV = `export CI=1 NO_COLOR=1 FORCE_COLOR=0${pnpmSetting("verify_deps_before_run", "false")}`;
/**
 * Below the API, the terminals and the agents' own work: a check is the one
 * thing here that can wait (plan15 Phase 1). The shell lowers itself and
 * everything it starts inherits it, on main or a headless node alike; where
 * a tool is missing, or the idle class not allowed, the check runs as before.
 */
const LOW_PRIORITY = "{ command -v renice && renice -n 10 -p $$; command -v ionice && ionice -c 3 -p $$; } >/dev/null 2>&1 || true";
/**
 * Every package's errors rather than the first failing one's. Only ever for
 * the list: without bail, pnpm 10 exits 0 whatever failed. Unsorted, or pnpm 12
 * skips the packages that depend on a failed one.
 */
const EVERY_PACKAGE = `export${pnpmSetting("bail", "false")}${pnpmSetting("sort", "false")}`;
const STOPPED_EARLY = /ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL/;

/**
 * Where pnpm stopped, when it did: the package's name as pnpm 9 prints it
 * (`ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL  a@1.0.0 lint: …`), its folder as
 * pnpm 10 does (`"pnpm recursive run" failed in /w/a`), relative to the
 * workspace. Null when it did not stop early.
 */
function stoppedAt(output: string, root: string): { name?: string; dir?: string } | null {
  const text = output.replace(ANSI, "");
  if (!STOPPED_EARLY.test(text)) return null;
  const name = /ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL\s+(@?[^@\s]+)@/.exec(text)?.[1];
  const path = /"pnpm recursive run" failed in (\S+)/.exec(text)?.[1];
  const dir = path === root ? "." : path?.startsWith(`${root}/`) ? path.slice(root.length + 1) : undefined;
  return { ...(name ? { name } : {}), ...(dir ? { dir } : {}) };
}
const PLACEHOLDER = /\{(base|changed|changedPackages)\}/;

/** Null when it could not run, or the gate's own time ran out first: that says nothing about the check. */
async function runCheck(
  run: Run, check: GateCheck, cwd: string, base: string, kind: GateCheckTiming["run"], everyPackage = false,
): Promise<Outcome | null> {
  const { executor, signal } = run.input;
  if (run.deadline - Date.now() <= 0) return null;
  const command = await expand(check, base, run);
  const slot = await run.slot().catch((error: unknown) => {
    if (signal.aborted || run.deadline - Date.now() > 50) throw error;
    return null; // The time ran out in the queue.
  });
  if (!slot) return null;
  const { release, queuedSeconds } = slot;
  const began = performance.now();
  const load = cpuLoad("gate_check");
  const left = run.deadline - Date.now();
  try {
    if (left <= 0) return null;
    const folder = posix.normalize(cwd).replace(/(?<=.)\/$/, "");
    const script = `${LOW_PRIORITY}\n${CHECK_ENV}\n${everyPackage ? EVERY_PACKAGE : ""}\n${command}`;
    try {
      const result = await executor.exec(["bash", "-c", script], {
        // The root is the default, and not a path the executor takes.
        ...(folder === "." ? {} : { cwd: folder }), signal, timeoutMs: Math.min(check.timeoutMs, left), maxOutputBytes: OUTPUT_BYTES,
      });
      return { ok: result.exitCode === 0, exitCode: result.exitCode, timedOut: false, output: `${result.stdout}\n${result.stderr}` };
    } catch (error) {
      if (signal.aborted) throw error;
      // Its folder is missing or outside the project, or the server is away.
      if (!(error instanceof ExecInterruptedError)) return null;
      if (left < check.timeoutMs) return null;
      return { ok: false, exitCode: -1, timedOut: true, output: `${error.result.stdout}\n${error.result.stderr}` };
    }
  } finally {
    release();
    const seconds = Math.round(performance.now() - began) / 1000;
    gateCheckSeconds.observe({ scope: check.scope ?? "custom", run: kind }, seconds);
    run.input.observe?.check?.({ label: oneLine(check.label, 80), run: kind, seconds, queuedSeconds, load });
  }
}

/**
 * One command through the server's check queue, at the gate's low priority
 * and in its environment: what the run harness's evaluator runs a feature's
 * acceptance commands with (plan15 L2). Never throws for the command's own
 * failure: a timeout or a missing folder is an exit code like any other.
 */
export async function runQueuedCommand(
  executor: Executor,
  command: string,
  options: { queue?: CheckQueue | undefined; signal: AbortSignal; timeoutMs?: number },
): Promise<{ exitCode: number; output: string }> {
  const release = options.queue ? await options.queue.acquire({ signal: options.signal }) : () => {};
  try {
    const result = await executor.exec(["bash", "-c", `${LOW_PRIORITY}\n${CHECK_ENV}\n${command}`], {
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? PROJECT_CHECK_TIMEOUT_SECONDS * 1000,
      maxOutputBytes: OUTPUT_BYTES,
    });
    return { exitCode: result.exitCode, output: `${result.stdout}\n${result.stderr}` };
  } catch (error) {
    if (options.signal.aborted) throw error;
    if (error instanceof ExecInterruptedError) return { exitCode: -1, output: `${error.result.stdout}\n${error.result.stderr}\n(timed out)` };
    return { exitCode: -1, output: error instanceof Error ? error.message : String(error) };
  } finally {
    release();
  }
}

/** A path as one shell word. */
const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/** Files that never change what a check finds: no package is checked again for them. */
const INERT = /\.(md|mdx|png|jpe?g|gif|svg|webp|ico)$/i;

/**
 * The command with its placeholders filled in: `{base}` the commit the turn
 * started from; `{changed}` the files it changed under the check's folder,
 * relative to it; `{changedPackages}` a pnpm filter for the packages those
 * are in and everything that depends on them -- every package when a file
 * outside them changed, a root config or the lockfile.
 */
async function expand(check: GateCheck, base: string, run: Run): Promise<string> {
  let command = check.command.replaceAll("{base}", base);
  if (command.includes("{changed}")) {
    const folder = posix.normalize(check.cwd).replace(/\/$/, "");
    const inside = run.input.paths.flatMap((path) => {
      if (folder === ".") return [path];
      return path.startsWith(`${folder}/`) ? [path.slice(folder.length + 1)] : [];
    });
    command = command.replaceAll("{changed}", inside.map(quote).join(" "));
  }
  if (command.includes("{changedPackages}")) {
    const packages = await run.packages();
    const dirs = [...new Set(packages.filter((pkg) => pkg.paths.some((path) => !INERT.test(path))).map((pkg) => pkg.dir))];
    const filter = dirs.includes(".") ? [quote("--filter=*")] : dirs.map((dir) => quote(`--filter=...{./${dir}}`));
    command = command.replaceAll("{changedPackages}", filter.join(" "));
  }
  return command;
}

interface Package {
  /** Relative to the workspace; `.` for its root. */
  dir: string;
  name: string | null;
  /** The turn's paths in it. */
  paths: string[];
}

/** The package each path is in: the nearest folder above it with a package.json. Read through the executor, as the workspace may be elsewhere. */
async function packagesOf(executor: Executor, paths: string[]): Promise<Package[]> {
  const read = new Map<string, Promise<{ name: string | null } | null>>();
  const at = (dir: string) => {
    let found = read.get(dir);
    if (!found) {
      found = readJson(executor, dir === "." ? "package.json" : `${dir}/package.json`).then((json) => {
        if (!json || typeof json !== "object") return null;
        const name = (json as { name?: unknown }).name;
        return { name: typeof name === "string" ? name : null };
      });
      read.set(dir, found);
    }
    return found;
  };
  const packages = new Map<string, Package>();
  for (const path of paths.slice(0, 2000)) {
    let dir = posix.dirname(posix.normalize(path));
    for (;;) {
      const pkg = await at(dir);
      if (pkg) {
        const entry = packages.get(dir) ?? { dir, name: pkg.name, paths: [] };
        entry.paths.push(path);
        packages.set(dir, entry);
        break;
      }
      if (dir === "." || dir === "/" || dir.startsWith("..")) break;
      dir = posix.dirname(dir);
    }
  }
  return [...packages.values()];
}

/**
 * The check's answer at the turn's start: from this turn's earlier rounds
 * (the caller's), from disk, from another turn running the same comparison
 * now, or run here in the laid-out copy.
 */
async function baselineFor(run: Run, check: GateCheck, key: string, everyPackage: boolean, copy: () => SharedCopy): Promise<Before | null> {
  const { executor, shadow } = run.input;
  const root = executor.root();
  // Nothing to key it by: no starting tree, no comparison.
  if (!shadow) return null;
  const id = createHash("sha256").update(key).digest("hex").slice(0, 40);
  const timing = (cached: boolean) => run.input.observe?.check?.({ label: oneLine(check.label, 80), run: "baseline", seconds: 0, ...(cached ? { cached: true as const } : {}) });
  const kept = await readResult(root, id);
  if (kept) {
    gateBaselines.inc({ source: "disk" });
    timing(true);
    return kept;
  }
  const flight = `${root}\u0000${id}`;
  const running = comparing.get(flight);
  if (running) {
    gateBaselines.inc({ source: "shared" });
    // Stopped with the other turn: nothing to compare with, not this turn's error.
    return running.catch(() => null);
  }
  const result = (async () => {
    const tree = await copy().ready;
    if (!tree || run.input.signal.aborted) return null;
    const ran = await runCheck(run, check, join(tree.path, check.cwd), tree.base, "baseline", everyPackage);
    if (!ran) return null;
    gateBaselines.inc({ source: "run" });
    const before = { ...ran, root: tree.root };
    // A timeout says how loaded the server was, not what the tree is.
    if (!ran.timedOut) await writeResult(root, id, before).catch(() => {});
    return before;
  })();
  comparing.set(flight, result);
  try {
    return await result;
  } finally {
    comparing.delete(flight);
  }
}

/** Comparisons running now, by workspace and key: a second turn waits for the first's. */
const comparing = new Map<string, Promise<Before | null>>();

async function readResult(root: string, id: string): Promise<Before | null> {
  try {
    const file = join(await agentPath(root, RESULTS), `${id}.json`);
    const info = await stat(file);
    if (Date.now() - info.mtimeMs > RESULT_TTL_MS) return null;
    const kept = JSON.parse(await readFile(file, "utf8")) as Partial<Before>;
    if (typeof kept.ok !== "boolean" || typeof kept.exitCode !== "number" || typeof kept.output !== "string" || typeof kept.root !== "string") return null;
    return { ok: kept.ok, exitCode: kept.exitCode, timedOut: kept.timedOut === true, output: kept.output, root: kept.root };
  } catch {
    return null;
  }
}

/** Kept for a day, at most 64 MB in all, the oldest going first. */
async function writeResult(root: string, id: string, before: Before): Promise<void> {
  const dir = await agentPath(root, RESULTS);
  await mkdir(dir, { recursive: true });
  await writeFile(join(root, ".agent", BASELINES, ".gitignore"), "*\n");
  const temporary = join(dir, `.${id}.${randomBytes(4).toString("hex")}`);
  await writeFile(temporary, JSON.stringify(before));
  await rename(temporary, join(dir, `${id}.json`));
  const files = await Promise.all((await readdir(dir)).map(async (name) => {
    const info = await stat(join(dir, name)).catch(() => null);
    return info ? { name, size: info.size, at: info.mtimeMs } : null;
  }));
  let total = 0;
  const now = Date.now();
  for (const file of files.filter((f) => f !== null).sort((a, b) => b.at - a.at)) {
    total += file.size;
    if (now - file.at > RESULT_TTL_MS || total > RESULTS_MAX_BYTES) await rm(join(dir, file.name), { force: true }).catch(() => {});
  }
}

/**
 * Whether an error names files, none of which the turn changed or tests:
 * `a.test.ts` belongs with `a.ts`. One that names no file could be anyone's,
 * and is the turn's.
 */
function outsideChange(line: string, paths: string[], cwd: string): boolean {
  const named = [...line.matchAll(FILE)].map((match) => match[1]!.replace(/^\.\//, ""));
  if (named.length === 0) return false;
  const stem = (path: string) => posix.basename(path).replace(/(\.(test|spec))?\.[^.]+$/, "");
  const stems = new Set(paths.map(stem));
  const folder = posix.normalize(cwd);
  return named.every((file) => {
    const full = folder === "." ? file : posix.join(folder, file);
    return !paths.some((path) => path === file || path === full || path.endsWith(`/${file}`)) && !stems.has(stem(file));
  });
}
const FILE = /(?:^|[\s(["'`])((?:[\w@.+-]+\/)*[\w@+-][\w@.+-]*\.[A-Za-z]\w*)(?=$|[\s:(,'"`)\]])/g;

interface Baseline {
  /** Relative to the workspace. */
  path: string;
  base: string;
  /** The workspace's path as a command there prints it: another one on a headless node. */
  root: string;
  remove(): Promise<void>;
}

/** A laid-out starting tree, as one gate run holds it. */
interface SharedCopy {
  /** Null when it could not be laid out, or the turn was stopped first. */
  ready: Promise<Baseline | null>;
  release(): Promise<void>;
}

/** Copies being laid out or in use, by workspace, starting tree and base, with how many gate runs hold each. */
const copies = new Map<string, { ready: Promise<Baseline>; users: number; stop: AbortController }>();

/**
 * The turn's starting tree laid out, shared: a second turn from the same tree
 * waits for the copy the first is making rather than making its own (plan15
 * Phase 2). Removed when the last turn holding it lets go, and stopped then
 * if it is still being made.
 */
function shareCopy(input: GateInput, base: string, deadline: number): SharedCopy {
  const key = JSON.stringify([input.executor.root(), input.shadow?.dir, input.shadow?.tree, base]);
  let copy = copies.get(key);
  if (!copy) {
    const stop = new AbortController();
    const made = { users: 0, stop, ready: layOutBaseline({ ...input, signal: stop.signal }, base, deadline) };
    made.ready.catch(() => {
      if (copies.get(key) === made) copies.delete(key);
    });
    copies.set(key, made);
    copy = made;
  } else gateBaselines.inc({ source: "shared_copy" });
  const held = copy;
  held.users++;
  let released = false;
  return {
    ready: untilAborted(held.ready.catch(() => null), input.signal),
    release: async () => {
      if (released) return;
      released = true;
      if (--held.users > 0) return;
      if (copies.get(key) === held) copies.delete(key);
      held.stop.abort();
      await (await held.ready.catch(() => null))?.remove();
    },
  };
}

/** `promise`, or null as soon as `signal` aborts. */
function untilAborted<T>(promise: Promise<T | null>, signal: AbortSignal): Promise<T | null> {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    const onAbort = () => resolve(null);
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then((value) => {
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    });
  });
}

/**
 * The turn's starting tree as a checkout of its own, inside the workspace so
 * the same sandbox and toolchain reach it. The project's files, index and
 * refs are never touched.
 */
async function layOutBaseline(input: GateInput, base: string, deadline: number): Promise<Baseline> {
  const { executor, shadow, signal } = input;
  if (!shadow) throw new Error("no tree to compare with");
  const root = executor.root();
  const id = randomBytes(6).toString("hex");
  const path = `.agent/${BASELINES}/${id}`;
  const dir = join(await agentPath(root, BASELINES), id);
  const index = join(shadow.dir, `gate-${id}`);
  const remove = async () => {
    await rm(index, { force: true }).catch(() => {});
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  };
  const began = performance.now();
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(join(root, ".agent", BASELINES, ".gitignore"), "*\n");
    const env = { GIT_DIR: shadow.dir, GIT_WORK_TREE: dir, GIT_INDEX_FILE: index };
    // Writing out and committing a whole tree is as heavy as any check, so it
    // takes a place in the same queue.
    const release = input.queue ? await input.queue.acquire({ signal }) : () => {};
    let made;
    try {
      await runGit(["read-tree", shadow.tree], dir, SETUP_MS, { env });
      await runGit(["checkout-index", "--all", "--force"], dir, SETUP_MS, { env });
      made = await executor.exec(["bash", "-c", `${LOW_PRIORITY}\n${SETUP}`, "done-gate", path, base], {
        timeoutMs: Math.max(1, Math.min(SETUP_MS, deadline - Date.now())), signal,
      });
    } finally {
      release();
    }
    if (made.exitCode !== 0) throw new Error(`could not prepare the done gate's baseline: ${made.stderr.slice(0, 500)}`);
    const seconds = Math.round(performance.now() - began) / 1000;
    gateCheckSeconds.observe({ scope: "setup", run: "setup" }, seconds);
    input.observe?.check?.({ label: "comparison copy", run: "setup", seconds });
    return { path, base: "HEAD~1", root: made.stdout.trim(), remove };
  } catch (error) {
    await remove();
    throw error;
  }
}

/**
 * Makes the laid-out tree runnable. Two commits: the first lacks every file
 * that differs from `{base}` now, so `--changed HEAD~1` picks the same tests
 * there as `--changed {base}` does in the workspace. Then node_modules, link
 * by link, with the workspace's own packages pointing at the baseline's copy:
 * linked whole, they would be checked against the code the turn just changed.
 */
const SETUP = String.raw`
set -eu -o pipefail
shopt -s nullglob dotglob
here=$(pwd -P); base=$2
cd "$1"; there=$(pwd -P)
find "$there/.." -mindepth 1 -maxdepth 1 -type d -mmin +60 ! -name results -exec rm -rf {} +
g() { git -c user.name=ucch -c user.email=ucch@localhost -c commit.gpgsign=false -c core.hooksPath=/dev/null -c core.autocrlf=false -c gc.auto=0 "$@"; }
g init -q .
echo node_modules >> .git/info/exclude
g add -A -f .
{ git -C "$here" diff --name-only --no-renames -z "$base" --; git -C "$here" ls-files -o --exclude-standard -z; } |
  g update-index -z --force-remove --stdin
g commit -q --no-verify --allow-empty -m base
g add -A -f .
g commit -q --no-verify --allow-empty -m start

# Ignored, but read by type checkers and tests: copied, so nothing writes through.
cd "$here"
git ls-files -o -i --exclude-standard --directory -z | while IFS= read -r -d '' p; do
  p=${"$"}{p%/}
  case "$p" in .agent/*|*node_modules*) continue;; esac
  case "${"$"}{p##*/}" in dist|build|generated|.env|.env.*|*.d.ts) ;; *) continue;; esac
  [ -d "$there/$(dirname "$p")" ] && [ ! -e "$there/$p" ] && cp -a "$p" "$there/$p" || true
done

link() {
  local entry name target
  mkdir -p "$there/$1"
  for entry in "$here/$1"/*; do
    name=${"$"}{entry##*/}
    case "$name" in .vite|.vitest|.cache|.pnpm-*) continue;; esac # A tool's own state.
    if [ -L "$entry" ]; then
      target=$(readlink -f "$entry") || continue
      case "$target" in
        */node_modules/*) target=$entry;;
        "$here"/*) target=$there/${"$"}{target#"$here"/};;
      esac
      ln -s "$target" "$there/$1/$name"
    elif [ -d "$entry" ] && [ "${"$"}{name#@}" != "$name" ]; then
      link "$1/$name"
    else
      ln -s "$entry" "$there/$1/$name"
    fi
  done
}
find . \( -name .git -o -name .agent \) -prune -o -name node_modules -prune -print0 | while IFS= read -r -d '' dir; do
  dir=${"$"}{dir#./}
  if [ -d "$dir" ] && [ -d "$there/$(dirname "$dir")" ] && [ ! -e "$there/$dir" ]; then link "$dir"; fi
done
printf '%s\n' "$here"
`;

// eslint-disable-next-line no-control-regex -- strips terminal colours
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
const ERROR = /error|fail|fatal|exception|panic|cannot|not found|unexpected|[✗✘✖×⨯❌]/i;
/** Totals and the script runner's own epitaph: they follow from the errors. */
const SUMMARY = /^(\S+ \S+)?[$>] |ELIFECYCLE|ERR_PNPM_(RECURSIVE|RUN_FAILED)|"pnpm recursive run" failed|Some scripts failed: |^help: \S+: exit status|^Summary: \d+ fails|^ERROR\s+\S*@\S* \S+: `|^npm (ERR!|error)|^\S+ \S+: Failed$|^Exit status \d+$|^(Found|Test Files|Tests|Finished)\b|^✖ \d+ problems?|^[⎯\s]*Failed (Tests|Suites) \d+/i;
/** A test runner's progress: what passed, and what failed before it says why. */
const PROGRESS = /^[✓√✔]|^(PASS|ok)\b|^❯ .*\(\d+ tests?\b.*\)|^[×✗✕] .*\s\d+(\.\d+)?m?s$/;
const LOCATION = /[\w@./][\w@.+()[\]/-]+\.\w+[:(]\d+(?:[:,]\d+\)?)?/;

/** The lines that name an error, each with where it is when that is on a line nearby. */
export function errorLines(output: string, roots: (string | undefined)[] = []): string[] {
  let text = output.replace(ANSI, "").replace(/(?:file:\/\/)?[^\s"'`([]*\.agent\/cache\/done-gate\/[0-9a-f]+\/?/g, "");
  for (const root of roots) if (root) text = text.replaceAll(`file://${root}/`, "").replaceAll(`${root}/`, "").replaceAll(root, ".");
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const found: string[] = [];
  let heading = "";
  lines.forEach((line, i) => {
    // ESLint names the file once, above its errors.
    if (/^[\w@.+()[\]/-]+\.\w+$/.test(line)) heading = line;
    if (!ERROR.test(line) || SUMMARY.test(line) || PROGRESS.test(line)) return;
    if (/^\d+:\d+\s/.test(line) && heading) found.push(`${heading}:${line}`);
    else if (LOCATION.test(line)) found.push(line);
    else {
      const near = lines.slice(i + 1, i + 4);
      const next = near.findIndex((l) => ERROR.test(l) && !LOCATION.test(l));
      const at = (next < 0 ? near : near.slice(0, next)).map((l) => LOCATION.exec(l)?.[0]).find(Boolean);
      found.push(at ? `${line} (${at})` : line);
    }
  });
  return found.length > 0 ? found : lines.slice(-20);
}

/** An error without what moves between two runs: line numbers, timings, temporary names. */
function identity(line: string): string {
  return line
    .replace(/:\d+(?::\d+)?/g, ":#")
    .replace(/\(\d+,\d+\)/g, "(#)")
    .replace(/\b\d+(?:\.\d+)?\s?m?s\b/g, "#s")
    .replace(/\/tmp\/\S+/g, "/tmp/#")
    .replace(/\s+/g, " ");
}

/** The errors now, split into those the start of the turn did not have and those it did. */
function splitErrors(now: Outcome, before: Outcome | undefined, roots: (string | undefined)[]): { fresh: string[]; old: string[] } {
  // Counted: a second copy of an old error is a new one.
  const counts = new Map<string, number>();
  for (const line of before ? errorLines(before.output, roots) : []) counts.set(identity(line), (counts.get(identity(line)) ?? 0) + 1);
  const fresh: string[] = [];
  const old: string[] = [];
  for (const line of errorLines(now.output, roots)) {
    const count = counts.get(identity(line)) ?? 0;
    if (count > 0) counts.set(identity(line), count - 1);
    (count === 0 ? fresh : old).push(line);
  }
  return { fresh, old };
}

const bytes = (text: string) => Buffer.byteLength(text);
const oneLine = (text: string, max = LINE_CHARS) => {
  const flat = [...text.replace(/\s+/g, " ").trim()];
  return flat.length > max ? `${flat.slice(0, max - 1).join("")}…` : flat.join("");
};

/** `lines` as a list within `budget` bytes, saying how many were left out. */
function list(lines: string[], budget: number): string {
  const kept: string[] = [];
  let size = 0;
  for (const line of lines) {
    const entry = `- ${oneLine(line)}\n`;
    if (size + bytes(entry) > budget - 24) break;
    kept.push(entry);
    size += bytes(entry);
  }
  const more = lines.length - kept.length;
  return kept.join("") + (more > 0 ? `- … ${more} more\n` : "");
}

export function formatReport(
  failures: Failure[], open: string[],
  options: { compared: boolean; progressFile: string; info?: string[]; subagents?: { label: string; paths: string[] }[]; run?: boolean },
): string {
  const intro = "Not finished yet. Fix what is below, then end your turn.\n";
  const doubt = failures.length > 0 && !options.compared
    ? "Some checks could not be compared with the start of the turn: say so if an error was there before you.\n" : "";
  // A run's items are its features: only the harness or the evaluator closes them.
  const how = options.run
    ? "finish it and call run_feature_submit, or run_feature_block with what is missing; skipping does not close it"
    : "finish each, or mark it `- [~] skipped: <reason>`";
  const items = open.length === 0 ? "" :
    `\nOpen in ${options.progressFile}: ${how}.\n${list(open, OPEN_ITEMS_BYTES)}`;
  // Parent-gated subagents (plan15 Phase 2): whose changes the errors may be in.
  const helpers = failures.length === 0 || !options.subagents?.length ? "" :
    `\nThese checks covered your subagents' changes too:\n${list(options.subagents.map((s) => `${s.label}: ${s.paths.join(", ")}`), SUBAGENT_BYTES)}`;
  const info = !options.info?.length ? "" :
    `\nFor information, not yours to fix: these failed at the start of the turn as well, or are only in files it did not change.\n${list(options.info, INFO_BYTES)}`;
  let left = GATE_REPORT_MAX_BYTES - bytes(intro + doubt + items + helpers + info);
  const sections = failures.map((failure, i) => {
    const share = Math.floor(left / (failures.length - i));
    const full = `\n${oneLine(failure.check.label, 40)} failed (${failure.reason}): \`${oneLine(failure.check.command, 120)}\`\n`;
    const short = `\n${oneLine(failure.check.label, 12)} failed\n`;
    const heading = bytes(full) <= share ? full : short;
    const room = share - bytes(heading);
    const section = heading + (room > 60 ? list(failure.errors, room) : "");
    left -= bytes(section);
    return section;
  });
  return (intro + doubt + sections.join("") + items + helpers + info).trimEnd();
}
