import { randomBytes } from "node:crypto";
import { mkdir, rm, writeFile } from "@ucch/workspace-fs/fs";
import { join, posix } from "node:path";
import { ExecInterruptedError, type Executor } from "@ucch/agent";
import { PROJECT_COMMANDS_FILE, ProjectCommandsFile, type ProjectCheckScope } from "@ucch/protocol";
import { PROJECT_CHECK_TIMEOUT_SECONDS, progressFileFor } from "@ucch/protocol/plain";
import { agentPath } from "./agent-sync.js";
import { runGit } from "./git-exec.js";

/**
 * The done gate: what still stands between a turn and "finished".
 *
 * The project's checks run on the tree as it is. Only when one fails is the
 * tree the turn started from laid out beside it, and the same check run there:
 * an error found in both was not this turn's, and is left out. The two are
 * compared error by error, not by exit code, so a broken build cannot hide a
 * new mistake, and a baseline that fails for a reason of its own hides nothing.
 */

export const GATE_REPORT_MAX_BYTES = 4096;
/** Within the 1,850 s a CLI's stop hook waits for its answer. */
const GATE_BUDGET_MS = 1_750_000;
const SETUP_MS = 60_000;
const OUTPUT_BYTES = 4 * 1024 * 1024;
const OPEN_ITEMS_BYTES = 1024;
const LINE_CHARS = 300;
const BASELINES = "cache/done-gate";

export interface GateInput {
  executor: Executor;
  stack: string | null;
  threadId: string;
  /** What the turn changed. */
  paths: string[];
  /** `turns.checkpoint_before`: the commit `{base}` names. HEAD when there is none. */
  base: string | null;
  /** The tree the turn started from, uncommitted work included, and the git directory holding it. Without it nothing is compared, and the report says so. */
  shadow?: { dir: string; tree: string };
  signal: AbortSignal;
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

/** The steps a progress file still has open. `- [x]` and `- [~] skipped: why` are settled. */
export function openItems(text: string): string[] {
  return text.split("\n").flatMap((line) => {
    const item = /^\s*[-*+]\s+\[ \]\s*(.*\S)/.exec(line)?.[1];
    return item ? [item] : [];
  });
}

/** Baselines of the turn's earlier rounds: its start does not change. Gone with the turn's signal. */
const remembered = new WeakMap<AbortSignal, Map<string, Before>>();

/**
 * What the agent still has to fix, at most 4 KB. Empty when every check passed
 * and nothing is open; null when there was nothing to check, or no answer (the
 * turn was stopped, or time ran out) -- never to be shown as a pass.
 */
export async function runDoneGate(input: GateInput, budgetMs = GATE_BUDGET_MS): Promise<string | null> {
  const { executor, signal } = input;
  if (signal.aborted || input.paths.length === 0) return null;
  const deadline = Date.now() + budgetMs;
  let baseline: Promise<Baseline | null> | undefined;
  try {
    const checks = await checksFor(executor, input.stack);
    const open = openItems(await executor.readFile(progressFileFor(input.threadId)).catch(() => ""));
    const base = await baseRef(executor, input.base, signal);

    const failed: { check: GateCheck; now: Outcome }[] = [];
    let unanswered = checks.length === 0;
    for (const check of checks) {
      const now = await runCheck(executor, check, check.cwd, base, deadline, signal);
      if (!now) unanswered = true;
      else if (!now.ok) failed.push({ check, now });
    }

    const known = remembered.get(signal) ?? new Map<string, Before>();
    remembered.set(signal, known);
    const failures: Failure[] = [];
    let compared = true;
    for (const { check, now } of failed) {
      // pnpm stopped at the first failing package, which may have failed before
      // the turn and hide one that did not. Both sides in the same mode: pnpm
      // prints each its own way.
      const everyPackage = STOPPED_EARLY.test(now.output);
      const seen = (everyPackage && await runCheck(executor, check, check.cwd, base, deadline, signal, true)) || now;
      const key = JSON.stringify([everyPackage, input.shadow, check.command, check.cwd, check.command.includes("{base}") ? [base, input.paths] : null]);
      let before = known.get(key);
      if (!before) {
        baseline ??= layOutBaseline(input, base, deadline).catch(() => null);
        const tree = await baseline;
        if (signal.aborted) return null;
        const ran = tree && await runCheck(executor, check, join(tree.path, check.cwd), tree.base, deadline, signal, everyPackage);
        if (ran) known.set(key, before = { ...ran, root: tree.root });
      }
      if (!before) compared = false;
      const roots = [executor.root(), before?.root];
      const errors = newErrors(seen, before, roots);
      // Out of time in both: the check is slow, and the turn did not make it so.
      if (errors.length === 0 && !(now.timedOut && !before?.timedOut)) continue;
      failures.push({
        check, errors,
        reason: now.timedOut ? `did not finish in ${check.timeoutMs / 1000} s` : `exit ${now.exitCode}`,
      });
    }
    if (signal.aborted) return null;
    if (failures.length === 0 && open.length === 0) return unanswered ? null : "";
    return formatReport(failures, open, { compared, progressFile: progressFileFor(input.threadId) });
  } catch (error) {
    if (signal.aborted) return null;
    throw error;
  } finally {
    await (await baseline)?.remove();
  }
}

/** The checkpoint when the project's git has it, else HEAD: what the turn left uncommitted. */
async function baseRef(executor: Executor, base: string | null, signal: AbortSignal): Promise<string> {
  if (!base || !/^[0-9a-f]{7,64}$/.test(base)) return "HEAD";
  const found = await executor.exec(["git", "cat-file", "-e", `${base}^{commit}`], { timeoutMs: 10_000, signal });
  return found.exitCode === 0 ? base : "HEAD";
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
 * Every package's errors rather than the first failing one's. Only ever for
 * the list: without bail, pnpm 10 exits 0 whatever failed. Unsorted, or pnpm 12
 * skips the packages that depend on a failed one.
 */
const EVERY_PACKAGE = `export${pnpmSetting("bail", "false")}${pnpmSetting("sort", "false")}`;
const STOPPED_EARLY = /ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL/;

/** Null when it could not run, or the gate's own time ran out first: that says nothing about the check. */
async function runCheck(
  executor: Executor, check: GateCheck, cwd: string, base: string, deadline: number, signal: AbortSignal, everyPackage = false,
): Promise<Outcome | null> {
  const left = deadline - Date.now();
  if (left <= 0) return null;
  const folder = posix.normalize(cwd).replace(/(?<=.)\/$/, "");
  const script = `${CHECK_ENV}\n${everyPackage ? EVERY_PACKAGE : ""}\n${check.command.replaceAll("{base}", base)}`;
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
}

interface Baseline {
  /** Relative to the workspace. */
  path: string;
  base: string;
  /** The workspace's path as a command there prints it: another one on a headless node. */
  root: string;
  remove(): Promise<void>;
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
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(join(root, ".agent", BASELINES, ".gitignore"), "*\n");
    const env = { GIT_DIR: shadow.dir, GIT_WORK_TREE: dir, GIT_INDEX_FILE: index };
    await runGit(["read-tree", shadow.tree], dir, SETUP_MS, { env });
    await runGit(["checkout-index", "--all", "--force"], dir, SETUP_MS, { env });
    const made = await executor.exec(["bash", "-c", SETUP, "done-gate", path, base], {
      timeoutMs: Math.max(1, Math.min(SETUP_MS, deadline - Date.now())), signal,
    });
    if (made.exitCode !== 0) throw new Error(`could not prepare the done gate's baseline: ${made.stderr.slice(0, 500)}`);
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
find "$there/.." -mindepth 1 -maxdepth 1 -type d -mmin +60 -exec rm -rf {} +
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

function newErrors(now: Outcome, before: Outcome | undefined, roots: (string | undefined)[]): string[] {
  // Counted: a second copy of an old error is a new one.
  const old = new Map<string, number>();
  for (const line of before ? errorLines(before.output, roots) : []) old.set(identity(line), (old.get(identity(line)) ?? 0) + 1);
  return errorLines(now.output, roots).filter((line) => {
    const count = old.get(identity(line)) ?? 0;
    if (count > 0) old.set(identity(line), count - 1);
    return count === 0;
  });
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
  failures: Failure[], open: string[], options: { compared: boolean; progressFile: string },
): string {
  const intro = "Not finished yet. Fix what is below, then end your turn.\n";
  const doubt = failures.length > 0 && !options.compared
    ? "Some checks could not be compared with the start of the turn: say so if an error was there before you.\n" : "";
  const items = open.length === 0 ? "" :
    `\nOpen in ${options.progressFile}: finish each, or mark it \`- [~] skipped: <reason>\`.\n${list(open, OPEN_ITEMS_BYTES)}`;
  let left = GATE_REPORT_MAX_BYTES - bytes(intro + doubt + items);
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
  return (intro + doubt + sections.join("") + items).trimEnd();
}
