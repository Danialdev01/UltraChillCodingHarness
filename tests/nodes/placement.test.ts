import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Command, DomainEvent } from "../../packages/protocol/src/index.js";
import { CloneReactor } from "../../apps/server/src/clone.js";
import { createHarness, type Harness, type HarnessNode } from "./harness.js";

const run = promisify(execFile);
const P = "55555555-5555-4555-8555-555555555555";
const W = "66666666-6666-4666-8666-666666666666";
const ID = ["-c", "user.name=T", "-c", "user.email=t@e", "-c", "commit.gpgsign=false"];

let h: Harness;
let vps: HarnessNode;
let origin: string;

beforeAll(async () => {
  h = await createHarness();
  vps = await h.addNode("vps-1");
  origin = await mkdtemp(join(tmpdir(), "ucch-origin-"));
  await run("git", ["init", "-b", "main", origin]);
  await writeFile(join(origin, "README.md"), "# hi\n");
  await run("git", ["-C", origin, ...ID, "add", "."]);
  await run("git", ["-C", origin, ...ID, "commit", "-m", "init"]);
}, 60_000);

afterAll(async () => {
  await h.close();
  await rm(origin, { recursive: true, force: true });
});

describe("a workspace placed on a node (plan10 D2)", () => {
  it("clones its project onto that node's disk, and nothing under main's root", async () => {
    h.store.addWorkspace(W, { primaryNodeId: vps.id }, { projects: [P] });
    const emitted: unknown[] = [];
    const errors: unknown[] = [];
    const clones = new CloneReactor(async (e) => void emitted.push(e), { workspaceRoot: h.mainRoot, timeoutMs: 60_000 }, (e) => errors.push(e));
    const event = { type: "project.created", projectId: P, workspaceId: W, hash: "abcdef123456", name: "hi", repoUrl: `file://${origin}`, defaultBranch: "main" } as Extract<DomainEvent, { type: "project.created" }>;
    clones.react({ type: "project.create", workspaceId: W, repoUrl: event.repoUrl } as Command, [event]);
    await clones.worker.drain();
    expect(errors.map((e) => String((e as Error).stack ?? e))).toEqual([]);
    expect(emitted).toHaveLength(1);
    expect(await readFile(join(vps.node.config.workspaceRoot, P, "README.md"), "utf8")).toBe("# hi\n");
    expect(await readdir(join(vps.node.config.workspaceRoot, P, ".git"))).toContain("HEAD");
    expect(await readdir(h.mainRoot)).toEqual([]);
  }, 60_000);
});
