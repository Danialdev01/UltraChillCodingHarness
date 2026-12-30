import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { openDatabase, runMigrations, users, workspaces } from "@ucch/db";
import { nativeFolders, prepareFolder } from "./native-folders.js";
import { linuxCommand } from "./native-tools.js";
import { migrateLegacyFolder } from "./dev-database.js";
import { WorkspaceFiles } from "./files.js";
import { removeProjectFolders } from "./project-files.js";
import { projectIdOfPath, projectRoot, sessionTree, setNativeFolder } from "./trees.js";

it("opens a selected folder, restores it and leaves its checkout and worktrees on disk after removal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "native-"));
  const path = join(dir, "my folder");
  const root = join(dir, "managed");
  const app = Fastify();
  const restarted = Fastify();
  vi.stubEnv("DATABASE_DRIVER", "pglite");
  vi.stubEnv("MIGRATIONS_DIR", "");
  try {
    await mkdir(path);
    await writeFile(join(path, "keep"), "original");
    expect((await prepareFolder(path, false)).sessionBranches).toBe(false);
    await prepareFolder(path, true);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: path, encoding: "utf8" });
    git("add", "keep");
    git("-c", "user.email=test@example.org", "-c", "user.name=Test", "commit", "-m", "initial");
    await runMigrations("memory://");
    const db = await openDatabase("memory://");
    const [user] = await db.insert(users).values({ login: "desktop" }).returning();
    const [ws] = await db.insert(workspaces).values({ hash: "abc123abc123", slug: "desktop", name: "Local", ownerUserId: user!.id }).returning();
    const register = (server: typeof app) => nativeFolders(server, db, root, "picker", user!.id, async (id) => id === ws!.id, new Map());
    await register(app);
    const open = (secret: string) => app.inject({ method: "POST", url: "/api/native/folders", headers: { "x-ucch-picker": secret },
      payload: { path, workspaceId: ws!.id, gitInit: false } });
    expect((await open("wrong")).statusCode).toBe(403);
    const create = (name: string, remote?: string) => app.inject({ method: "POST", url: "/api/native/folders",
      headers: { "x-ucch-picker": "picker" }, payload: { path: dir, workspaceId: ws!.id, gitInit: true, create: { name, remote } } });
    for (const name of ["../escape", "a/b", ".", "my folder", ".git", "C:\\temp"]) {
      expect((await create(name)).statusCode).toBe(400);
    }
    for (const remote of ["file:///tmp/repo", "ext::cmd", "https://user:secret@host/repo", "--help"]) {
      expect((await create("fresh", remote)).statusCode).toBe(400);
    }
    expect((await create("fresh", "http://git.lan/me/repo")).json().error).toContain("https:// or ssh://");
    // A clone that failed leaves nothing in the way of the next try.
    expect((await create("fresh", "https://127.0.0.1:1/me/repo.git")).json().error).toContain("Clone failed");
    const fresh = await create("fresh");
    expect(fresh.statusCode, fresh.body).toBe(200);
    expect(await readFile(join(dir, "fresh", ".git", "HEAD"), "utf8")).toContain("main");
    expect((await create("fresh")).statusCode).toBe(400);
    const response = await open("picker");
    expect(response.statusCode, response.body).toBe(200);
    const { projectId } = response.json<{ projectId: string }>();
    expect((await open("picker")).json()).toEqual(response.json());
    setNativeFolder(root, projectId, null);
    await register(restarted);
    expect(projectRoot(root, projectId)).toBe(path);
    expect(await new WorkspaceFiles(root).read(projectId, "keep")).toMatchObject({ content: "original" });
    const tree = sessionTree(root, projectId, "session");
    expect(tree).toBe(join(path, ".ucch", "worktrees", "session"));
    expect(projectIdOfPath(root, tree)).toBe(projectId);
    git("worktree", "add", "--quiet", "--detach", tree);
    await migrateLegacyFolder(path);
    expect(git("status", "--porcelain")).toBe("");
    expect((await readFile(join(path, ".git", "info", "exclude"), "utf8")).match(/\.ucch\/worktrees/g)).toHaveLength(1);
    expect(await removeProjectFolders(root, projectId)).toEqual([]);
    for (const folder of [tree, path]) expect(await readFile(join(folder, "keep"), "utf8")).toBe("original");
  } finally {
    vi.unstubAllEnvs();
    await app.close();
    await restarted.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 60000);

it("passes WSL paths and arguments without shell interpolation", () => {
  const env = { CODEX_HOME: "C:\\keys", WSLENV: "" };
  expect(linuxCommand("Ubuntu", "C:\\my project", ["codex", "--cd", "C:\\my project", "a & b"], env))
    .toEqual(["wsl.exe", "-d", "Ubuntu", "--cd", "/mnt/c/my project", "--", "codex", "--cd", "/mnt/c/my project", "a & b"]);
  expect(env.WSLENV).toBe("CODEX_HOME/p");
  expect(linuxCommand("Ubuntu", "\\\\wsl$\\Ubuntu\\home\\me", ["bash"])[4]).toBe("/home/me");
  expect(() => linuxCommand("Debian", "\\\\wsl$\\Ubuntu\\home\\me", ["bash"])).toThrow();
});
