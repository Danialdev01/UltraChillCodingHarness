import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AGY_MANIFEST_URL, HarnessUpdater, compareVersions, defaultRun, parseVersion, prependPath, type RunResult } from "./harness-updates.js";

let tmp: string;
let root: string;
let image: string;

/** A fake CLI: a script that prints `output` for `--version`. */
async function fakeCli(path: string, output: string): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, `#!/bin/sh\necho "${output}"\n`);
  await chmod(path, 0o755);
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

/** npm and the two registries, faked: `npm install` writes a fake CLI into the prefix. */
function fakes(latest: { claude: string; codex: string; agy?: { version: string; payload: string; sha512?: string } }) {
  const npmCalls: string[][] = [];
  const run = async (argv: string[], options?: { env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<RunResult> => {
    if (argv[0] === "npm") {
      npmCalls.push(argv);
      const prefix = argv[argv.indexOf("--prefix") + 1]!;
      const spec = argv.at(-1)!;
      const version = spec.slice(spec.lastIndexOf("@") + 1);
      if (spec.startsWith("@anthropic-ai/claude-code@")) await fakeCli(join(prefix, "bin", "claude"), `${version} (Claude Code)`);
      else await fakeCli(join(prefix, "bin", "codex"), `codex-cli ${version}`);
      return { code: 0, stdout: "", stderr: "" };
    }
    return defaultRun(argv, options);
  };
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("claude-code")) return json({ version: latest.claude });
    if (url.includes("@openai/codex")) return json({ version: latest.codex });
    if (url === AGY_MANIFEST_URL) {
      if (!latest.agy) return new Response("nope", { status: 503 });
      const sha512 = latest.agy.sha512 ?? createHash("sha512").update(latest.agy.payload).digest("hex");
      return json({ version: latest.agy.version, url: "https://downloads.example/agy-linux", sha512 });
    }
    if (url === "https://downloads.example/agy-linux") return new Response(latest.agy!.payload);
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { run, fetch: fetchImpl, npmCalls };
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "ucch-harness-"));
  root = join(tmp, "harness");
  image = join(tmp, "image-bin");
  await fakeCli(join(image, "claude"), "2.0.0 (Claude Code)");
  await fakeCli(join(image, "codex"), "codex-cli 0.100.0");
  await fakeCli(join(tmp, "opt", "agy"), "1.5.22");
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

function updater(f: ReturnType<typeof fakes>, extra: { antigravityBin?: string } = {}) {
  return new HarnessUpdater({
    root,
    imageAgy: join(tmp, "opt", "agy"),
    run: f.run,
    fetch: f.fetch,
    path: () => prependPath(join(root, "bin"), image),
    ...extra,
  });
}

describe("versions", () => {
  it("reads the first version in a CLI's output", () => {
    expect(parseVersion("2.1.318 (Claude Code)")).toBe("2.1.318");
    expect(parseVersion("codex-cli 0.166.0")).toBe("0.166.0");
    expect(parseVersion("no version")).toBeNull();
  });

  it("compares numerically", () => {
    expect(compareVersions("0.10.0", "0.9.9")).toBeGreaterThan(0);
    expect(compareVersions("1.5.22", "1.5.22")).toBe(0);
    expect(compareVersions("2.0.0", "2.0.1")).toBeLessThan(0);
  });
});

describe("HarnessUpdater", () => {
  it("reports what runs and what is newest", async () => {
    const f = fakes({ claude: "2.1.0", codex: "0.100.0", agy: { version: "1.5.29", payload: "x" } });
    const u = updater(f);
    await u.reconcile();
    const status = await u.check();
    expect(status.map((s) => [s.id, s.installed, s.latest, s.updateAvailable])).toEqual([
      ["claude", "2.0.0", "2.1.0", true],
      ["codex", "0.100.0", "0.100.0", false],
      ["antigravity", "1.5.22", "1.5.29", true],
    ]);
  });

  it("links bin/agy to the image's agy at boot", async () => {
    const u = updater(fakes({ claude: "2.0.0", codex: "0.100.0" }));
    await u.reconcile();
    expect(await readlink(u.managedAgy)).toBe(join(tmp, "opt", "agy"));
  });

  it("updates the outdated CLIs and leaves the current ones", async () => {
    const payload = `#!/bin/sh\necho "1.5.29"\n`;
    const f = fakes({ claude: "2.1.0", codex: "0.100.0", agy: { version: "1.5.29", payload } });
    const u = updater(f);
    await u.reconcile();
    const results = await u.updateAll();
    expect(results.map((r) => [r.id, r.outcome, r.installed])).toEqual([
      ["claude", "updated", "2.1.0"],
      ["codex", "current", "0.100.0"],
      ["antigravity", "updated", "1.5.29"],
    ]);
    expect(f.npmCalls).toHaveLength(1);
    expect(await readlink(join(root, "bin", "claude"))).toBe(join(root, "npm", "bin", "claude"));
    expect(await readlink(u.managedAgy)).toBe(join(root, "antigravity", "agy-1.5.29"));
    const after = await u.check();
    expect(after.every((s) => !s.updateAvailable)).toBe(true);
    expect(after.find((s) => s.id === "claude")?.managed).toBe(true);
  });

  it("refuses an agy download whose checksum does not match", async () => {
    const f = fakes({ claude: "2.0.0", codex: "0.100.0", agy: { version: "1.5.29", payload: "evil", sha512: "a".repeat(128) } });
    const u = updater(f);
    await u.reconcile();
    const agy = (await u.updateAll()).find((r) => r.id === "antigravity")!;
    expect(agy.outcome).toBe("failed");
    expect(agy.message).toMatch(/checksum/);
    expect(await readlink(u.managedAgy)).toBe(join(tmp, "opt", "agy"));
  });

  it("does not touch an agy the operator pinned elsewhere", async () => {
    const pinned = join(tmp, "pinned", "agy");
    await fakeCli(pinned, "1.5.22");
    const f = fakes({ claude: "2.0.0", codex: "0.100.0", agy: { version: "1.5.29", payload: "x" } });
    const agy = (await updater(f, { antigravityBin: pinned }).updateAll()).find((r) => r.id === "antigravity")!;
    expect(agy.outcome).toBe("skipped");
  });

  it("drops an update the image has caught up with", async () => {
    const f = fakes({ claude: "2.1.0", codex: "0.100.0" });
    await updater(f).updateAll();
    expect((await lstat(join(root, "bin", "claude"))).isSymbolicLink()).toBe(true);
    // A rebuild with a newer pin.
    await fakeCli(join(image, "claude"), "2.2.0 (Claude Code)");
    await updater(f).reconcile();
    await expect(lstat(join(root, "bin", "claude"))).rejects.toThrow();
  });

  it("keeps an update newer than the image", async () => {
    const f = fakes({ claude: "2.1.0", codex: "0.100.0" });
    await updater(f).updateAll();
    await updater(f).reconcile();
    expect(await readlink(join(root, "bin", "claude"))).toBe(join(root, "npm", "bin", "claude"));
  });

  it("reports a registry it cannot reach as a failure, not an update", async () => {
    const f = fakes({ claude: "2.0.0", codex: "0.100.0" });
    const agy = (await updater(f).updateAll()).find((r) => r.id === "antigravity")!;
    expect(agy.outcome).toBe("failed");
    expect(agy.message).toMatch(/503/);
  });
});
