import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SKILL_FILE_MAX } from "@ucch/protocol/plain";
import { SkillConflict, SkillLibrary, renderSkillMd, type SkillHome } from "./skill-folders.js";
import { enabledSkills } from "./skills.js";
import { memorySkillStore } from "./skills.test-support.js";

const USER = "u1";
const exists = (path: string) => stat(path).then(() => true, () => false);
const skillMd = (name: string, body = "Do the thing.", extra = "") => `---\nname: ${name}\ndescription: When to ${name}\n${extra}---\n\n${body}\n`;

let dir: string;
let root: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ucch-skill-folders-"));
  root = join(dir, "project");
});
afterEach(() => rm(dir, { recursive: true, force: true }));

function setup() {
  const memory = memorySkillStore();
  const changed: string[] = [];
  const errors: unknown[] = [];
  let project: Awaited<ReturnType<SkillHome["find"]>> = null;
  const home: SkillHome = {
    find: async () => project,
    ensure: async () => {
      await mkdir(root, { recursive: true });
      return (project = { workspaceId: "w", workspaceHash: "wh", projectId: "p", projectHash: "ph" });
    },
    ownerOf: async () => USER,
    session: async () => "sess",
  };
  const library = new SkillLibrary({
    store: memory.store,
    home,
    rootOf: () => root,
    changed: (_u, id) => changed.push(id),
    onError: (e) => errors.push(e),
  });
  const write = async (path: string, content: string | Buffer) => {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), content);
  };
  const names = async () => (await memory.store.list(USER)).map((s) => s.name);
  return { ...memory, library, changed, errors, write, names };
}

describe("skill folders", () => {
  it("writes existing skills out on first use, and syncs folders back", async () => {
    const t = setup();
    await t.store.insert(USER, { name: "old", description: "Kept", body: "Old body", auditStatus: "passed" }, []);
    expect(await t.library.chat(USER)).toEqual({ workspaceHash: "wh", projectHash: "ph", sessionHash: "sess" });
    expect(await readFile(join(root, "old/SKILL.md"), "utf8")).toContain("Old body");
    // Writing it out is not a change: it stays passed.
    expect((await t.store.list(USER))[0]!.auditStatus).toBe("passed");

    await t.write("video/SKILL.md", skillMd("video", "Watch.", "trigger: vid\nusageMode: auto\n"));
    await t.write("video/notes.md", "notes");
    await t.write("video/.env", "SECRET=1");
    await t.write(".agent/x/SKILL.md", skillMd("x"));
    await t.write("README.md", "hello");
    await t.library.sync(USER);
    const video = (await t.store.list(USER)).find((s) => s.name === "video")!;
    expect(video).toMatchObject({ body: "Watch.", trigger: null, usageMode: null, auditStatus: "pending" });
    expect((await t.store.files(video.id)).map((f) => f.path)).toEqual(["SKILL.md", "notes.md"]);
    expect(await t.names()).toEqual(["old", "video"]);
    expect(t.changed).toEqual([video.id]);
  });

  it("resets the audit when content changes, even after approval, and deletes with the folder", async () => {
    const t = setup();
    await t.library.ensure(USER);
    await t.write("a/SKILL.md", skillMd("a"));
    await t.library.sync(USER);
    const [a] = await t.store.list(USER);
    await t.store.update(a!.id, { auditStatus: "approved" });
    await t.library.sync(USER);
    expect((await t.store.list(USER))[0]!.auditStatus).toBe("approved");
    await t.write("a/extra.sh", "echo hi");
    await t.library.sync(USER);
    expect((await t.store.list(USER))[0]!.auditStatus).toBe("pending");
    expect(await enabledSkills(t.store, USER)).toEqual([]);
    await rm(join(root, "a"), { recursive: true });
    await t.library.sync(USER);
    expect(await t.names()).toEqual([]);
  });

  it("never deletes because the project is missing, or before it was written out", async () => {
    const t = setup();
    await t.library.ensure(USER);
    await t.write("a/SKILL.md", skillMd("a"));
    await t.library.sync(USER);
    await rm(root, { recursive: true });
    await t.library.sync(USER);
    expect(await t.names()).toEqual(["a"]);
    // A fresh, empty folder (no marker): skills are written back, not dropped.
    await mkdir(root);
    await t.library.sync(USER);
    expect(await t.names()).toEqual(["a"]);
    expect(await exists(join(root, "a/SKILL.md"))).toBe(true);
  });

  it("rejects symlinks and oversized folders, keeping what was synced", async () => {
    const t = setup();
    await t.library.ensure(USER);
    await t.write("a/SKILL.md", skillMd("a", "Safe."));
    await t.library.sync(USER);
    await writeFile(join(dir, "secret"), "outside");
    await mkdir(join(dir, "outside-skill"));
    await writeFile(join(dir, "outside-skill/SKILL.md"), skillMd("linked"));
    await symlink(join(dir, "secret"), join(root, "a/leak"));
    await symlink(join(dir, "outside-skill"), join(root, "linked"));
    await t.write("big/SKILL.md", skillMd("big"));
    await t.write("big/blob", Buffer.alloc(SKILL_FILE_MAX + 1));
    await t.write("a/SKILL.md", skillMd("a", "Changed."));
    await t.library.sync(USER);
    expect(await t.names()).toEqual(["a"]);
    const [a] = await t.store.list(USER);
    expect(a!.body).toBe("Safe.");
    expect((await t.store.files(a!.id)).some((f) => f.path === "leak")).toBe(false);
    expect(t.errors).toHaveLength(2);
  });

  it("writes the folder on API edits, renames it, and refuses taken names and triggers", async () => {
    const t = setup();
    await t.library.ensure(USER);
    const a = await t.library.create(USER, { name: "a", description: "A", body: "one", trigger: "alpha" }, "https://example.com/a");
    expect(await readFile(join(root, "a/SKILL.md"), "utf8")).toBe(renderSkillMd({ name: "a", description: "A", body: "one" }, "https://example.com/a"));
    await t.write("a/ref.md", "ref");
    await t.library.sync(USER);
    await t.library.update(USER, a.id, { name: "b", description: "A", body: "two", trigger: "alpha", usageMode: null });
    expect(await exists(join(root, "a"))).toBe(false);
    expect(await readFile(join(root, "b/SKILL.md"), "utf8")).toContain("source: https://example.com/a");
    await t.library.sync(USER);
    expect(await t.store.list(USER)).toMatchObject([{ id: a.id, name: "b", body: "two", trigger: "alpha" }]);
    await expect(t.library.create(USER, { name: "c", description: "C", body: "c", trigger: "alpha" })).rejects.toThrow(SkillConflict);
    expect(await t.library.remove(USER, a.id)).toBe(true);
    expect(await exists(join(root, "b"))).toBe(false);
  });
});
