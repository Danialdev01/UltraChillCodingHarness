import { execFile } from "node:child_process";
import { appendFile, lstat, mkdir, readFile, realpath, rmdir, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { projects, projectDevices, type Database } from "@ucch/db";
import { generateHash, LOCAL_NODE_ID } from "@ucch/protocol";
import { checkDistro, toWslPath } from "@ucch/providers/native-shell";
import { setNativeFolder } from "./trees.js";
import { prepareGit } from "./native-tools.js";
import { hasLocalSecret } from "./native-shell.js";

const run = promisify(execFile);
const createFolder = z.object({
  name: z.string().trim().min(1).max(200).regex(/^[^<>:"/\\|?*\p{Cc}]+$/u).refine((name) =>
    !name.endsWith(".") && !/^(?:\.git|\.ucch|con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name)),
  remote: z.string().max(2048).refine(validRemote).optional(),
});

function validRemote(remote: string) {
  if (/[\s\\?#\p{Cc}]/u.test(remote)) return false;
  if (/^git@[a-z\d][a-z\d.-]*:[\w./-]+$/i.test(remote)) return true;
  if (!/^(?:https|ssh):\/\//i.test(remote) || !URL.canParse(remote)) return false;
  const url = new URL(remote);
  return !!url.hostname && url.pathname.length > 1 && !url.password &&
    (!url.username || (url.protocol === "ssh:" && /^[\w.]+$/.test(url.username)));
}

async function createProjectFolder(path: string, create: z.infer<typeof createFolder>) {
  // Reserve a fresh target. Never clone into an existing empty directory.
  await mkdir(path);
  if (create.remote) {
    try {
      await run("git", ["clone", "--", create.remote, "."], {
        cwd: path, windowsHide: true, timeout: 600_000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "https:ssh" },
      });
    } catch {
      // Git empties the folder again, and an empty one would only refuse the
      // next try. One with something in it is left for the person to look at.
      const left = await rmdir(path).then(() => false, () => true);
      throw new Error(`Clone failed. Check the repository URL and local Git access.${left ? " Inspect the new folder before retrying." : ""}`);
    }
  }
}

const input = z.object({ create: createFolder.optional(), workspaceId: z.string().uuid(), path: z.string().min(1), gitInit: z.boolean(), distro: z.string().nullable().default(null) });

async function directory(path: string) {
  await mkdir(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  if (!(await lstat(path)).isDirectory()) throw new Error("Expected a directory without symlinks at " + path);
}

async function hasCommit(path: string): Promise<boolean> {
  return run("git", ["rev-parse", "--verify", "HEAD"], { cwd: path, windowsHide: true }).then(() => true, () => false);
}

export async function prepareFolder(path: string, gitInit: boolean) {
  const git = async (...args: string[]) => (await run("git", args, { cwd: path, windowsHide: true })).stdout.trim();
  const meta = join(path, ".git");
  const exists = await lstat(meta).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!exists && !gitInit) return { defaultBranch: "main", sessionBranches: false };
  if (!exists) await git("init", "-b", "main");
  const common = resolve(path, await git("rev-parse", "--git-common-dir"));
  const info = join(common, "info");
  await directory(info);
  const exclude = join(info, "exclude");
  const file = await lstat(exclude).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (file && !file.isFile()) throw new Error("Invalid Git exclude file");
  const prior = file ? await readFile(exclude, "utf8") : "";
  if (!prior.split(/\r?\n/).includes("/.ucch/worktrees/")) {
    await appendFile(exclude, (prior && !prior.endsWith("\n") ? "\n" : "") + "/.ucch/worktrees/\n");
  }
  await directory(join(path, ".ucch"));
  await directory(join(path, ".ucch", "worktrees"));
  const defaultBranch = await git("symbolic-ref", "--short", "HEAD").catch(() => "main");
  const sessionBranches = await hasCommit(path);
  return { defaultBranch, sessionBranches };
}

export async function nativeFolders(app: FastifyInstance, db: Database, root: string, secret: string | undefined,
  userId: string, allows: (workspace: string) => Promise<boolean>, workspaces: Map<string, string>) {
  const rows = () => db.select({ id: projects.id, workspaceId: projects.workspaceId, hash: projects.hash,
    path: projectDevices.localPath, distro: projectDevices.wslDistro, defaultBranch: projects.defaultBranch })
    .from(projects).innerJoin(projectDevices, eq(projectDevices.projectId, projects.id))
    .where(and(eq(projects.location, "native"), eq(projectDevices.nodeId, LOCAL_NODE_ID)));
  await db.update(projects).set({ remoteControl: false }).where(eq(projects.location, "native"));
  for (const row of await rows()) {
    setNativeFolder(root, row.id, row);
    // A first commit made since it was opened: its sessions can have branches now.
    const sessionBranches = await hasCommit(row.path);
    await db.update(projects).set({ sessionBranches }).where(eq(projects.id, row.id));
  }
  app.get<{ Params: { hash: string } }>("/api/native/folders/:hash", async (request, reply) => {
    if (!secret || !hasLocalSecret(secret, request.headers["x-ucch-picker"])) return reply.code(403).send({ error: "Use the desktop app" });
    const folder = (await rows()).find((row) => row.hash === request.params.hash);
    if (!folder || !(await allows(folder.workspaceId))) return reply.code(404).send({ error: "Unknown local project" });
    return { path: folder.path, name: basename(folder.path), defaultBranch: folder.defaultBranch };
  });

  let opening = false;
  app.post("/api/native/folders", async (request, reply) => {
    if (!secret || !hasLocalSecret(secret, request.headers["x-ucch-picker"])) return reply.code(403).send({ error: "Use the desktop picker" });
    const parsed = input.safeParse(request.body);
    if (!parsed.success && parsed.error.issues.every((issue) => issue.path.join(".") === "create.remote")) {
      return reply.code(400).send({ error: "This repository's address cannot be cloned from here: only https:// or ssh:// without a user name or password in it. Clone it yourself, then choose “Use a folder I have”" });
    }
    if (!parsed.success || !isAbsolute(parsed.data.path)) return reply.code(400).send({ error: "Invalid folder selection" });
    const { workspaceId, gitInit, distro } = parsed.data;
    if (!(await allows(workspaceId))) return reply.code(403).send({ error: "Cannot create projects in this workspace" });
    if (opening) return reply.code(409).send({ error: "Another folder is opening" });
    opening = true;
    try {
      const parent = await realpath(parsed.data.path);
      const path = parsed.data.create ? join(parent, parsed.data.create.name) : parent;
      const rel = relative(root, path);
      if (!rel || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep)) || !basename(path) || !(await stat(parent)).isDirectory()) {
        throw new Error("Pick a project folder outside the managed workspace directory");
      }
      if (distro) toWslPath(path, checkDistro(distro));
      const existing = (await rows()).find((row) => relative(row.path, path) === "");
      if (existing && existing.workspaceId !== workspaceId) throw new Error("This folder belongs to another workspace");
      if (existing && parsed.data.create) throw new Error("This folder is already registered");
      await prepareGit(root);
      if (parsed.data.create) await createProjectFolder(path, parsed.data.create);
      const settings = await prepareFolder(path, gitInit);
      const project = await db.transaction(async (tx) => {
        const row = existing ?? (await tx.insert(projects).values({
          workspaceId, userId, hash: generateHash(), name: basename(path), location: "native", homeNodeId: LOCAL_NODE_ID, ...settings,
        }).returning({ id: projects.id, hash: projects.hash }))[0]!;
        const device = { localPath: path, wsl: !!distro, wslDistro: distro, state: "in_sync" };
        await tx.insert(projectDevices).values({ projectId: row.id, nodeId: LOCAL_NODE_ID, ...device })
          .onConflictDoUpdate({ target: [projectDevices.projectId, projectDevices.nodeId], set: device });
        return row;
      });
      setNativeFolder(root, project.id, { path, distro });
      workspaces.set(project.id, workspaceId);
      return { hash: project.hash, projectId: project.id, name: basename(path) };
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "Could not open folder" });
    } finally {
      opening = false;
    }
  });
}
