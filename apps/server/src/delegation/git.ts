import { createHash, randomBytes } from "node:crypto";
import { createReadStream as openLocal, createWriteStream as writeLocal } from "node:fs";
import * as local from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createReadStream, createWriteStream, lstat, mkdir, rm, writeFile } from "@ucch/workspace-fs/fs";
import { git, hasCommit, TRANSFER_TIMEOUT_MS } from "../nodes/repo-transfer.js";
import { nativeFolder, projectRoot } from "../trees.js";

/**
 * The commits of delegated work (plan17 D6), as git bundles.
 *
 * What another machine sends is unpacked into a bare repository of its own,
 * the *inbox*, which borrows the project's objects. The project's branches,
 * index and files are never written: the session is a clone made from the
 * inbox. The inbox stays, so the next task from the same machine sends only
 * what is new.
 *
 * Bundles are kept on this server's own disk. The repositories may be on
 * another server, which the routed file system and `git` reach.
 */

const CARRIER = "refs/ucch/transfer";
const RECEIVED = "refs/ucch/received";
/** Commits of earlier tasks an inbox keeps, to receive less next time. */
const RECEIVED_MAX = 20;
/** Commits a host names; more would cost more than they save. */
const TIPS_MAX = 400;

/** A repository's inbox: inside its `.git`, or in UCCH's data folder when the project is a folder of the person's own. */
export function inboxOf(workspaceRoot: string, projectId: string): string {
  return nativeFolder(workspaceRoot, projectId) ? join(workspaceRoot, ".delegated", `${projectId}.git`) : join(projectRoot(workspaceRoot, projectId), ".git", "ucch-delegated.git");
}

const there = (path: string) => lstat(path).then(() => true, () => false);

async function refsOf(dir: string, ...patterns: string[]): Promise<string[]> {
  const out = await git(dir, ["for-each-ref", "--sort=-committerdate", `--count=${TIPS_MAX}`, "--format=%(objectname) %(objecttype)", ...patterns], { read: true }).catch(() => "");
  return out.split("\n").filter((line) => line.endsWith(" commit")).map((line) => line.split(" ")[0]!);
}

/** The commits a project has, for the other side to leave out. */
export async function tipsOf(repo: string, inbox: string): Promise<string[]> {
  const [own, received] = await Promise.all([
    // Part of a history cannot be built on: what it lacks would be missing here too.
    isShallow(repo).then((part) => (part ? [] : refsOf(repo, "refs/heads", "refs/remotes"))),
    there(join(inbox, "HEAD")).then((yes) => (yes ? refsOf(inbox, RECEIVED) : [])),
  ]);
  return [...new Set([...received, ...own])].slice(0, TIPS_MAX);
}

export interface Bundle {
  bytes: number;
  sha256: string;
}

export async function digestOf(file: string): Promise<Bundle> {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of openLocal(file)) {
    hash.update(chunk as Buffer);
    bytes += (chunk as Buffer).length;
  }
  return { bytes, sha256: hash.digest("hex") };
}

/** Where git may write a file beside a repository, from the folder it runs in. */
async function spoolOf(repo: string): Promise<string> {
  const dot = await lstat(join(repo, ".git")).catch(() => null);
  if (dot?.isDirectory()) return ".git/ucch-transfer";
  if (!dot) return "ucch-transfer";
  // A worktree of the person's own: `.git` is a file that names the real one.
  return join((await git(repo, ["rev-parse", "--absolute-git-dir"], { read: true })).trim(), "ucch-transfer");
}
const inside = (repo: string, path: string) => (/^(?:[a-zA-Z]:)?[\\/]/.test(path) ? path : join(repo, path));

/**
 * `sha` and what it is made of, less what the other side has, as one file
 * here. Null when it has everything.
 */
export async function bundleOf(input: { repo: string; sha: string; have: readonly string[]; file: string }): Promise<Bundle | null> {
  const { repo, sha, file } = input;
  const have: string[] = [];
  // Asked in one call: a host may name hundreds, most of them unknown here.
  if (input.have.length) {
    const known = await git(repo, ["rev-list", "--no-walk", "--ignore-missing", ...input.have], { read: true }).catch(() => "");
    have.push(...known.split("\n").filter(Boolean));
  }
  if (have.length && !(await git(repo, ["rev-list", "--max-count=1", sha, "--not", ...have], { read: true })).trim()) return null;
  const id = randomBytes(8).toString("hex");
  const spool = await spoolOf(repo);
  const made = `${spool}/${id}.bundle`;
  const ref = `${CARRIER}/${id}`;
  await local.mkdir(dirname(file), { recursive: true });
  try {
    await mkdir(inside(repo, spool), { recursive: true });
    await git(repo, ["update-ref", ref, sha]);
    await git(repo, ["bundle", "create", "--quiet", made, ref, ...have.map((h) => `^${h}`)], {}, TRANSFER_TIMEOUT_MS);
    await pipeline(createReadStream(inside(repo, made)), writeLocal(file));
  } finally {
    await Promise.allSettled([rm(inside(repo, made), { force: true }), git(repo, ["update-ref", "-d", ref])]);
  }
  return digestOf(file);
}

/** A bundle's own account of itself: the refs it carries and the commits it builds on. */
export async function bundleHead(file: string): Promise<{ refs: { sha: string; ref: string }[]; needs: string[] }> {
  const handle = await local.open(file);
  try {
    let text = "";
    const buffer = Buffer.alloc(64 * 1024);
    // The header is lines of text up to an empty one; what follows is the pack.
    while (!text.includes("\n\n") && text.length < 4 * 1024 * 1024) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      text += buffer.toString("latin1", 0, bytesRead);
    }
    const lines = text.slice(0, text.indexOf("\n\n")).split("\n");
    if (!/^# v[23] git bundle$/.test(lines[0] ?? "")) throw new Error("what arrived is not a git bundle");
    const refs: { sha: string; ref: string }[] = [];
    const needs: string[] = [];
    for (const line of lines.slice(1)) {
      const need = /^-([0-9a-f]{40,64})/.exec(line);
      const ref = /^([0-9a-f]{40,64}) (.+)$/.exec(line);
      if (need) needs.push(need[1]!);
      else if (ref) refs.push({ sha: ref[1]!, ref: ref[2]! });
    }
    return { refs, needs };
  } finally {
    await handle.close();
  }
}

/** Thrown when a bundle builds on commits that are not here after all: ask for everything instead. */
export class MissingCommits extends Error {}

/**
 * Fetches a bundle into `repo` as one ref, and nothing else it carries. The
 * commit must be the one that was announced.
 */
async function unpack(input: { repo: string; file: string; sha: string; ref: string; strict: boolean }): Promise<void> {
  const { repo, file, sha, ref } = input;
  const head = await bundleHead(file);
  const carried = head.refs.find((r) => r.sha === sha);
  if (!carried || head.refs.length !== 1) throw new Error("the commits that arrived are not the ones that were announced");
  const id = randomBytes(8).toString("hex");
  const spool = await spoolOf(repo);
  const name = `${spool}/${id}.bundle`;
  const held: string[] = [];
  try {
    // Git takes a bundle only when what it builds on is reachable, not merely present.
    for (const [i, need] of head.needs.entries()) {
      if (!(await hasCommit(repo, need))) throw new MissingCommits("the commits that arrived build on some that are not here");
      const keep = `refs/ucch/needed/${id}-${i}`;
      await git(repo, ["update-ref", keep, need]);
      held.push(keep);
    }
    await mkdir(inside(repo, spool), { recursive: true });
    await pipeline(openLocal(file), createWriteStream(inside(repo, name)));
    await git(repo, [...(input.strict ? ["-c", "fetch.fsckObjects=true"] : []), "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", name, `+${carried.ref}:${ref}`], {}, TRANSFER_TIMEOUT_MS);
  } finally {
    await Promise.allSettled([rm(inside(repo, name), { force: true }), ...held.map((keep) => git(repo, ["update-ref", "-d", keep]))]);
  }
}

/** Makes the inbox when it is not there, borrowing the project's objects. */
async function openInbox(workspaceRoot: string, projectId: string): Promise<string> {
  const inbox = inboxOf(workspaceRoot, projectId);
  if (await there(join(inbox, "HEAD"))) return inbox;
  await mkdir(inbox, { recursive: true });
  await git(inbox, ["init", "--quiet", "--bare"]);
  const repo = projectRoot(workspaceRoot, projectId);
  const native = Boolean(nativeFolder(workspaceRoot, projectId));
  // Beside the project's own objects, a relative path means the same on any server.
  const objects = native ? (await git(repo, ["rev-parse", "--path-format=absolute", "--git-path", "objects"], { read: true })).trim().replaceAll("\\", "/") : "../../objects";
  await writeFile(join(inbox, "objects", "info", "alternates"), `${objects}\n`);
  return inbox;
}

/**
 * Puts the commits that came with a task into the project's inbox. `file` is
 * null when the project had them all. Throws `MissingCommits` after dropping
 * the inbox when it cannot be done with what is here.
 */
export async function receive(input: { workspaceRoot: string; projectId: string; id: string; file: string | null; sha: string }): Promise<{ from: string; sha: string }> {
  const { workspaceRoot, projectId, id, file, sha } = input;
  const inbox = await openInbox(workspaceRoot, projectId);
  const ref = `${RECEIVED}/${id}`;
  try {
    if (file) await unpack({ repo: inbox, file, sha, ref, strict: false });
    else if (await hasCommit(inbox, sha)) await git(inbox, ["update-ref", ref, sha]);
    else throw new MissingCommits("the commit to start from is not here");
    // The whole of it, not just its first commit: what was borrowed may have been cleaned up since.
    await git(inbox, ["rev-list", "--objects", "--max-count=1", sha], { read: true });
  } catch (error) {
    await rm(inbox, { recursive: true, force: true }).catch(() => {});
    throw error instanceof MissingCommits || !file ? error : new MissingCommits((error as Error).message);
  }
  const old = (await git(inbox, ["for-each-ref", "--sort=-committerdate", "--format=%(refname)", RECEIVED], { read: true })).split("\n").filter(Boolean);
  for (const name of old.slice(RECEIVED_MAX)) if (name !== ref) await git(inbox, ["update-ref", "-d", name]);
  return { from: inbox, sha };
}

/** Where a task's commits were put, for the clone that is made from them. */
export function receivedAt(workspaceRoot: string, projectId: string, sha: string): { from: string; sha: string } {
  return { from: inboxOf(workspaceRoot, projectId), sha };
}

/** Holds the commit a task was sent from until its result is back: nothing else points at it. */
export const holdRef = (id: string) => `refs/ucch/delegated/${id}`;

export async function hold(repo: string, id: string, sha: string): Promise<void> {
  await git(repo, ["update-ref", holdRef(id), sha]);
}

export async function letGo(repo: string, id: string): Promise<void> {
  await git(repo, ["update-ref", "-d", holdRef(id)]);
}

/** A result's commits, as the one branch it may write. Its objects are checked: another machine made them. */
export async function takeResult(input: { repo: string; file: string; sha: string; branch: string }): Promise<void> {
  await unpack({ repo: input.repo, file: input.file, sha: input.sha, ref: `refs/heads/${input.branch}`, strict: true });
}

/** A repository's first commits: the last way to tell that two are the same. */
export async function rootsOf(repo: string): Promise<string[]> {
  const out = await git(repo, ["rev-list", "--max-parents=0", "HEAD"], { read: true }).catch(() => "");
  return out.split("\n").filter(Boolean).slice(0, 10);
}

export async function originOf(repo: string): Promise<string | null> {
  return (await git(repo, ["config", "--get", "remote.origin.url"], { okExitCodes: [0, 1], read: true }).catch(() => "")).trim() || null;
}

/** Whether only part of a repository's history is here: a bundle of it would be missing its past. */
export async function isShallow(repo: string): Promise<boolean> {
  return (await git(repo, ["rev-parse", "--is-shallow-repository"], { read: true }).catch(() => "")).trim() === "true";
}

/** A file of this server's that is written piece by piece, and goes on where it stopped. */
export class Upload {
  constructor(private readonly file: string) {}

  /** How much of `sha256` is here; a different one starts afresh. */
  async at(sha256: string): Promise<number> {
    const [mark, info] = await Promise.all([local.readFile(`${this.file}.sha`, "utf8").catch(() => ""), local.stat(this.file).catch(() => null)]);
    return mark === sha256 && info ? info.size : 0;
  }

  async write(input: { offset: number; total: number; sha256: string; data: Buffer }): Promise<number> {
    await local.mkdir(dirname(this.file), { recursive: true });
    const at = await this.at(input.sha256);
    if (at === 0) {
      await local.writeFile(this.file, "");
      await local.writeFile(`${this.file}.sha`, input.sha256);
    }
    // A piece sent twice, or after a gap: say where to go on from.
    if (input.offset !== at || at + input.data.length > input.total) return at;
    await local.appendFile(this.file, input.data);
    return at + input.data.length;
  }

  /** Takes a finished file of this server's own as if it had been sent. */
  async adopt(from: string, sha256: string): Promise<void> {
    await local.mkdir(dirname(this.file), { recursive: true });
    await local.rename(from, this.file);
    await local.writeFile(`${this.file}.sha`, sha256);
  }

  /** The finished file, once all of it is here and is what was announced. */
  async done(total: number, sha256: string): Promise<string | null> {
    if ((await this.at(sha256)) !== total) return null;
    const made = await digestOf(this.file);
    if (made.sha256 === sha256) return this.file;
    await this.drop();
    return null;
  }

  async drop(): Promise<void> {
    await Promise.all([local.rm(this.file, { force: true }), local.rm(`${this.file}.sha`, { force: true })]);
  }
}

export async function pieceOf(file: string, offset: number, length: number): Promise<Buffer> {
  const handle = await local.open(file);
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

