import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HostExecutor } from "@ucch/agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checksFor, errorLines, formatReport, GATE_REPORT_MAX_BYTES, openItems, runDoneGate, skippedItems, type GateInput } from "./done-gate.js";
import { CheckQueue } from "./turn-scheduler.js";

const threadId = "abcdef12-0000-4000-8000-000000000000";
const progress = ".agent/progress/abcdef12.md";
let root: string;
let shadowDir: string;

const write = async (path: string, text: string) => {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), text);
};
const git = (args: string[], env: Record<string, string> = {}) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root, encoding: "utf8", env: { ...process.env, ...env } }).trim();
const commands = (...list: object[]) => write(".agent/commands.json",
  JSON.stringify({ commands: list.map((c, i) => ({ id: `c${i}`, label: `Check ${i}`, check: true, ...c })) }));
/** The turn starts here: what TurnSnapshots captures. */
function start(): GateInput {
  const env = { GIT_DIR: shadowDir, GIT_WORK_TREE: root };
  git(["add", "-A"], env);
  return {
    executor: new HostExecutor(root), stack: "node", threadId, paths: ["a.txt"], base: null,
    shadow: { dir: shadowDir, tree: git(["write-tree"], env) }, signal: new AbortController().signal,
  };
}
/** The report without its information section: what the agent is asked to fix. */
const work = (report: string | null) => report?.split("\nFor information")[0]!.trimEnd() ?? null;
const notYours = (report: string | null) => report?.split("\nFor information")[1] ?? "";
const baselines = () => existsSync(join(root, ".agent/cache/done-gate"))
  ? readdirSync(join(root, ".agent/cache/done-gate")).filter((n) => n !== ".gitignore" && n !== "results") : [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "done-gate-")));
  shadowDir = await mkdtemp(join(tmpdir(), "done-gate-shadow-"));
  git(["init", "-q"]);
  git(["init", "-q", "--bare", shadowDir]);
  await write(".gitignore", "node_modules/\ndist/\n");
  await write("a.txt", "fine\n");
  git(["add", "-A"]);
  git(["commit", "-qm", "first"]);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(shadowDir, { recursive: true, force: true });
});

// Prints one error per "bad" line of the tree, as a linter would.
const LINT = `! grep -rn --include='*.txt' --exclude-dir=.agent --exclude-dir=node_modules bad . | sed 's/^\\.\\///; s/$/: error/' | grep .`;

describe("checksFor", () => {
  const of = (stack: string | null = "node") => checksFor(new HostExecutor(root), stack);

  it("runs the marked commands in place of the defaults", async () => {
    await write("package.json", JSON.stringify({ packageManager: "pnpm@10", scripts: { lint: "x" } }));
    await commands({ command: "make check", scope: "lint", timeoutSeconds: 9 }, { command: "make dev", check: false });
    expect(await of()).toEqual([{ label: "Check 0", command: "make check", cwd: ".", scope: "lint", timeoutMs: 9000 }]);
  });

  it("falls back to the node defaults the project can run", async () => {
    await commands({ command: "pnpm dev", check: false });
    await write("package.json", JSON.stringify({ packageManager: "pnpm@10", scripts: { lint: "x", typecheck: "y" }, devDependencies: { vitest: "4" } }));
    expect((await of()).map((c) => [c.command, c.timeoutMs])).toEqual([
      ["pnpm typecheck", 300_000], ["pnpm lint", 300_000], ["pnpm exec vitest run --changed {base}", 300_000],
    ]);
    expect(await of("rust")).toEqual([]);
    await write("package.json", JSON.stringify({ scripts: { lint: "x" } }));
    expect(await of()).toEqual([]);
  });
});

describe("runDoneGate", () => {
  it("is empty when checks pass, and null when there is nothing to check", async () => {
    expect(await runDoneGate(start())).toBeNull();
    await commands({ command: "true" });
    const input = start();
    expect(await runDoneGate(input)).toBe("");
    expect(await runDoneGate({ ...input, paths: [] })).toBeNull();
    expect(await runDoneGate({ ...input, signal: AbortSignal.abort() })).toBeNull();
  });

  it("reports only errors the turn made, though uncommitted ones were there before", async () => {
    await commands({ command: LINT });
    await write("old.txt", "bad old\n");
    const input = start();
    expect(await runDoneGate(input)).toBe("");
    await write("old.txt", "moved down\nbad old\n");
    expect(await runDoneGate(input)).toBe("");
    await write("a.txt", "bad new\n");
    const report = await runDoneGate(input);
    expect(work(report)).toContain("a.txt:1:bad new: error");
    expect(work(report)).not.toContain("bad old");
    // Reported, as information (plan15 L5d).
    expect(notYours(report)).toMatch(/- Check 0: old\.txt:2:bad old: error/);
    expect(baselines()).toEqual([]);
    expect(git(["status", "--porcelain"])).not.toContain("cache");
  });

  it("leaves the project's files, index and history alone", async () => {
    await commands({ command: "echo 'error: no'; exit 1" });
    const input = start();
    await write("a.txt", "staged\n");
    git(["add", "a.txt"]);
    await write("a.txt", "then edited\n");
    const state = () => [git(["status", "--porcelain=v2"]), git(["rev-parse", "HEAD"]), git(["diff"])];
    const before = state();
    expect(await runDoneGate(input)).toBe("");
    expect(state()).toEqual(before);
  });

  it("gives {base} the checkpoint, and picks the same files in the baseline", async () => {
    // As `vitest --changed` works: only files that differ from the base are looked at.
    await commands({ scope: "test-changed", command: `bad=$({ git diff --name-only {base}...HEAD; git ls-files -mo --exclude-standard; git diff --cached --name-only; } | sort -u | grep txt | xargs -r grep -H bad); [ -z "$bad" ] || { echo "$bad" | sed 's/$/ error/'; exit 1; }` });
    const checkpoint = git(["rev-parse", "HEAD"]);
    await write("committed.txt", "bad but there\n");
    git(["add", "-A"]);
    git(["commit", "-qm", "second"]);
    await write("dirty.txt", "bad and dirty\n");
    const input = { ...start(), base: checkpoint };
    await write("dirty.txt", "bad and dirty\nmore\n");
    expect(await runDoneGate(input)).toBe("");
    await write("a.txt", "bad\n");
    expect(work(await runDoneGate(input))).toMatch(/- a\.txt:bad error$/);
    // A checkpoint this repository does not have is not passed on.
    expect(work(await runDoneGate({ ...input, base: "0123456789abcdef" }))).toMatch(/- a\.txt:bad error$/);
  });

  it("checks the baseline against its own copy of a workspace package", async () => {
    await write("packages/lib/value.txt", "good");
    await write("node_modules/.keep", "");
    await mkdir(join(root, "app/node_modules/@x"), { recursive: true });
    await write("app/package.json", "{}");
    await symlink("../../../packages/lib", join(root, "app/node_modules/@x/lib"));
    await write("dist/types.txt", "built");
    await commands({ cwd: "app", command: "test -f ../dist/types.txt || exit 0; grep -q good node_modules/@x/lib/value.txt || { echo 'use.ts:1:1 error: lib broke'; exit 1; }" });
    const input = start();
    await write("packages/lib/value.txt", "broken");
    expect(await runDoneGate(input)).toContain("use.ts:1:1 error: lib broke");
    expect(existsSync(join(root, "app/node_modules/@x/lib/value.txt"))).toBe(true);
  });

  it("reports a check that now runs out of time, with what it printed", async () => {
    await commands({ timeoutSeconds: 1, command: "grep -q fine a.txt || { echo 'error: waiting'; sleep 20; }" });
    const input = start();
    await write("a.txt", "slow\n");
    const report = await runDoneGate(input);
    expect(report).toContain("did not finish in 1 s");
    expect(report).toContain("error: waiting");
  }, 20_000);

  it("ignores a check too slow before the turn as well, and never passes one it had no time for", async () => {
    await commands({ timeoutSeconds: 1, command: "sleep 20" });
    expect(await runDoneGate(start())).toBe("");
    expect(await runDoneGate(start(), 200)).toBeNull();
  }, 20_000);

  it("runs the other checks when one's folder cannot be used", async () => {
    await commands({ cwd: "gone", command: "true" }, { cwd: "./", command: "true" });
    const input = start();
    expect(await runDoneGate(input)).toBeNull();
    await commands({ cwd: "../..", command: "true" }, { cwd: "./", command: LINT });
    await write("a.txt", "bad\n");
    expect(await runDoneGate(input)).toContain("a.txt:1:bad: error");
  });

  it("says so when there is no baseline to compare with", async () => {
    await commands({ command: "echo 'error: x'; exit 1" });
    for (const shadow of [undefined, { dir: shadowDir, tree: "0".repeat(40) }]) {
      const report = await runDoneGate({ ...start(), shadow });
      expect(report).toContain("could not be compared");
      expect(report).toContain("error: x");
    }
    expect(baselines()).toEqual([]);
  });

  it("fails on one package's new error behind another's old one, whatever pnpm exits with", async () => {
    await write("package.json", JSON.stringify({ name: "r", private: true, scripts: { lint: "pnpm -r --workspace-concurrency=1 lint" } }));
    await write("pnpm-workspace.yaml", "packages:\n  - a\n  - b\n");
    const lint = (name: string, dependencies = {}) => JSON.stringify({ name, dependencies, scripts: { lint: `! grep -H bad ${name}.txt | sed 's/$/ error/' | grep .` } });
    await write("a/package.json", lint("a"));
    await write("b/package.json", lint("b", { a: "workspace:*" }));
    await write("a/a.txt", "bad old\n");
    await write("b/b.txt", "fine\n");
    await commands({ command: "pnpm lint" });
    const input = start();
    expect(await runDoneGate(input)).toBe("");
    await write("b/b.txt", "bad new\n");
    const report = await runDoneGate(input);
    expect(work(report)).toContain("b.txt:bad new error");
    expect(work(report)).not.toContain("bad old");
  }, 30_000);

  it("runs a baseline once for all of a turn's rounds", async () => {
    await commands({ command: LINT });
    const input = start();
    const exec = vi.spyOn(input.executor, "exec");
    const checks = () => exec.mock.calls.filter(([argv]) => argv[0] === "bash").length;
    await write("a.txt", "bad one\n");
    await runDoneGate(input);
    const first = checks();
    await write("a.txt", "bad two\n");
    expect(await runDoneGate(input)).toContain("bad two");
    expect(checks() - first).toBe(1);
  });

  it("stops with the turn and cleans up", async () => {
    await commands({ command: "echo error; case $PWD in */done-gate/*) sleep 20;; esac; exit 1" });
    const controller = new AbortController();
    const run = runDoneGate({ ...start(), signal: controller.signal });
    await vi.waitFor(() => expect(baselines()).toHaveLength(1), { timeout: 5000 });
    controller.abort();
    expect(await run).toBeNull();
    expect(baselines()).toEqual([]);
  }, 10_000);

  it("lists the progress file's open steps", async () => {
    await commands({ command: "true" });
    await write(progress, "# Todo\n- [x] done\n- [~] skipped: no\n- [ ] write tests\n");
    const report = await runDoneGate(start());
    expect(report).toContain(`Open in ${progress}`);
    expect(report).toContain("- write tests");
    expect(report).not.toMatch(/done$|no$/m);
  });
});

describe("runDoneGate, cheaper (plan15)", () => {
  const results = () => existsSync(join(root, ".agent/cache/done-gate/results"))
    ? readdirSync(join(root, ".agent/cache/done-gate/results")).filter((name) => name.endsWith(".json")) : [];
  /** A new turn from the same tree: its own signal, so nothing is remembered from the last. */
  const again = (input: GateInput): GateInput => ({ ...input, executor: new HostExecutor(root), signal: new AbortController().signal });
  const spy = (input: GateInput) => {
    const exec = vi.spyOn(input.executor, "exec");
    return {
      /** Runs in the laid-out copy: what a comparison costs. */
      baselineRuns: () => exec.mock.calls.filter(([argv, options]) => argv[0] === "bash" && String(options?.cwd ?? "").includes("done-gate")).length,
      layouts: () => exec.mock.calls.filter(([argv]) => argv.includes("done-gate")).length,
    };
  };

  it("keeps a comparison on disk for the next turn from the same tree, and not past a day", async () => {
    await commands({ command: LINT });
    await write("old.txt", "bad old\n");
    const input = start();
    await write("a.txt", "bad new\n");
    const first = spy(input);
    expect(work(await runDoneGate(input))).toContain("a.txt:1:bad new: error");
    expect([first.layouts(), first.baselineRuns()]).toEqual([1, 1]);
    expect(results()).toHaveLength(1);

    // Hit: another turn, another session, the same start.
    const second = again(input);
    const hit = spy(second);
    const timings: unknown[] = [];
    const report = await runDoneGate({ ...second, observe: { check: (timing) => timings.push(timing) } });
    expect(work(report)).toContain("a.txt:1:bad new: error");
    expect(work(report)).not.toContain("bad old");
    expect([hit.layouts(), hit.baselineRuns()]).toEqual([0, 0]);
    expect(timings).toContainEqual({ label: "Check 0", run: "baseline", seconds: 0, cached: true });

    // Miss: another starting tree.
    await write("other.txt", "fine\n");
    const moved = again(start());
    const miss = spy(moved);
    await runDoneGate(moved);
    expect(miss.baselineRuns()).toBe(1);
    expect(results()).toHaveLength(2);

    // Miss: a day old.
    const dir = join(root, ".agent/cache/done-gate/results");
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    for (const name of await readdir(dir)) await utimes(join(dir, name), old, old);
    const stale = again(input);
    const expired = spy(stale);
    await runDoneGate(stale);
    expect(expired.baselineRuns()).toBe(1);
  }, 30_000);

  it("waits for the copy another turn is laying out instead of making its own", async () => {
    // {changed} in the command: each turn's comparison is its own, the copy is shared.
    await commands({ command: `case $PWD in */done-gate/*) sleep 1;; esac; for f in {changed}; do grep -H bad "$f" | sed 's/$/: error/'; done | grep . && exit 1; exit 0` });
    const input = start();
    await write("a.txt", "bad\n");
    await write("b.txt", "bad\n");
    const one = { ...input, paths: ["a.txt"] };
    const two = { ...again(input), paths: ["a.txt", "b.txt"] };
    const [first, second] = [spy(one), spy(two)];
    const [a, b] = await Promise.all([runDoneGate(one), runDoneGate(two)]);
    expect(a).toContain("a.txt:bad: error");
    expect(b).toContain("b.txt:bad: error");
    expect(first.layouts() + second.layouts()).toBe(1);
    expect(first.baselineRuns() + second.baselineRuns()).toBe(2);
    // Removed by the last turn to let go of it.
    expect(baselines()).toEqual([]);
  }, 30_000);

  it("runs one comparison for two turns that need the same one at once", async () => {
    await commands({ command: `case $PWD in */done-gate/*) sleep 1;; esac; ${LINT}` });
    const input = start();
    await write("a.txt", "bad\n");
    const other = again(input);
    const [first, second] = [spy(input), spy(other)];
    const [a, b] = await Promise.all([runDoneGate(input), runDoneGate(other)]);
    expect(a).toContain("a.txt:1:bad: error");
    expect(b).toBe(a);
    expect(first.baselineRuns() + second.baselineRuns()).toBe(1);
  }, 30_000);

  it("fills {changed} and {changedPackages}, quoting paths with spaces", async () => {
    await write("package.json", JSON.stringify({ name: "root", private: true }));
    await write("pkgs/my lib/package.json", JSON.stringify({ name: "lib" }));
    await write("pkgs/my lib/src/it's.ts", "x");
    await write("pkgs/app/package.json", JSON.stringify({ name: "app" }));
    await commands(
      { command: `for f in {changed}; do echo "error: changed [$f]"; done; exit 1` },
      { command: `for f in {changedPackages}; do echo "error: package [$f]"; done; exit 1` },
      { cwd: "pkgs/my lib", command: `for f in {changed}; do echo "error: here [$f]"; done; exit 1` },
    );
    const input = { ...start(), shadow: undefined, paths: ["pkgs/my lib/src/it's.ts", "pkgs/app/README.md", "a b.txt"] };
    const report = await runDoneGate(input);
    expect(report).toContain("error: changed [pkgs/my lib/src/it's.ts]");
    expect(report).toContain("error: changed [a b.txt]");
    expect(report).toContain("error: here [src/it's.ts]");
    expect(report).not.toContain("error: here [a b.txt]");
    // A root file changed: every package. Without one, the packages and their dependents; a README alone changes none.
    expect(report).toContain("error: package [--filter=*]");
    const scoped = await runDoneGate({ ...input, paths: ["pkgs/my lib/src/it's.ts", "pkgs/app/README.md"] });
    expect(scoped).toContain("error: package [--filter=...{./pkgs/my lib}]");
    expect(scoped).not.toContain("pkgs/app}");
  });

  it("skips the every-package run when pnpm stopped at a package the turn changed", async () => {
    await write("package.json", JSON.stringify({ name: "r", private: true, scripts: { lint: "pnpm -r --workspace-concurrency=1 lint" } }));
    await write("pnpm-workspace.yaml", "packages:\n  - a\n  - b\n");
    const lint = (name: string, dependencies = {}) => JSON.stringify({ name, dependencies, scripts: { lint: `! grep -H bad ${name}.txt | sed 's/$/ error/' | grep .` } });
    await write("a/package.json", lint("a"));
    await write("b/package.json", lint("b", { a: "workspace:*" }));
    await write("a/a.txt", "fine\n");
    await write("b/b.txt", "fine\n");
    await commands({ command: "pnpm lint" });
    const input = { ...start(), paths: ["a/a.txt"] };
    await write("a/a.txt", "bad new\n");
    const exec = vi.spyOn(input.executor, "exec");
    const report = await runDoneGate(input);
    expect(report).toContain("a.txt:bad new error");
    const bails = exec.mock.calls.filter(([argv]) => argv[0] === "bash" && String(argv[2]).includes("bail=false"));
    expect(bails).toHaveLength(0);
  }, 30_000);

  it("reports an uncompared error only in files the turn did not touch as information, and passes", async () => {
    await commands({ command: "echo 'docs/far.ts:3:1 error: was broken'; exit 1" });
    const info: string[] = [];
    const input = { ...start(), shadow: undefined, paths: ["src/near.ts"], observe: { info: (text: string) => info.push(text) } };
    expect(await runDoneGate(input)).toBe("");
    expect(info.join("")).toContain("docs/far.ts:3:1 error: was broken");
    // In a file it changed, or the test of one, it is the turn's.
    expect(await runDoneGate({ ...input, paths: ["docs/far.ts"] })).toContain("docs/far.ts:3:1 error: was broken");
    await commands({ command: "echo 'FAIL src/near.test.ts > adds'; exit 1" });
    expect(await runDoneGate(input)).toContain("FAIL src/near.test.ts > adds");
  });

  it("waits in the server's queue, saying how many are ahead, and runs at low priority", async () => {
    await commands({ command: `[ "$(nice)" -ge 10 ] || { echo 'error: not lowered'; exit 1; }` });
    const queue = new CheckQueue(1);
    const held = await queue.acquire();
    const events: string[] = [];
    const run = runDoneGate({
      ...start(), queue,
      observe: { queued: (ahead) => events.push(`queued ${ahead}`), running: () => events.push("running"), check: (t) => events.push(`${t.run} ${t.queuedSeconds! > 0}`) },
    });
    await vi.waitFor(() => expect(events).toEqual(["queued 0"]));
    held();
    expect(await run).toBe("");
    expect(events).toEqual(["queued 0", "running", "now true"]);
  });

  it("names what it had no time for, quick checks first, and stops waiting in the queue when time is up", async () => {
    await commands({ label: "Tests", scope: "test-changed", command: "sleep 20" }, { label: "Lint", scope: "lint", command: "true" });
    const ran: string[] = [];
    const unfinished: string[][] = [];
    const observe = { check: (t: { label: string }) => ran.push(t.label), unfinished: (labels: string[]) => unfinished.push(labels) };
    expect(await runDoneGate({ ...start(), observe, budgetMs: 1500 })).toBeNull();
    expect(ran).toEqual(["Lint", "Tests"]);
    expect(unfinished).toEqual([["Tests"]]);
    const queue = new CheckQueue(1);
    const held = await queue.acquire();
    expect(await runDoneGate({ ...start(), queue, observe, budgetMs: 300 })).toBeNull();
    expect(unfinished[1]).toEqual(["Lint", "Tests"]);
    expect(queue.stats()).toEqual({ running: 1, waiting: 0 });
    held();
  }, 20_000);

  it("names the subagents whose changes it checked", () => {
    const failure = { check: { label: "Lint", command: "x", cwd: ".", timeoutMs: 1 }, reason: "exit 1", errors: ["a.ts:1 error"] };
    const report = formatReport([failure], [], { compared: true, progressFile: progress, subagents: [{ label: "Fix the parser", paths: ["src/a.ts", "src/b.ts"] }] });
    expect(report).toContain("covered your subagents' changes too");
    expect(report).toContain("- Fix the parser: src/a.ts, src/b.ts");
    expect(formatReport([], ["x"], { compared: true, progressFile: progress, subagents: [{ label: "S", paths: ["a"] }] })).not.toContain("subagents");
  });
});

it("reads open items only", () => {
  expect(openItems("- [ ] a\n  * [ ] b \n- [x] c\n- [~] d\n- [ ]\ntext [ ] e")).toEqual(["a", "b"]);
});

it("counts a skipped item as open in a run's thread (plan15 L2)", () => {
  expect(openItems("- [ ] a\n- [x] c\n- [~] skipped: windows", { skippedOpen: true })).toEqual(["a", "skipped: windows"]);
  expect(skippedItems("- [~] skipped: gpu\n- [x] b\n  * [~] signing")).toBe(2);
});

describe("in a run's thread (plan15 L2)", () => {
  it("asks for the run's open features in place of the progress file's items, and a skipped step stays open", async () => {
    await write(progress, "- [x] done\n- [~] skipped: needs Windows\n");
    await commands({ command: "true" });
    const report = await runDoneGate({ ...start(), run: { file: ".agent/runs/r/features.json", open: ["f-002 Pairs a device (claimed, not submitted)"] } });
    expect(report).toContain("Open in .agent/runs/r/features.json: finish it and call run_feature_submit");
    expect(report).toContain("f-002 Pairs a device");
    expect(report).toContain("skipped: needs Windows");
    expect(report).not.toContain("mark it `- [~] skipped");
  });

  it("passes once nothing in the run is open, whatever the progress file says was skipped", async () => {
    await write(progress, "- [x] done\n");
    await commands({ command: "true" });
    expect(await runDoneGate({ ...start(), run: { file: ".agent/runs/r/features.json", open: [] } })).toBe("");
  });

  it("outside a run, settles a skipped item and reports how many there were", async () => {
    await write(progress, "- [x] done\n- [~] skipped: gpu\n- [~] skipped: signing\n");
    await commands({ command: "true" });
    const info: string[] = [];
    expect(await runDoneGate({ ...start(), observe: { info: (text) => info.push(text) } })).toBe("");
    expect(info.join("\n")).toContain(`${progress} marks 2 items skipped.`);
  });
});

it("names where an error is when the tool prints that apart", () => {
  expect(errorLines("\u001b[31m× no-debugger: error\u001b[0m\n  ╭─[src/a.ts:3:1]\n")).toEqual(["× no-debugger: error (src/a.ts:3:1)"]);
  expect(errorLines("src/b.ts\n  3:5  error  Unused  no-unused\n✖ 1 problem")).toEqual(["src/b.ts:3:5  error  Unused  no-unused"]);
  expect(errorLines("/w/x/.agent/cache/done-gate/ab12/src/a.ts(1,2): error TS1\n/w/x/b.ts(1,2): error TS2", ["/w/x"]))
    .toEqual(["src/a.ts(1,2): error TS1", "b.ts(1,2): error TS2"]);
  expect(errorLines("✓ reports a failure 5ms\n❯ a.test.ts (2 tests | 1 failed) 9ms\n× sums 3ms\nFAIL a.test.ts > sums\nAssertionError: expected 1 to be 2\n\n ❯ a.test.ts:4:2"))
    .toEqual(["FAIL a.test.ts > sums", "AssertionError: expected 1 to be 2 (a.test.ts:4:2)"]);
  expect(errorLines("nothing matches")).toEqual(["nothing matches"]);
});

it("keeps the report within 4 KB with every failing check and open steps in it", () => {
  const check = (i: number) => ({ label: `Überprüfung ${i}`, command: "é".repeat(500), cwd: ".", timeoutMs: 1 });
  const errors = Array.from({ length: 200 }, (_, i) => `${i} ${"✗".repeat(400)}`);
  for (const count of [1, 3, 30]) {
    const failures = Array.from({ length: count }, (_, i) => ({ check: check(i), reason: "exit 1", errors }));
    const report = formatReport(failures, errors, { compared: false, progressFile: progress });
    expect(Buffer.byteLength(report)).toBeLessThanOrEqual(GATE_REPORT_MAX_BYTES);
    expect(report.match(/ failed/g)).toHaveLength(count);
    expect(report).toContain(`Open in ${progress}`);
  }
});
