import { createReadStream } from "node:fs";
import { access, mkdir, mkdtemp, open, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";

/**
 * Whether a CLI can still resume a session from its folder (plan2 §3.6),
 * shared by main and the headless node: a node keeps the transcripts of the
 * runs it made (plan10 C6.10), so it answers for them.
 */

/** Longer than this, Claude Code cuts the folder name and adds a hash. */
const CLAUDE_PROJECT_FOLDER_MAX = 200;

/**
 * The folder under `projects/` where Claude Code keeps a session started in
 * `cwd`: the path with every character but a letter or digit turned into
 * `-` (2.1.330: `/srv/http/app` is `-srv-http-app`). Null for a path so long
 * the CLI shortens it with a hash of its own, which this does not
 * reproduce.
 */
export function claudeProjectFolder(cwd: string): string | null {
  const folder = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  return folder.length <= CLAUDE_PROJECT_FOLDER_MAX ? folder : null;
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

async function dirs(path: string): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isDirectory()).map((e) => e.name);
}

/** Codex's `sessions/YYYY/MM/DD/rollout-*.jsonl`. */
export async function codexRollouts(sessions: string): Promise<string[]> {
  const found: string[] = [];
  for (const year of await dirs(sessions)) {
    if (!/^\d{4}$/.test(year)) continue;
    for (const month of await dirs(join(sessions, year))) {
      for (const day of await dirs(join(sessions, year, month))) {
        const entries = await readdir(join(sessions, year, month, day)).catch(() => []);
        for (const name of entries) if (name.startsWith("rollout-")) found.push(join(sessions, year, month, day, name));
      }
    }
  }
  return found;
}

/**
 * Whether a CLI can still resume `sessionId` from its folder `home`: Claude
 * Code's `projects/<cwd>/<id>.jsonl`, Codex's `sessions/…/rollout-…-<id>.jsonl`.
 * Each CLI deletes old transcripts itself (Claude Code after 30 days by
 * default), and `--resume` of one that is gone fails the turn outright.
 * True for any other CLI, or a folder with no transcripts at all, which this cannot judge.
 *
 * With `cwd`, Claude Code's is looked for only where `claude --resume` run
 * there looks: a transcript under another project's folder is one the CLI
 * would not find, and resuming it fails the turn.
 */
export async function cliTranscriptExists(home: string, cli: string, sessionId: string, cwd?: string): Promise<boolean> {
  // No transcript folder at all is a CLI that keeps them elsewhere: nothing to judge by.
  if (cli === "claude") {
    if (!(await exists(join(home, "projects")))) return true;
    const folder = cwd ? claudeProjectFolder(cwd) : null;
    if (folder) return exists(join(home, "projects", folder, `${sessionId}.jsonl`));
    for (const project of await dirs(join(home, "projects"))) {
      if (await exists(join(home, "projects", project, `${sessionId}.jsonl`))) return true;
    }
    return false;
  }
  if (cli === "codex") {
    if (!(await exists(join(home, "sessions")))) return true;
    return (await codexRollouts(join(home, "sessions"))).some((file) => file.endsWith(`-${sessionId}.jsonl`));
  }
  return true;
}

// -- Moving a session (plan17 Phase 7) ----------------------------------------

/** A transcript over this is not copied: the session goes on from a recap instead. */
export const TRANSCRIPT_MAX = 512 * 1024 * 1024;
const TRANSCRIPT_FILES_MAX = 20_000;
const HEADER_MAX = 8 * 1024 * 1024;
/** Shorter could name a file it does not mean. */
const ID = /^[A-Za-z0-9_-]{16,128}$/;
const SEGMENT = /^[A-Za-z0-9._@ +=-]+$/;

interface TranscriptFile {
  /** Without what differs between servers: Claude Code's folder for the session's path. */
  path: string;
  size: number;
}

/** The CLIs whose transcripts are files that can be handed to the same CLI elsewhere. */
export function movableTranscript(cli: string): boolean {
  return cli === "claude" || cli === "codex" || cli === "omp";
}

async function filesUnder(dir: string, rel: string): Promise<TranscriptFile[]> {
  const found: TranscriptFile[] = [];
  for (const entry of await readdir(join(dir, rel), { withFileTypes: true }).catch(() => [])) {
    const path = `${rel}/${entry.name}`;
    if (entry.isDirectory()) found.push(...(await filesUnder(dir, path)));
    else if (entry.isFile()) found.push({ path, size: (await stat(join(dir, path))).size });
  }
  return found;
}

/** The folder of `home` the paths of a session's files are under, for a CLI run in `cwd`. */
function transcriptRoot(home: string, cli: string, cwd: string): string | null {
  if (cli !== "claude") return join(home, "sessions");
  const folder = claudeProjectFolder(cwd);
  return folder && join(home, "projects", folder);
}

/** Whether `path` can only be a file of this session: what a server sends is not trusted to name one. */
function namesSession(cli: string, sessionId: string, path: string): boolean {
  const parts = path.split("/");
  if (parts.some((p) => !SEGMENT.test(p) || p === "." || p === "..")) return false;
  if (cli === "claude") return path === `${sessionId}.jsonl` || (parts.length > 1 && parts[0] === sessionId);
  if (cli === "codex") return /^\d{4}\/\d{2}\/\d{2}\/rollout-[^/]*\.jsonl$/.test(path) && path.endsWith(`-${sessionId}.jsonl`);
  // One folder per project, then a file or folder named by the session.
  return parts.length > 1 && parts[1]!.includes(sessionId);
}

async function transcriptFiles(root: string, cli: string, sessionId: string): Promise<TranscriptFile[]> {
  const found: TranscriptFile[] = [];
  const add = async (path: string) => {
    const info = await stat(join(root, path)).catch(() => null);
    if (info?.isFile()) found.push({ path, size: info.size });
    else if (info?.isDirectory()) found.push(...(await filesUnder(root, path)));
  };
  if (cli === "claude") {
    await add(`${sessionId}.jsonl`);
    // Without the transcript itself, its subagents' are nothing to resume.
    if (found.length) await add(sessionId);
  } else if (cli === "codex") {
    for (const file of await codexRollouts(root)) if (file.endsWith(`-${sessionId}.jsonl`)) await add(relative(root, file).split(sep).join("/"));
  } else {
    for (const project of await dirs(root)) {
      for (const name of await readdir(join(root, project)).catch(() => [])) if (name.includes(sessionId)) await add(`${project}/${name}`);
    }
  }
  return found.filter((f) => namesSession(cli, sessionId, f.path));
}

/**
 * The transcript a CLI keeps of `sessionId`, as one stream: a line of JSON
 * naming the files and their sizes, then their bytes one after another. Null
 * when there is none, or one too large to be worth sending. Its content is
 * not changed: a signed thinking block that was edited is refused.
 */
export async function packTranscript(home: string, cli: string, sessionId: string, cwd: string): Promise<{ files: number; bytes: number; stream: AsyncIterable<Buffer> } | null> {
  if (!movableTranscript(cli) || !ID.test(sessionId)) return null;
  const root = transcriptRoot(home, cli, cwd);
  if (!root) return null;
  const files = await transcriptFiles(root, cli, sessionId);
  const bytes = files.reduce((n, f) => n + f.size, 0);
  if (!files.length || files.length > TRANSCRIPT_FILES_MAX || bytes > TRANSCRIPT_MAX) return null;
  async function* stream(): AsyncIterable<Buffer> {
    yield Buffer.from(`${JSON.stringify(files)}\n`);
    for (const file of files) {
      if (!file.size) continue;
      let sent = 0;
      for await (const chunk of createReadStream(join(root!, file.path), { end: file.size - 1 })) {
        sent += (chunk as Buffer).length;
        yield chunk as Buffer;
      }
      if (sent !== file.size) throw new Error("the transcript changed while it was read");
    }
  }
  return { files: files.length, bytes, stream: stream() };
}

/**
 * Puts a packed transcript where the CLI, run in `cwd` on this machine,
 * looks for it. Every file is whole before any is in place. Returns how many
 * files it was; 0 when this machine has nowhere to put them.
 */
export async function unpackTranscript(home: string, cli: string, sessionId: string, cwd: string, stream: AsyncIterable<Buffer>): Promise<{ files: number; bytes: number }> {
  const root = movableTranscript(cli) && ID.test(sessionId) ? transcriptRoot(home, cli, cwd) : null;
  if (!root) {
    for await (const _ of stream);
    return { files: 0, bytes: 0 };
  }
  const chunks = stream[Symbol.asyncIterator]();
  let rest: Buffer = Buffer.alloc(0);
  const more = async () => {
    const next = await chunks.next();
    if (next.done) return false;
    rest = rest.length ? Buffer.concat([rest, next.value]) : next.value;
    return true;
  };
  let end: number;
  while ((end = rest.indexOf(10)) < 0) if (rest.length > HEADER_MAX || !(await more())) throw new Error("not a transcript");
  const files = JSON.parse(rest.subarray(0, end).toString("utf8")) as TranscriptFile[];
  rest = rest.subarray(end + 1);
  if (!Array.isArray(files) || !files.length || files.length > TRANSCRIPT_FILES_MAX) throw new Error("not a transcript");
  let bytes = 0;
  for (const f of files) {
    if (typeof f?.path !== "string" || !namesSession(cli, sessionId, f.path)) throw new Error("the transcript names a file that is not its own");
    if (!Number.isSafeInteger(f.size) || f.size < 0 || (bytes += f.size) > TRANSCRIPT_MAX) throw new Error("the transcript is too large");
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  // Beside where they go, so putting them in place is a rename.
  const staging = await mkdtemp(join(root, ".ucch-move-"));
  try {
    for (const f of files) {
      const path = join(staging, f.path);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const out = await open(path, "wx", 0o600);
      try {
        for (let left = f.size; left > 0; ) {
          if (!rest.length && !(await more())) throw new Error("the transcript ended early");
          const part = rest.subarray(0, left);
          await out.writeFile(part);
          rest = rest.subarray(part.length);
          left -= part.length;
        }
      } finally {
        await out.close();
      }
    }
    for (const f of files) {
      const path = join(root, f.path);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await rename(join(staging, f.path), path);
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return { files: files.length, bytes };
}
