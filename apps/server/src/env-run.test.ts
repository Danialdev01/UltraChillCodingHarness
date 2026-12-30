import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HostExecutor } from "@ucch/agent";
import { runSpec, runWithEnv } from "./env-run.js";

const VALUE = "s3cret-value-0042";
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ucch-env-run-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
});
afterEach(() => rm(root, { recursive: true, force: true }));

const go = (args: Record<string, unknown>, value = VALUE) =>
  runWithEnv(runSpec(args), [{ name: "MY-KEY", value }], new HostExecutor(root), new AbortController().signal);

describe("a command as asked for", () => {
  it("refuses a reference in its text, and names that change what runs", () => {
    expect(() => runSpec({ command: "curl -H 'k: @{ENV-A}'", variables: [{ name: "A" }] })).toThrow("$NAME");
    for (const as of ["PATH", "LD_PRELOAD", "NODE_OPTIONS", "BASH_ENV", "GIT_SSH_COMMAND", "MY-KEY"]) {
      expect(() => runSpec({ command: "true", variables: [{ name: "A", as }] }), as).toThrow();
    }
    expect(() => runSpec({ command: "true", variables: [] })).toThrow();
    expect(() => runSpec({ command: "true", cwd: "../x", variables: [{ name: "A" }] })).toThrow();
  });
});

describe("running it", () => {
  it("gives the command the value, and the agent its name", async () => {
    const { content, isError } = await go({ command: 'test "$KEY" = "s3cret-""value-0042" && echo "same: $KEY" && echo "$KEY" >&2', variables: [{ name: "MY-KEY", as: "KEY" }] });
    expect(isError).toBe(false);
    expect(content).toContain("same: @{ENV-MY-KEY}");
    expect(content).toContain("[stderr]\n@{ENV-MY-KEY}");
    expect(content).not.toContain(VALUE);
  });

  it("warns about a file the value was written to, not one Git ignores", async () => {
    const { content } = await go({ command: 'echo ".cache" > .gitignore; echo "$KEY" > .cache; echo "$KEY" > out.txt', variables: [{ name: "MY-KEY", as: "KEY" }] });
    expect(content).toContain("- out.txt: @{ENV-MY-KEY}");
    expect(content).not.toContain("- .cache");
  });

  it("masks what a command printed before its time ran out", async () => {
    const { content, isError } = await go({ command: 'echo "$KEY"; sleep 20', timeout_ms: 1_000, variables: [{ name: "MY-KEY", as: "KEY" }] });
    expect(isError).toBe(true);
    expect(content).toContain("stopped after 1 seconds");
    expect(content).not.toContain(VALUE);
  });

  it("withholds output when the value is too short to hide", async () => {
    const { content } = await go({ command: 'echo "$KEY"', variables: [{ name: "MY-KEY", as: "KEY" }] }, "1234");
    expect(content).toBe("Exit code 0. The output is withheld: the value of MY-KEY is too short to be hidden in it.");
  });
});
