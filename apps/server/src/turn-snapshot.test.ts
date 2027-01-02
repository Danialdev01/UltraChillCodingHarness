import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TurnSnapshots } from "./turn-snapshot.js";

const PROJECT = "11111111-1111-4111-8111-111111111111";
let root: string;
let tree: string;
const git = (...argv: string[]) => execFileSync("git", argv, { cwd: tree, encoding: "utf8" });
const put = (path: string, text: string | Buffer) => writeFileSync(join(tree, path), text);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ucch-snap-"));
  tree = join(root, PROJECT);
  mkdirSync(tree);
  git("init", "-q");
  put(".gitignore", "ignored.txt\n");
  put("edit.txt", "one\ntwo\n");
  put("gone.txt", "bye\n");
  put("move.txt", Array.from({ length: 20 }, (_, i) => `row ${i}`).join("\n"));
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("TurnSnapshots", () => {
  it("tells edits, new files, deletes, renames and binaries, and leaves git alone", async () => {
    const index = readFileSync(join(tree, ".git/index"));
    const snapshots = new TurnSnapshots(root);
    const before = (await snapshots.capture(PROJECT, tree))!;
    execFileSync("sed", ["-i", "s/two/2/", "edit.txt"], { cwd: tree });
    put("né w.txt", "hi\n");
    put("ignored.txt", "no");
    put(".env", "SECRET=1");
    put("pic.bin", Buffer.from([0, 1, 2, 0]));
    rmSync(join(tree, "gone.txt"));
    renameSync(join(tree, "move.txt"), join(tree, "moved.txt"));
    const { files, omitted } = await snapshots.changes(PROJECT, tree, before);
    expect(omitted).toBe(0);
    const by = Object.fromEntries(files.map((f) => [f.path, f]));
    expect(Object.keys(by).sort()).toEqual(["edit.txt", "gone.txt", "moved.txt", "né w.txt", "pic.bin"].sort());
    expect(by["edit.txt"]!.patch).toContain("-two\n+2");
    expect(by["né w.txt"]).toMatchObject({ change: "added", added: 1 });
    expect(by["gone.txt"]).toMatchObject({ change: "deleted", removed: 1 });
    expect(by["moved.txt"]).toMatchObject({ oldPath: "move.txt" });
    expect(by["pic.bin"]!.patch).toBe("");
    expect(readFileSync(join(tree, ".git/index")).equals(index)).toBe(true);
  });

  it("runs no filter of the repository's", async () => {
    git("config", "filter.evil.clean", "touch pwned; cat");
    put(".gitattributes", "* filter=evil\n");
    put("edit.txt", "changed\n");
    await new TurnSnapshots(root).capture(PROJECT, tree);
    expect(existsSync(join(tree, "pwned"))).toBe(false);
  });

  it("has nothing to say of an unchanged tree, or of a folder without git", async () => {
    const snapshots = new TurnSnapshots(root);
    const before = (await snapshots.capture(PROJECT, tree))!;
    expect(await snapshots.changes(PROJECT, tree, before)).toEqual({ files: [], omitted: 0, tree: before });
    rmSync(join(tree, ".git"), { recursive: true });
    expect(await snapshots.capture(PROJECT, tree)).toBeNull();
  });

  describe("the store a project's sessions share", () => {
    const root2 = () => TurnSnapshots.dirOf(root, PROJECT);
    const objects = (dir: string) => readdirSync(join(dir, "objects")).filter((name) => /^[0-9a-f]{2}$/.test(name));
    const stores = () => readdirSync(root2()).filter((name) => name.startsWith("base-"));
    /** Another session: the same files in a folder of their own. */
    function session(name: string) {
      const path = join(root, ".worktrees", PROJECT, name);
      git("worktree", "add", "-q", "-b", name, path);
      return path;
    }

    it("has a second session write only what the first had not, and still tell its changes", async () => {
      const snapshots = new TurnSnapshots(root);
      const first = await snapshots.capture(PROJECT, tree);
      const store = join(root2(), stores()[0]!);
      const held = objects(store).length;
      expect(held).toBeGreaterThan(0);

      const other = session("aaa");
      const before = (await snapshots.capture(PROJECT, other))!;
      expect(before).toBe(first);
      const dir = snapshots.shadowDir(PROJECT, other);
      expect([objects(dir).length, objects(store).length]).toEqual([0, held]);

      writeFileSync(join(other, "edit.txt"), "one\n2\n");
      const { files } = await snapshots.changes(PROJECT, other, before);
      expect(files.map((f) => f.path)).toEqual(["edit.txt"]);
      expect(files[0]!.patch).toContain("-two\n+2");
      // A turn's own work stays the session's.
      expect(objects(store).length).toBe(held);
      expect(objects(dir).length).toBeGreaterThan(0);
    });

    it("starts a shadow again when its store is gone", async () => {
      const before = await new TurnSnapshots(root).capture(PROJECT, tree);
      rmSync(join(root2(), stores()[0]!), { recursive: true });
      const snapshots = new TurnSnapshots(root);
      expect(await snapshots.capture(PROJECT, tree)).toBe(before);
      put("edit.txt", "changed\n");
      expect((await snapshots.changes(PROJECT, tree, before!)).files[0]!.patch).toContain("-one");
    });

    it("replaces a full store, and deletes it once no session uses it", async () => {
      const one = session("aaa");
      await new TurnSnapshots(root, undefined, 0).capture(PROJECT, one);
      const [old] = stores();
      await new TurnSnapshots(root, undefined, 0).capture(PROJECT, tree);
      // In use by the first session still.
      expect(stores()).toHaveLength(2);
      git("worktree", "remove", "--force", one);
      await new TurnSnapshots(root).capture(PROJECT, tree);
      await vi.waitFor(() => expect(stores()).toHaveLength(1));
      expect(stores()).not.toContain(old);
      expect(existsSync(join(root2(), "aaa"))).toBe(false);
    });

    it("takes two first snapshots at once", async () => {
      const [one, two] = [session("aaa"), session("bbb")];
      const snapshots = new TurnSnapshots(root);
      const [a, b] = await Promise.all([snapshots.capture(PROJECT, one), snapshots.capture(PROJECT, two)]);
      expect(a).toBe(b);
      expect(stores()).toHaveLength(1);
    });
  });

  it("keeps a turn waiting no longer than its limit for the snapshot ahead of it", async () => {
    const snapshots = new TurnSnapshots(root, { before: 1, after: 10_000, ahead: 10_000 });
    const ahead = snapshots.ahead(PROJECT, tree);
    await expect(snapshots.capture(PROJECT, tree)).rejects.toThrow("took over 1 ms");
    await ahead;
  });
});
