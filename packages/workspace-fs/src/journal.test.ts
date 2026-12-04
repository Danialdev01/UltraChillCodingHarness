import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Journal, JournalPathError, safeRel, type JournalEntry } from "./journal.js";

let base: string;
let a: Journal;
let b: Journal;
const ROOTS = ["p1", ".resources/w1"];

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "journal-"));
  await mkdir(join(base, "a", "p1"), { recursive: true });
  await mkdir(join(base, "b"), { recursive: true });
  a = new Journal(join(base, "a"), join(base, "ja"));
  b = new Journal(join(base, "b"), join(base, "jb"));
});

afterEach(() => rm(base, { recursive: true, force: true }));

/** Copies what changed on `a` since `seq` to `b`, as the relay does. */
async function follow(seq: number): Promise<number> {
  await a.scan(ROOTS);
  const { entries, head } = await a.since(seq);
  async function* bodies() {
    for (const e of entries) if (e.op === "put") for await (const c of (await a.open(e.path, e.sha256)).stream) yield c as Buffer;
  }
  await b.apply(entries, bodies());
  return head;
}

describe("Journal (plan10 G1)", () => {
  it("journals puts, dirs, links and removals, and a follower ends up identical", async () => {
    await writeFile(join(base, "a", "p1", "a.txt"), "one");
    await mkdir(join(base, "a", "p1", ".git", "refs", "heads"), { recursive: true });
    await writeFile(join(base, "a", "p1", ".git", "HEAD"), "ref: refs/heads/main\n");
    await writeFile(join(base, "a", "p1", "run.sh"), "#!/bin/sh\n");
    await chmod(join(base, "a", "p1", "run.sh"), 0o755);
    await symlink("a.txt", join(base, "a", "p1", "link"));
    await mkdir(join(base, "a", "p1", "node_modules", "x"), { recursive: true });
    await writeFile(join(base, "a", "p1", "node_modules", "x", "i.js"), "ignored");
    await mkdir(join(base, "a", ".resources", "w1"), { recursive: true });
    await writeFile(join(base, "a", ".resources", "w1", "r.bin"), Buffer.alloc(300_000, 7));

    let seq = await follow(0);
    expect((await b.treeHash(ROOTS)).treeHash).toBe((await a.treeHash(ROOTS)).treeHash);
    expect(await readFile(join(base, "b", "p1", ".git", "HEAD"), "utf8")).toBe("ref: refs/heads/main\n");
    expect((await stat(join(base, "b", "p1", "run.sh"))).mode & 0o111).toBeTruthy();
    expect(await readlink(join(base, "b", "p1", "link"))).toBe("a.txt");
    await expect(stat(join(base, "b", "p1", "node_modules"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await stat(join(base, "b", ".resources", "w1", "r.bin"))).size).toBe(300_000);

    // Changes, a removal and a rescan with nothing new.
    await writeFile(join(base, "a", "p1", "a.txt"), "two");
    await rm(join(base, "a", "p1", "run.sh"));
    await mkdir(join(base, "a", "p1", "empty"));
    seq = await follow(seq);
    expect(await readFile(join(base, "b", "p1", "a.txt"), "utf8")).toBe("two");
    await expect(stat(join(base, "b", "p1", "run.sh"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await stat(join(base, "b", "p1", "empty"))).isDirectory()).toBe(true);
    expect((await a.scan(ROOTS)).changed).toBe(0);
    expect((await b.treeHash(ROOTS)).treeHash).toBe((await a.treeHash(ROOTS)).treeHash);
  });

  it("gives the last change per path, in order, and pages with a head to ack", async () => {
    await writeFile(join(base, "a", "p1", "x"), "1");
    await a.scan(ROOTS);
    await writeFile(join(base, "a", "p1", "x"), "22");
    await writeFile(join(base, "a", "p1", "y"), "y");
    await a.scan(ROOTS);
    const all = await a.since(0);
    expect(all.entries.filter((e) => e.path === "p1/x")).toHaveLength(1);
    expect(all.entries.find((e) => e.path === "p1/x")?.size).toBe(2);
    const seqs = all.entries.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((m, n) => m - n));
    const page = await a.since(0, 1);
    expect(page.entries).toHaveLength(1);
    expect(page.head).toBe(page.entries[0]!.seq);
  });

  it("refuses a body whose hash is wrong, and paths that climb out", async () => {
    const entry: JournalEntry = { seq: 1, op: "put", path: "p1/f", size: 3, sha256: createHash("sha256").update("abc").digest("hex"), mtime: 0, mode: 0o644 };
    await expect(b.apply([entry], (async function* () { yield Buffer.from("abd"); })())).rejects.toThrow(/sha256/);
    await expect(stat(join(base, "b", "p1", "f"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(b.apply([{ ...entry, path: "../escape" }], (async function* () {})())).rejects.toBeInstanceOf(JournalPathError);
    expect(() => safeRel("/abs")).toThrow(JournalPathError);
    // A link that points outside its tree is not made.
    await b.apply([{ seq: 1, op: "link", path: "p1/bad", size: 0, sha256: "", mtime: 0, target: "../../etc/passwd" }], (async function* () {})());
    await expect(stat(join(base, "b", "p1", "bad"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("will not hand out a file that changed after it was journaled", async () => {
    await writeFile(join(base, "a", "p1", "f"), "old");
    await a.scan(ROOTS);
    const [e] = (await a.since(0)).entries.filter((x) => x.op === "put");
    await writeFile(join(base, "a", "p1", "f"), "new!");
    await a.scan(ROOTS);
    await expect(a.open(e!.path, e!.sha256)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
