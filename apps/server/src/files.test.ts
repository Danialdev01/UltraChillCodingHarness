import { mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConflictError, PathError, StaleWriteError, WorkspaceFiles, contentVersion } from "./files.js";

const PROJECT = "33333333-3333-3333-3333-333333333333";

let root: string;
let files: WorkspaceFiles;
/** The project's own directory inside the workspace root. */
let dir: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ucch-files-"));
  files = new WorkspaceFiles(root);
  dir = await files.ensureRoot(PROJECT);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("resolve", () => {
  const refused = [
    "../escape",
    "a/../../b",
    "/etc/hosts",
    "sub/../../../etc/passwd",
    "with\0nul",
    "",
    ".",
    ".git/config",
    ".git/hooks/pre-commit",
    "sub/.git/config",
    ".GIT/config",
  ];

  it.each(refused)("refuses %j", (path) => {
    expect(() => files.resolve(PROJECT, path)).toThrow(PathError);
  });

  it("keeps an ordinary path inside the project", () => {
    expect(files.resolve(PROJECT, "src/index.ts")).toBe(join(dir, "src/index.ts"));
    // Normalised on the way through, rather than refused for being untidy.
    expect(files.resolve(PROJECT, "./src/./index.ts")).toBe(join(dir, "src/index.ts"));
    expect(files.resolve(PROJECT, "src/nested/../index.ts")).toBe(join(dir, "src/index.ts"));
  });

  it("cannot reach another project's workspace", () => {
    // The neighbour is a sibling directory, which is exactly what `..` would
    // reach if the normalisation let it.
    expect(() => files.resolve(PROJECT, "../44444444-4444-4444-4444-444444444444/x")).toThrow(
      PathError,
    );
  });
});

describe("tree", () => {
  it("lists folders before files, each sorted by name", async () => {
    await mkdir(join(dir, "src/lib"), { recursive: true });
    await writeFile(join(dir, "README.md"), "# hi");
    await writeFile(join(dir, "package.json"), "{}");
    await writeFile(join(dir, "src/index.ts"), "export {}");

    const { tree, truncated } = await files.tree(PROJECT);
    expect(truncated).toBe(false);
    // Folders first, then files by name -- `localeCompare`, so the ordering
    // is the reader's ("package.json" before "README.md"), not ASCII's.
    expect(tree.map((n) => n.name)).toEqual(["src", "package.json", "README.md"]);
    expect(tree[0]!.children!.map((n) => n.name)).toEqual(["lib", "index.ts"]);
  });

  it("hides .git, which is thousands of entries nobody opened a tree to read", async () => {
    await mkdir(join(dir, ".git/objects"), { recursive: true });
    await writeFile(join(dir, ".gitignore"), "node_modules");

    const { tree } = await files.tree(PROJECT);
    expect(tree.map((n) => n.name)).toEqual([".gitignore"]);
  });

  it("shows node_modules but does not walk into it", async () => {
    await mkdir(join(dir, "node_modules/react"), { recursive: true });
    const { tree } = await files.tree(PROJECT);
    expect(tree[0]).toEqual({ name: "node_modules", children: [] });
  });

  it("lists a symlinked directory as a file rather than following it", async () => {
    const outside = await mkdtemp(join(tmpdir(), "ucch-outside-"));
    await writeFile(join(outside, "secret.txt"), "s3cret");
    await symlink(outside, join(dir, "link"));

    const { tree } = await files.tree(PROJECT);
    expect(tree).toEqual([{ name: "link" }]);
    await rm(outside, { recursive: true, force: true });
  });

  it("keeps every top-level folder when the tree is too big, dropping the deepest entries instead", async () => {
    // The first folder alone holds more than the 5,000 cap, deep inside it.
    // Walked depth first, it took the whole budget and b and c never showed.
    await mkdir(join(dir, "a/deep"), { recursive: true });
    await Promise.all(
      Array.from({ length: 5_100 }, (_, i) => writeFile(join(dir, "a/deep", `f${String(i).padStart(4, "0")}`), "")),
    );
    await mkdir(join(dir, "b"));
    await writeFile(join(dir, "b/index.ts"), "");
    await mkdir(join(dir, "c"));

    const { tree, truncated } = await files.tree(PROJECT);
    expect(truncated).toBe(true);
    expect(tree.map((n) => n.name)).toEqual(["a", "b", "c"]);
    expect(tree[1]!.children).toEqual([{ name: "index.ts" }]);
    // a, b, c, deep, index.ts: what is left of the budget goes to a/deep.
    expect(tree[0]!.children![0]!.children!.length).toBe(5_000 - 5);
  });

  it("creates the project directory when a clone never made one", async () => {
    const fresh = new WorkspaceFiles(root);
    const { tree } = await fresh.tree("55555555-5555-5555-5555-555555555555");
    expect(tree).toEqual([]);
  });
});

describe("read", () => {
  it("returns text", async () => {
    await writeFile(join(dir, "a.txt"), "hello");
    expect(await files.read(PROJECT, "a.txt")).toEqual({
      kind: "text",
      content: "hello",
      version: contentVersion("hello"),
    });
  });

  it("reports what it will not open", async () => {
    await mkdir(join(dir, "folder"));
    await writeFile(join(dir, "image.png"), Buffer.from([0x89, 0x50, 0x00, 0x01]));

    expect(await files.read(PROJECT, "folder")).toEqual({ kind: "directory" });
    expect(await files.read(PROJECT, "image.png")).toEqual({ kind: "binary" });
    expect(await files.read(PROJECT, "nope.txt")).toEqual({ kind: "missing" });
  });

  it("refuses to follow a symlink out of the workspace", async () => {
    const outside = await mkdtemp(join(tmpdir(), "ucch-outside-"));
    await writeFile(join(outside, "secret.txt"), "s3cret");
    await symlink(join(outside, "secret.txt"), join(dir, "innocent.txt"));

    await expect(files.read(PROJECT, "innocent.txt")).rejects.toThrow(PathError);
    await rm(outside, { recursive: true, force: true });
  });
});

describe("readBytes", () => {
  it("returns the bytes exactly as they are on disk", async () => {
    // The point of this method: `read` would call these bytes binary and
    // hand back nothing, because a preview needs the file, not a string.
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
    await writeFile(join(dir, "logo.png"), png);

    const result = await files.readBytes(PROJECT, "logo.png");
    expect(result.kind).toBe("file");
    if (result.kind === "file") {
      const chunks: Buffer[] = [];
      for await (const chunk of result.stream) chunks.push(chunk as Buffer);
      expect(Buffer.concat(chunks).equals(png)).toBe(true);
      expect(result.size).toBe(png.length);
    }
  });

  it("reports what it will not serve", async () => {
    await mkdir(join(dir, "folder"));
    expect(await files.readBytes(PROJECT, "folder")).toEqual({ kind: "directory" });
    expect(await files.readBytes(PROJECT, "nope.png")).toEqual({ kind: "missing" });
  });

  it("serves a range of a file over the preview cap only when the caller lifts it", async () => {
    const size = 17 * 1024 * 1024;
    await writeFile(join(dir, "clip.mp4"), "");
    await truncate(join(dir, "clip.mp4"), size);

    expect(await files.readBytes(PROJECT, "clip.mp4")).toEqual({ kind: "too_large", size });
    expect(await files.readBytesRanged(PROJECT, "clip.mp4", "bytes=0-9")).toEqual({ kind: "too_large", size });

    const result = await files.readBytesRanged(PROJECT, "clip.mp4", `bytes=${size - 4}-`, Infinity);
    expect(result).toMatchObject({ kind: "file", size, range: { start: size - 4, end: size - 1 } });
    if (result.kind === "file") {
      const chunks: Buffer[] = [];
      for await (const chunk of result.stream) chunks.push(chunk as Buffer);
      expect(Buffer.concat(chunks).length).toBe(4);
    }
  });

  it("is held to the same paths as every other read", async () => {
    for (const path of ["../escape.png", "/etc/hosts", "a/../../out.png"]) {
      await expect(files.readBytes(PROJECT, path)).rejects.toThrow(PathError);
    }
  });

  it("refuses to follow a symlink out of the workspace", async () => {
    // The one that matters most here: a link planted by the agent must not
    // become a way to serve the host's files to the browser.
    const outside = await mkdtemp(join(tmpdir(), "ucch-outside-"));
    await writeFile(join(outside, "secret.png"), "s3cret");
    await symlink(join(outside, "secret.png"), join(dir, "innocent.png"));

    await expect(files.readBytes(PROJECT, "innocent.png")).rejects.toThrow(PathError);
    await rm(outside, { recursive: true, force: true });
  });
});

describe("write with ifVersion", () => {
  it("saves over the version it was opened at", async () => {
    await writeFile(join(dir, "a.txt"), "one");
    await files.write(PROJECT, "a.txt", "two", contentVersion("one"));
    expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("two");
  });

  it("refuses a save over a file changed since, and hands back what is there", async () => {
    await writeFile(join(dir, "a.txt"), "theirs");
    const error = await files.write(PROJECT, "a.txt", "mine", contentVersion("one")).catch((e) => e);
    expect(error).toBeInstanceOf(StaleWriteError);
    expect(error.content).toBe("theirs");
    expect(error.version).toBe(contentVersion("theirs"));
    expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("theirs");
  });

  it("refuses a save over a file deleted since", async () => {
    const error = await files.write(PROJECT, "gone.txt", "mine", contentVersion("one")).catch((e) => e);
    expect(error).toBeInstanceOf(StaleWriteError);
    expect(error.content).toBeNull();
  });

  it("lets only one of two saves from the same version through", async () => {
    await writeFile(join(dir, "a.txt"), "base");
    const v = contentVersion("base");
    const results = await Promise.allSettled([
      files.write(PROJECT, "a.txt", "first", v),
      files.write(PROJECT, "a.txt", "second", v),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("first");
  });
});

describe("write", () => {
  it("creates a file, and says so", async () => {
    expect(await files.write(PROJECT, "src/new.ts", "export {}")).toBe("added");
    expect(await readFile(join(dir, "src/new.ts"), "utf8")).toBe("export {}");
  });

  it("overwrites an existing one, and says that instead", async () => {
    await writeFile(join(dir, "a.txt"), "old");
    expect(await files.write(PROJECT, "a.txt", "new")).toBe("modified");
    expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("new");
  });

  it("refuses a path outside the workspace", async () => {
    await expect(files.write(PROJECT, "../escaped.txt", "x")).rejects.toThrow(PathError);
  });

  it("refuses to write through a symlink that leaves the workspace", async () => {
    const outside = await mkdtemp(join(tmpdir(), "ucch-outside-"));
    await writeFile(join(outside, "target.txt"), "original");
    await symlink(join(outside, "target.txt"), join(dir, "link.txt"));

    await expect(files.write(PROJECT, "link.txt", "overwritten")).rejects.toThrow(PathError);
    expect(await readFile(join(outside, "target.txt"), "utf8")).toBe("original");
    await rm(outside, { recursive: true, force: true });
  });
});

describe("symlinked parents", () => {
  let outside: string;

  beforeEach(async () => {
    outside = await mkdtemp(join(tmpdir(), "ucch-outside-"));
    // What a cloned repository can ship: a directory that is really elsewhere.
    await symlink(outside, join(dir, "linked"));
  });

  afterEach(async () => {
    await rm(outside, { recursive: true, force: true });
  });

  it("refuses to write a new file under a symlinked directory", async () => {
    await expect(files.write(PROJECT, "linked/new.txt", "x")).rejects.toThrow(PathError);
    await expect(readFile(join(outside, "new.txt"), "utf8")).rejects.toThrow();
  });

  it("refuses to create a file or folder under one", async () => {
    await expect(files.create(PROJECT, "linked/new.txt", "file")).rejects.toThrow(PathError);
    await expect(files.create(PROJECT, "linked/deep/dir", "directory")).rejects.toThrow(PathError);
  });

  it("refuses to move a file into one", async () => {
    await writeFile(join(dir, "a.txt"), "x");
    await expect(files.move(PROJECT, "a.txt", "linked/a.txt")).rejects.toThrow(PathError);
    expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("x");
  });

  it("refuses to write through a dangling link", async () => {
    await symlink(join(outside, "not-yet.txt"), join(dir, "dangling.txt"));
    await expect(files.write(PROJECT, "dangling.txt", "x")).rejects.toThrow(PathError);
    await expect(readFile(join(outside, "not-yet.txt"), "utf8")).rejects.toThrow();
  });

  it("still allows a symlink that stays inside the workspace", async () => {
    await mkdir(join(dir, "real"));
    await symlink(join(dir, "real"), join(dir, "alias"));
    expect(await files.write(PROJECT, "alias/ok.txt", "x")).toBe("added");
    expect(await readFile(join(dir, "real/ok.txt"), "utf8")).toBe("x");
  });
});

describe("create", () => {
  it("makes an empty file and a directory", async () => {
    await files.create(PROJECT, "empty.ts", "file");
    await files.create(PROJECT, "src/components", "directory");

    expect(await readFile(join(dir, "empty.ts"), "utf8")).toBe("");
    expect((await files.tree(PROJECT)).tree.find((n) => n.name === "src")?.children).toEqual([
      { name: "components", children: [] },
    ]);
  });

  it("refuses to clobber what is already there", async () => {
    await writeFile(join(dir, "a.txt"), "keep me");
    await expect(files.create(PROJECT, "a.txt", "file")).rejects.toThrow(ConflictError);
    expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("keep me");
  });
});

describe("move", () => {
  it("moves a file into a folder that is not there yet", async () => {
    await writeFile(join(dir, "a.txt"), "x");
    expect(await files.move(PROJECT, "a.txt", "src/a.txt")).toBe(true);
    expect(await readFile(join(dir, "src/a.txt"), "utf8")).toBe("x");
    await expect(readFile(join(dir, "a.txt"), "utf8")).rejects.toThrow();
  });

  it("moves a directory with everything in it", async () => {
    await mkdir(join(dir, "src/lib"), { recursive: true });
    await writeFile(join(dir, "src/lib/x.ts"), "x");
    expect(await files.move(PROJECT, "src", "packages/src")).toBe(true);
    expect(await readFile(join(dir, "packages/src/lib/x.ts"), "utf8")).toBe("x");
  });

  it("refuses a directory into itself", async () => {
    await mkdir(join(dir, "src"), { recursive: true });
    await expect(files.move(PROJECT, "src", "src/src")).rejects.toThrow(PathError);
    await expect(files.move(PROJECT, "src", "src")).rejects.toThrow(PathError);
  });

  it("refuses to clobber what is already there", async () => {
    await writeFile(join(dir, "a.txt"), "a");
    await writeFile(join(dir, "b.txt"), "b");
    await expect(files.move(PROJECT, "a.txt", "b.txt")).rejects.toThrow(ConflictError);
    expect(await readFile(join(dir, "b.txt"), "utf8")).toBe("b");
  });

  it("reports a source that was not there", async () => {
    expect(await files.move(PROJECT, "missing.txt", "x.txt")).toBe(false);
  });

  it("will not move the project root", async () => {
    await expect(files.move(PROJECT, ".", "elsewhere")).rejects.toThrow(PathError);
  });
});

describe("remove", () => {
  it("deletes a file and reports a path that was not there", async () => {
    await writeFile(join(dir, "a.txt"), "x");
    expect(await files.remove(PROJECT, "a.txt")).toBe(true);
    expect(await files.remove(PROJECT, "a.txt")).toBe(false);
  });

  it("deletes a directory and everything in it", async () => {
    await mkdir(join(dir, "src/lib"), { recursive: true });
    await writeFile(join(dir, "src/lib/x.ts"), "x");

    expect(await files.remove(PROJECT, "src")).toBe(true);
    expect((await files.tree(PROJECT)).tree).toEqual([]);
  });

  it("will not delete the project root", async () => {
    // Deleting the project is a different act, with its own confirmation.
    await expect(files.remove(PROJECT, ".")).rejects.toThrow(PathError);
  });

  it("removes a symlink without touching what it points at", async () => {
    const outside = await mkdtemp(join(tmpdir(), "ucch-outside-"));
    await writeFile(join(outside, "keep.txt"), "keep");
    await symlink(join(outside, "keep.txt"), join(dir, "link.txt"));

    await expect(files.remove(PROJECT, "link.txt")).rejects.toThrow(PathError);
    expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("keep");
    await rm(outside, { recursive: true, force: true });
  });
});

describe("filesUnder", () => {
  it("lists a folder's files from the workspace root down, skipping what the tree skips", async () => {
    await mkdir(join(dir, "docs/guide"), { recursive: true });
    await mkdir(join(dir, "docs/node_modules/pkg"), { recursive: true });
    await writeFile(join(dir, "docs/intro.md"), "# Intro\n");
    await writeFile(join(dir, "docs/guide/setup.md"), "setup\n");
    await writeFile(join(dir, "docs/node_modules/pkg/index.js"), "x");
    await writeFile(join(dir, "docs/.env"), "SECRET=1");
    await writeFile(join(dir, "outside.md"), "no");

    const all = await files.filesUnder(PROJECT, "./docs/");
    expect(all?.folder).toBe("docs");
    expect(all?.paths.sort()).toEqual(["docs/.env", "docs/guide/setup.md", "docs/intro.md"]);

    const shown = await files.filesUnder(PROJECT, "docs", { hideSecrets: true });
    expect(shown?.paths.sort()).toEqual(["docs/guide/setup.md", "docs/intro.md"]);
  });

  it("is null for a file or a missing path, and refuses one out of the workspace", async () => {
    await writeFile(join(dir, "a.txt"), "a");
    expect(await files.filesUnder(PROJECT, "a.txt")).toBeNull();
    expect(await files.filesUnder(PROJECT, "nope")).toBeNull();
    await expect(files.filesUnder(PROJECT, "../x")).rejects.toThrow(PathError);
  });
});

describe("writeBytes", () => {
  const zipLike = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff, 0x00, 0x10])

  it("overwrites a file with the exact bytes, NULs included", async () => {
    await writeFile(join(dir, "book.xlsx"), Buffer.from([1, 2, 3]))
    expect(await files.writeBytes(PROJECT, "book.xlsx", zipLike)).toBe("modified")
    expect(Buffer.compare(await readFile(join(dir, "book.xlsx")), zipLike)).toBe(0)
  })

  it("creates a file that is not there yet", async () => {
    expect(await files.writeBytes(PROJECT, "docs/new.docx", zipLike)).toBe("added")
    expect(Buffer.compare(await readFile(join(dir, "docs/new.docx")), zipLike)).toBe(0)
  })

  it("saves over the version it was opened at", async () => {
    const before = Buffer.from([9, 0, 9])
    await writeFile(join(dir, "a.docx"), before)
    await files.writeBytes(PROJECT, "a.docx", zipLike, contentVersion(before))
    expect(Buffer.compare(await readFile(join(dir, "a.docx")), zipLike)).toBe(0)
  })

  it("refuses a save over a file changed since, without handing its bytes back as text", async () => {
    const theirs = Buffer.from([7, 0, 7])
    await writeFile(join(dir, "a.docx"), theirs)
    const error = await files.writeBytes(PROJECT, "a.docx", zipLike, contentVersion("one")).catch((e) => e)
    expect(error).toBeInstanceOf(StaleWriteError)
    expect(error.content).toBe("")
    expect(error.version).toBe(contentVersion(theirs))
    expect(Buffer.compare(await readFile(join(dir, "a.docx")), theirs)).toBe(0)
  })

  it("refuses a save over a file deleted since", async () => {
    const error = await files.writeBytes(PROJECT, "gone.docx", zipLike, contentVersion("one")).catch((e) => e)
    expect(error).toBeInstanceOf(StaleWriteError)
    expect(error.content).toBeNull()
  })

  it("refuses a path out of the workspace", async () => {
    await expect(files.writeBytes(PROJECT, "../escape.docx", zipLike)).rejects.toBeInstanceOf(PathError)
  })
})
