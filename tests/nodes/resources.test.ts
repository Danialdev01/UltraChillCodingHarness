import { mkdir, readFile, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable, Writable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReadStream, createWriteStream } from "../../packages/workspace-fs/src/routed.js";
import { LocalBackend, ResourceKeyError } from "../../apps/server/src/resource-stores.js";
import { createHarness, type Harness, type HarnessNode } from "./harness.js";

/**
 * Plan10 F2 and F3: a node workspace's resources live on that node, and the
 * browser's downloads and uploads stream through main without main holding
 * the file.
 */

const W = "77777777-7777-4777-8777-777777777771";
const OTHER = "77777777-7777-4777-8777-777777777772";
const GB = 1024 ** 3;

let h: Harness;
let vps: HarnessNode;

beforeAll(async () => {
  h = await createHarness();
  vps = await h.addNode("vps-1");
  h.store.addWorkspace(W, { primaryNodeId: vps.id }, {});
  h.store.addWorkspace(OTHER, { primaryNodeId: vps.id }, {});
});

afterAll(() => h.close());

/** Peak resident memory above where it started, while `run` goes. */
async function peakGrowth(run: () => Promise<void>): Promise<number> {
  global.gc?.();
  const base = process.memoryUsage().rss;
  let peak = base;
  const timer = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage().rss);
  }, 20);
  try {
    await run();
  } finally {
    clearInterval(timer);
  }
  return Math.max(peak, process.memoryUsage().rss) - base;
}

describe("built-in resource store on the node (plan10 F2)", () => {
  it("writes, lists and reads a resource on the workspace's node", async () => {
    const store = new LocalBackend(join(h.mainRoot, ".resources", W));
    await store.write("docs/plan.txt", Buffer.from("on the node"), "text/plain");
    expect(await readFile(join(vps.node.config.workspaceRoot, ".resources", W, "docs", "plan.txt"), "utf8")).toBe("on the node");
    await expect(stat(join(h.mainRoot, ".resources"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await store.list("docs")).map((e) => e.key)).toEqual(["docs/plan.txt"]);
    const read = await store.read("docs/plan.txt", "bytes=3-6");
    expect(read?.range).toEqual({ start: 3, end: 6 });
    const chunks: Buffer[] = [];
    for await (const c of read!.stream) chunks.push(c as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe("the ");
  });

  it("refuses a link that leaves the store, on the node too", async () => {
    const nodeStore = join(vps.node.config.workspaceRoot, ".resources", W);
    const other = join(vps.node.config.workspaceRoot, ".resources", OTHER);
    await mkdir(other, { recursive: true });
    await writeFile(join(other, "secret.txt"), "theirs");
    await symlink(other, join(nodeStore, "escape"));
    const store = new LocalBackend(join(h.mainRoot, ".resources", W));
    await expect(store.write("escape/new.txt", Buffer.from("x"), "text/plain")).rejects.toBeInstanceOf(ResourceKeyError);
    await expect(store.read("escape/secret.txt")).rejects.toBeInstanceOf(ResourceKeyError);
  });
});

describe("streaming through main (plan10 F3)", () => {
  it("downloads 2 GB from a node workspace with main's memory flat", async () => {
    const dir = join(vps.node.config.workspaceRoot, ".resources", W, "big");
    await mkdir(dir, { recursive: true });
    const file = join(dir, "disk.img");
    await writeFile(file, "");
    await truncate(file, 2 * GB);
    let bytes = 0;
    const growth = await peakGrowth(async () => {
      await pipeline(
        createReadStream(join(h.mainRoot, ".resources", W, "big", "disk.img")),
        new Writable({
          write(chunk: Buffer, _enc, done) {
            bytes += chunk.length;
            done();
          },
        }),
      );
    });
    expect(bytes).toBe(2 * GB);
    expect(growth).toBeLessThan(256 * 1024 * 1024);
  }, 240_000);

  it("serves a range from the middle of a node file", async () => {
    const path = join(h.mainRoot, ".resources", W, "docs", "plan.txt");
    const chunks: Buffer[] = [];
    for await (const c of createReadStream(path, { start: 7, end: 10 })) chunks.push(c as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe("node");
  });

  it("uploads 512 MB to a node workspace with main's memory flat", async () => {
    await mkdir(join(vps.node.config.workspaceRoot, ".resources", W, "big"), { recursive: true });
    const chunk = Buffer.alloc(1024 * 1024, 7);
    let sent = 0;
    const source = new Readable({
      read() {
        if (sent >= 512) return this.push(null);
        sent++;
        this.push(chunk);
      },
    });
    const growth = await peakGrowth(() => pipeline(source, createWriteStream(join(h.mainRoot, ".resources", W, "big", "upload.bin"))));
    expect((await stat(join(vps.node.config.workspaceRoot, ".resources", W, "big", "upload.bin"))).size).toBe(512 * 1024 * 1024);
    expect(growth).toBeLessThan(256 * 1024 * 1024);
  }, 240_000);
});
