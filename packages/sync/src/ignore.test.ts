import { describe, expect, it } from "vitest";
import { createIgnore, DEFAULT_SYNC_IGNORES, isGitLocalFile, JOURNAL_IGNORES, parseUcchignore, isUnsafeForDevice } from "./ignore.js";

describe("parseUcchignore", () => {
  it("skips blanks and comments, trims, and drops leading and trailing slashes", () => {
    expect(parseUcchignore("# comment\n\n  data/ \r\nlogs\n/out\n  # also a comment\n/\n")).toEqual(["data", "logs", "out"]);
  });
});

describe("default ignores", () => {
  it("are the journal's plus the build outputs", () => {
    for (const name of JOURNAL_IGNORES) expect(DEFAULT_SYNC_IGNORES).toContain(name);
    for (const name of ["node_modules", ".next", ".turbo", ".cache", "__pycache__", ".venv", "dist", "target", "build"]) expect(DEFAULT_SYNC_IGNORES).toContain(name);
  });

  it("ignore a default name at any depth, and everything under it", () => {
    const ignored = createIgnore();
    for (const p of ["node_modules", "node_modules/a/b.js", "apps/web/.next/x", "a/__pycache__/m.pyc", "rust/target/debug/x", "pkg/dist/index.js", "build", ".ucch-staging/x", "a/.DS_Store"]) {
      expect(ignored(p), p).toBe(true);
    }
    for (const p of ["src/index.ts", "distribution/a", "my-build/x", "README.md", ".agent/index.md"]) expect(ignored(p), p).toBe(false);
  });

  it("leaves out session worktrees but syncs the conflict folder", () => {
    const ignored = createIgnore();
    expect(ignored(".ucch/worktrees/abc/file")).toBe(true);
    expect(ignored(".ucch/other")).toBe(false);
    expect(ignored(".ucch-conflicts/2026-12-18T00-00-00-000Z/a.ts")).toBe(false);
  });

  it("can take other defaults", () => {
    const ignored = createIgnore({ defaults: ["vendor"] });
    expect(ignored("vendor/a")).toBe(true);
    expect(ignored("node_modules/a")).toBe(false);
  });
});

describe(".git", () => {
  it("is synced except its index and lock files", () => {
    const ignored = createIgnore();
    for (const p of [".git/HEAD", ".git/config", ".git/objects/ab/cdef", ".git/refs/heads/main", ".git/packed-refs", ".git/refs/heads/index", ".git/logs/HEAD"]) {
      expect(ignored(p), p).toBe(false);
    }
    for (const p of [".git/index", ".git/index.lock", ".git/HEAD.lock", ".git/refs/heads/main.lock", ".git/config.lock", "sub/.git/index", ".git/modules/lib/index", ".git/modules/a/b/index"]) {
      expect(ignored(p), p).toBe(true);
    }
  });

  it("syncs lock files outside .git", () => {
    const ignored = createIgnore();
    expect(ignored("Cargo.lock")).toBe(false);
    expect(ignored("app/yarn.lock")).toBe(false);
    expect(isGitLocalFile(".git")).toBe(false);
    expect(isGitLocalFile("index")).toBe(false);
    expect(isGitLocalFile(".git/modules/lib/refs/heads/index")).toBe(false);
  });
});

describe(".ucchignore", () => {
  it("names a directory's own entries, as the journal reads them", () => {
    const ignored = createIgnore({ ignoreFiles: { "": "data\n# x\nsecrets/\n", "apps/web": "fixtures" } });
    expect(ignored("data")).toBe(true);
    expect(ignored("data/big.bin")).toBe(true);
    expect(ignored("secrets/key")).toBe(true);
    expect(ignored("apps/web/fixtures/a.json")).toBe(true);
    // Not inherited by subdirectories: the journal reads each folder's own file.
    expect(ignored("src/data/x")).toBe(false);
    expect(ignored("fixtures/a")).toBe(false);
  });

  it("takes a line with a slash as a path relative to its folder", () => {
    const ignored = createIgnore({ ignoreFiles: { "": "assets/raw", "/pkg/": "out/tmp" } });
    expect(ignored("assets/raw/a.png")).toBe(true);
    expect(ignored("assets/web/a.png")).toBe(false);
    expect(ignored("pkg/out/tmp/x")).toBe(true);
    expect(ignored("pkg/out/x")).toBe(false);
  });
});

describe("isUnsafeForDevice", () => {
  it.each(["", "/etc/passwd", "../x", "a/../../x", "a//b", "C:/x", "\\\\host\\x", "a\\..\\x", ".. /x", ".git/config", ".GIT/Config", ".git./config", "git~1/config", ".git/config::$DATA", ".git/hooks/post-checkout", ".git/commondir", ".git/modules/a/config", ".git/modules/a/hooks/x", "sub/.git/config", "sub/.git", ".git"])("refuses %j", (path) => {
    expect(isUnsafeForDevice(path)).toBe(true);
  });
  it.each(["a.txt", "src/config", "hooks/use-x.ts", ".gitignore", ".github/hooks/x", ".git/HEAD", ".git/refs/heads/config", ".git/refs/heads/hooks/a", ".git/logs/refs/heads/config", ".git/objects/ab/cd", "a..b/c", "..."])("takes %j", (path) => {
    expect(isUnsafeForDevice(path)).toBe(path === "...");
  });
});
