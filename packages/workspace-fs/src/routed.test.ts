import { mkdtemp, mkdir as mkdirLocal, readFile as readLocal, rm as rmLocal, symlink, writeFile as writeLocal } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { LinkChannel, NodeCallError, memoryTransportPair } from "@ucch/node-link";
import { jail, lexicalJail } from "./jail.js";
import { ownerOfPath, relativeToRoot } from "./layout.js";
import * as storage from "./routed.js";
import { fsHandlers } from "./serve.js";

const P = "11111111-1111-4111-8111-111111111111";
const W = "22222222-2222-4222-8222-222222222222";

let mainRoot: string;
let nodeRoot: string;
let outside: string;
let channel: LinkChannel;
let generation = 1;
const changes: unknown[] = [];

beforeAll(async () => {
  mainRoot = await mkdtemp(join(tmpdir(), "ucch-main-"));
  nodeRoot = await mkdtemp(join(tmpdir(), "ucch-node-"));
  outside = await mkdtemp(join(tmpdir(), "ucch-outside-"));
  await writeLocal(join(outside, "secret"), "do not read");
  const [a, b] = memoryTransportPair();
  channel = new LinkChannel(a, { defaultDeadlineMs: 5000 });
  new LinkChannel(b, {
    handlers: fsHandlers(nodeRoot, { onChange: (c) => changes.push(c) }),
    checkFence: (_m, _p, g) => {
      if ((g ?? 0) < generation) throw new NodeCallError("ESTALE_GENERATION", "stale");
    },
  });
  // Project P lives on the node; everything else stays local.
  storage.setStorageRouter(async (path) => {
    const owner = ownerOfPath(mainRoot, path);
    if (owner?.kind !== "project" || owner.id !== P) return null;
    return { channel, rel: relativeToRoot(mainRoot, path)!, generation: 1, nodeId: "n1", workspaceId: W };
  });
});

afterAll(async () => {
  storage.setStorageRouter(null);
  for (const d of [mainRoot, nodeRoot, outside]) await rmLocal(d, { recursive: true, force: true });
});

afterEach(() => {
  generation = 1;
});

describe("ownerOfPath", () => {
  it("routes checkouts, worktrees, uploads, resources and knowledge bases", () => {
    expect(ownerOfPath("/w", `/w/${P}/src/a.ts`)).toEqual({ kind: "project", id: P });
    expect(ownerOfPath("/w", `/w/.worktrees/${P}/abc/x`)).toEqual({ kind: "project", id: P });
    // A session's folders say whose they are: it may be on another server.
    expect(ownerOfPath("/w", `/w/.worktrees/${P}/abcdef123456/x`)).toEqual({ kind: "project", id: P, session: "abcdef123456" });
    expect(ownerOfPath("/w", `/w/.snapshots/${P}/abcdef123456/HEAD`)).toEqual({ kind: "project", id: P, session: "abcdef123456" });
    expect(ownerOfPath("/w", `/w/.uploads/${P}/abcdef123456`)).toEqual({ kind: "project", id: P });
    expect(ownerOfPath("/w", `/w/.uploads/${P}/u1`)).toEqual({ kind: "project", id: P });
    expect(ownerOfPath("/w", `/w/.snapshots/${P}/thread/HEAD`)).toEqual({ kind: "project", id: P });
    expect(ownerOfPath("/w", `/w/.resources/${W}/f`)).toEqual({ kind: "workspace", id: W });
    expect(ownerOfPath("/w", `/w/.knowledge/${W}/doc`)).toEqual({ kind: "kbase", id: W });
    expect(ownerOfPath("/w", `/w/.knowledge/.uploads/x`)).toBeNull();
    expect(ownerOfPath("/w", `/w/.trash/x`)).toBeNull();
    expect(ownerOfPath("/w", `/etc/passwd`)).toBeNull();
    expect(ownerOfPath("/w", `/w`)).toBeNull();
    expect(relativeToRoot("/w", `/w/${P}/a`)).toBe(`${P}/a`);
  });
});

describe("the jail (B3)", () => {
  it("refuses lexical escapes", () => {
    expect(() => lexicalJail("/r", "../x")).toThrow(/outside/);
    expect(() => lexicalJail("/r", "/etc/passwd")).toThrow(/relative/);
    expect(() => lexicalJail("/r", "a/../../x")).toThrow(/outside/);
    expect(lexicalJail("/r", "a/b")).toBe("/r/a/b");
  });

  it("refuses a symlink that leads outside, but lets the link itself be removed", async () => {
    await mkdirLocal(join(nodeRoot, "j"), { recursive: true });
    await symlink(outside, join(nodeRoot, "j", "out"));
    await expect(jail(nodeRoot, "j/out/secret")).rejects.toMatchObject({ code: "EJAIL" });
    await expect(jail(nodeRoot, "j/out/new-file")).rejects.toMatchObject({ code: "EJAIL" });
    await expect(jail(nodeRoot, "j/out", { follow: false })).resolves.toBe(join(nodeRoot, "j", "out"));
    await symlink(join(outside, "missing"), join(nodeRoot, "j", "dangling"));
    await expect(jail(nodeRoot, "j/dangling")).rejects.toMatchObject({ code: "EJAIL" });
  });

  it("is enforced over the link too", async () => {
    await mkdirLocal(join(nodeRoot, P), { recursive: true });
    await symlink(outside, join(nodeRoot, P, "escape"));
    await expect(storage.readFile(join(mainRoot, P, "escape", "secret"), "utf8")).rejects.toMatchObject({ code: "EACCES" });
  });
});

describe("routed storage", () => {
  const remote = (...p: string[]) => join(mainRoot, P, ...p);
  const local = (...p: string[]) => join(mainRoot, "local", ...p);

  it("writes and reads a remote file onto the node's disk only", async () => {
    await storage.mkdir(remote("src"), { recursive: true });
    await storage.writeFile(remote("src", "a.txt"), "hello node");
    expect(await readLocal(join(nodeRoot, P, "src", "a.txt"), "utf8")).toBe("hello node");
    expect(await storage.readFile(remote("src", "a.txt"), "utf8")).toBe("hello node");
    expect(Buffer.isBuffer(await storage.readFile(remote("src", "a.txt")))).toBe(true);
    expect(await storage.exists(join(mainRoot, P, "src", "a.txt").replace(mainRoot, nodeRoot))).toBe(true);
    await expect(readLocal(remote("src", "a.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(changes).toContainEqual({ op: "put", path: `${P}/src/a.txt` });
  });

  it("keeps local paths local", async () => {
    await storage.mkdir(local(), { recursive: true });
    await storage.writeFile(local("x.txt"), "here");
    expect(await readLocal(local("x.txt"), "utf8")).toBe("here");
  });

  it("lists, stats and appends like node:fs", async () => {
    await storage.appendFile(remote("src", "a.txt"), "!");
    const names = await storage.readdir(remote("src"));
    expect(names).toEqual(["a.txt"]);
    const dirents = await storage.readdir(remote("src"), { withFileTypes: true });
    expect(dirents[0]!.isFile()).toBe(true);
    expect(dirents[0]!.name).toBe("a.txt");
    const s = await storage.stat(remote("src", "a.txt"));
    expect(s.isFile()).toBe(true);
    expect(s.size).toBe("hello node!".length);
    expect((await storage.stat(remote("src"))).isDirectory()).toBe(true);
    await expect(storage.stat(remote("nope"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(storage.access(remote("nope"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("renames, copies and removes on the node", async () => {
    await storage.rename(remote("src", "a.txt"), remote("src", "b.txt"));
    await storage.copyFile(remote("src", "b.txt"), remote("src", "c.txt"));
    expect(await storage.readFile(remote("src", "c.txt"), "utf8")).toBe("hello node!");
    await storage.rm(remote("src", "b.txt"));
    expect(await storage.exists(remote("src", "b.txt"))).toBe(false);
    await expect(storage.rename(remote("src", "c.txt"), local("c.txt"))).rejects.toMatchObject({ code: "EXDEV" });
    await storage.copyFile(remote("src", "c.txt"), local("c.txt"));
    expect(await readLocal(local("c.txt"), "utf8")).toBe("hello node!");
  });

  it("opens a read handle and streams ranges", async () => {
    await storage.writeFile(remote("big.bin"), Buffer.from("0123456789"));
    const handle = await storage.open(remote("big.bin"), "r");
    expect((await handle.stat()).size).toBe(10);
    const buf = Buffer.alloc(4);
    const { bytesRead } = await handle.read(buf, 0, 4, 3);
    expect(bytesRead).toBe(4);
    expect(buf.toString()).toBe("3456");
    await handle.close();
    const chunks: Buffer[] = [];
    for await (const c of storage.createReadStream(remote("big.bin"), { start: 2, end: 5 })) chunks.push(c as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe("2345");
  });

  it("keeps a stream open past the link's deadline while its reader is paused", async () => {
    const size = 8 * 1024 * 1024;
    await writeLocal(join(nodeRoot, P, "paused.mp4"), Buffer.alloc(size));
    const stream = storage.createReadStream(remote("paused.mp4"));
    await new Promise<void>((resolve) => stream.once("readable", () => resolve()));
    // The link in these tests gives a call 5 s.
    await new Promise((resolve) => setTimeout(resolve, 5_500));
    let bytes = 0;
    for await (const chunk of stream) bytes += (chunk as Buffer).length;
    expect(bytes).toBe(size);
  }, 15_000);

  it("stops the node's read when the reader goes away", async () => {
    await writeLocal(join(nodeRoot, P, "video.mp4"), Buffer.alloc(8 * 1024 * 1024));
    const stream = storage.createReadStream(remote("video.mp4"));
    await new Promise<void>((resolve) => stream.once("readable", () => resolve()));
    const pending = (channel as unknown as { pending: Map<string, unknown> }).pending;
    expect(pending.size).toBe(1);
    stream.destroy();
    await expect.poll(() => pending.size).toBe(0);
  });

  it("writes a stream", async () => {
    const ws = storage.createWriteStream(remote("stream.txt"));
    await new Promise<void>((resolve, reject) => {
      ws.on("close", resolve);
      ws.on("error", reject);
      ws.write("a");
      ws.write("b");
      ws.end("c");
    });
    expect(await storage.readFile(remote("stream.txt"), "utf8")).toBe("abc");
  });

  it("resolves realpath onto main's layout, and measures disk use", async () => {
    expect(await storage.realpath(remote("stream.txt"))).toBe(remote("stream.txt"));
    expect(await storage.du(remote("stream.txt"))).toBe(3);
  });

  it("reports a rejected upload even while the writer is waiting for drain", async () => {
    generation = 2;
    const stream = storage.createWriteStream(remote("rejected.bin"));
    const failed = new Promise<Error>((resolve) => stream.once("error", resolve));
    stream.write(Buffer.alloc(1024 * 1024));
    await expect(failed).resolves.toMatchObject({ code: "ESTALE_GENERATION" });
  });

  it("refuses a write from an older generation (the G3 fence)", async () => {
    generation = 2;
    await expect(storage.writeFile(remote("fenced.txt"), "x")).rejects.toMatchObject({ code: "ESTALE_GENERATION" });
    await expect(storage.mkdir(remote("fenced"))).rejects.toMatchObject({ code: "ESTALE_GENERATION" });
    await expect(storage.readFile(remote("stream.txt"), "utf8")).resolves.toBe("abc");
  });
});
