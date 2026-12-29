import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { NodeCallError, credentialAad, open, seal, type BoxKeyPair, type Handlers, type LinkChannel } from "@ucch/node-link";
import { NODE_METHODS, NODE_PATH_TOKENS, type CredentialFile, type CredentialRef } from "@ucch/protocol";
import { cliTranscriptExists, packTranscript, unpackTranscript } from "@ucch/providers/cli-transcripts";
import type { CredentialMaterialiser } from "./proc.js";

/**
 * Logins on a node (plan10 E1, E2).
 *
 * - `creds.put` stores the bundle main sealed for this node's box key, as
 *   it came: `creds-cache/` holds ciphertext only. One version per login.
 * - A run that references the login gets it decrypted into a private folder
 *   under the run directory (tmpfs in the image). Runs of the same login on
 *   this node share the folder, so a token one refreshes is the token the
 *   others use.
 * - When the last of them ends, files that changed are sealed for main and
 *   sent back with `creds.writeback`, and the folder is wiped.
 *
 * CLI session transcripts are not part of a login: `projects/` and
 * `sessions/` in the folder point at a persistent per-login folder in the
 * node's state, so a resumed session finds its transcript (plan10 C6.10).
 */

/** Folders the CLIs keep their session transcripts in; never shipped, kept on the node. */
export const SESSION_DIRS = ["projects", "sessions"] as const;

/** The largest file a write-back sends; tokens and settings are small. */
const WRITEBACK_FILE_MAX = 4 * 1024 * 1024;

export interface CredsOptions {
  cacheDir: string;
  personal?: boolean;
  retryAccount?: (channel: LinkChannel) => void;
  /** Where logins are decrypted: tmpfs, 0700. */
  liveDir: string;
  /** Where CLI transcripts persist across runs. */
  sessionsDir: string;
  /** The workspace root: what `@@UCCH_ROOT@@` in a transcript's cwd stands for. */
  root: string;
  box: () => BoxKeyPair | null;
  mainBoxKey: () => string | null;
  channel: () => LinkChannel | null;
  log?: (message: string) => void;
}

type Key = Pick<CredentialRef, "subject" | "provider" | "dirName">;

function keyOf(ref: Key): string {
  return createHash("sha256").update(`${ref.subject}\0${ref.provider}\0${ref.dirName}`).digest("hex").slice(0, 32);
}

function sha(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function inside(dir: string, path: string): string {
  const full = resolve(dir, path);
  if (!full.startsWith(dir + sep)) throw new NodeCallError("EJAIL", `credential file outside its folder: ${path}`);
  return full;
}

interface Live {
  dir: string;
  ref: CredentialRef;
  /** Content hash of each file as it was materialised. */
  hashes: Map<string, string>;
  runs: Set<string>;
}

export class NodeCredentials implements CredentialMaterialiser {
  private readonly live = new Map<string, Live>();
  /** One acquire or release at a time per login. */
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(private readonly options: CredsOptions) {}

  private async locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.locks.set(
      key,
      next.catch(() => {}),
    );
    return next;
  }

  private cachePath(ref: Key): string {
    return join(this.options.cacheDir, keyOf(ref));
  }

  /** The cached version of a login, or null. */
  async cachedVersion(ref: Key): Promise<number | null> {
    const names = await readdir(this.cachePath(ref)).catch(() => [] as string[]);
    const versions = names.map((n) => /^(\d+)\.sealed$/.exec(n)?.[1]).filter(Boolean).map(Number);
    return versions.length ? Math.max(...versions) : null;
  }

  private async storeBundle(p: CredentialRef & { sealed: string }): Promise<void> {
    const box = this.options.box();
    if (!box) throw new NodeCallError("EUNSUPPORTED", "this node has no box key");
    // Refuse a bundle this node cannot open now rather than at the next run.
    open(p.sealed, box, credentialAad(p));
    const dir = this.cachePath(p);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, `.${p.version}.tmp`);
    await writeFile(tmp, p.sealed, { mode: 0o600 });
    await rename(tmp, join(dir, `${p.version}.sealed`));
    for (const name of await readdir(dir)) {
      if (name === "unsent.json" && ((await this.unsent(p))?.ref.version ?? -1) >= p.version) continue;
      if (name !== "pending.json" && name !== `${p.version}.sealed`) await rm(join(dir, name), { force: true });
    }
    await writeFile(join(dir, "ref.json"), JSON.stringify({ subject: p.subject, provider: p.provider, dirName: p.dirName }), { mode: 0o600 });
  }

  /** Native projects have their own CLI profiles, even when main still sends login bundles. */
  async accountDefaults(channel: LinkChannel) {
    const result = await channel.call("device.account", { defaultsOnly: true });
    return NODE_METHODS["device.account"].result.parse(result).defaults;
  }

  /** A reconnect must upload offline refreshes before replacing the cache. */
  async syncAccount(channel: LinkChannel) {
    const request = async () => NODE_METHODS["device.account"].result.parse(await channel.call("device.account", {}));
    let account = await request();
    let refreshed = false;
    for (const provider of ["claude", "codex"]) {
      const key = { subject: account.defaults.owner, provider, dirName: provider };
      if (!account.credentials.some(c => c.provider === provider)) {
        await this.locked(keyOf(key), () => rm(this.cachePath(key), { recursive: true, force: true }));
      } else if (await this.pending(key)) {
        if (!(await this.flushPending(key))) throw new Error("waiting for login refresh lease or current bundle");
        refreshed = true;
      }
    }
    if (refreshed) account = await request();
    for (const credential of account.credentials) {
      await this.locked(keyOf(credential), async () => {
        if (!(await this.pending(credential))) await this.storeBundle(credential);
      });
    }
    return account.defaults;
  }

  handlers(): Handlers {
    return {
      "creds.put": async (p: CredentialRef & { sealed: string }) => {
        await this.locked(keyOf(p), () => this.storeBundle(p));
        return {};
      },
      "creds.transcript": async (p: Key & { sessionId: string; cwd?: string }) => {
        const home = join(this.options.sessionsDir, keyOf(p));
        const cwd = p.cwd?.split(NODE_PATH_TOKENS.root).join(this.options.root);
        return { exists: await cliTranscriptExists(home, p.provider, p.sessionId, cwd) };
      },
      "transcript.get": async (p: Key & { sessionId: string; cwd: string }, ctx) => {
        const packed = await packTranscript(join(this.options.sessionsDir, keyOf(p)), p.provider, p.sessionId, p.cwd.split(NODE_PATH_TOKENS.root).join(this.options.root));
        if (!packed) return { files: 0, bytes: 0 };
        for await (const chunk of packed.stream) await ctx.out.write(chunk);
        return { files: packed.files, bytes: packed.bytes };
      },
      "transcript.put": async (p: Key & { sessionId: string; cwd: string }, ctx) =>
        unpackTranscript(join(this.options.sessionsDir, keyOf(p)), p.provider, p.sessionId, p.cwd.split(NODE_PATH_TOKENS.root).join(this.options.root), ctx.input),
      "creds.forget": async (p: { sessionIds: string[] }) => ({ removed: await this.forgetSessions(p.sessionIds) }),
      "creds.drop": async (p: { subject?: string }) => {
        let removed = 0;
        for (const name of await readdir(this.options.cacheDir).catch(() => [] as string[])) {
          const dir = join(this.options.cacheDir, name);
          if (p.subject) {
            const ref = await readFile(join(dir, "ref.json"), "utf8")
              .then((t) => JSON.parse(t) as Key)
              .catch(() => null);
            if (ref?.subject !== p.subject) continue;
          }
          await rm(dir, { recursive: true, force: true });
          removed++;
        }
        return { removed };
      },
    };
  }

  private async decrypt(ref: CredentialRef): Promise<CredentialFile[]> {
    const box = this.options.box();
    if (!box) throw new NodeCallError("EUNSUPPORTED", "this node has no box key");
    const pending = this.options.personal ? await this.pending(ref) : null;
    if (pending && pending.version === ref.version) return JSON.parse(open(pending.sealed, box, credentialAad(ref)).toString("utf8")) as CredentialFile[];
    const sealed = await readFile(join(this.cachePath(ref), `${ref.version}.sealed`), "utf8").catch(() => null);
    if (!sealed) throw new NodeCallError("ENOENT", `login ${ref.provider} v${ref.version} is not cached on this node`);
    const files = JSON.parse(open(sealed, box, credentialAad(ref)).toString("utf8")) as CredentialFile[];
    const kept = this.options.personal ? null : await this.unsent(ref);
    if (kept?.ref.version !== ref.version) return files;
    return [...files.filter((f) => !kept.files.some((k) => k.path === f.path)), ...kept.files];
  }

  async acquire(ref: CredentialRef, runId: string): Promise<string> {
    const key = keyOf(ref);
    return this.locked(key, async () => {
      const current = this.live.get(key);
      // Shared while in use: a newer version waits for the folder to empty,
      // since the folder may already hold a token newer than main's.
      if (current) {
        current.runs.add(runId);
        return current.dir;
      }
      const files = await this.decrypt(ref);
      const dir = join(this.options.liveDir, key);
      await rm(dir, { recursive: true, force: true });
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700).catch(() => {});
      const hashes = new Map<string, string>();
      for (const f of files) {
        const path = inside(dir, f.path);
        const data = Buffer.from(f.data, "base64");
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await writeFile(path, data, { mode: f.mode ?? 0o600 });
        hashes.set(f.path, sha(data));
      }
      const persistent = join(this.options.sessionsDir, key);
      for (const name of SESSION_DIRS) {
        await mkdir(join(persistent, name), { recursive: true, mode: 0o700 });
        await rm(join(dir, name), { recursive: true, force: true });
        await symlink(join(persistent, name), join(dir, name));
      }
      this.live.set(key, { dir, ref, hashes, runs: new Set([runId]) });
      return dir;
    });
  }

  async release(ref: CredentialRef, runId: string): Promise<void> {
    const key = keyOf(ref);
    await this.locked(key, async () => {
      const current = this.live.get(key);
      if (!current) return;
      current.runs.delete(runId);
      if (current.runs.size > 0) return;
      this.live.delete(key);
      try {
        await this.writeBack(current);
      } catch (error) {
        this.options.log?.(`could not write a refreshed ${current.ref.provider} login back: ${(error as Error).message}`);
      } finally {
        await rm(current.dir, { recursive: true, force: true });
      }
    });
  }

  /** Files that changed while the login was in use, or appeared at its top level. */
  private async changed(current: Live): Promise<CredentialFile[]> {
    const out: CredentialFile[] = [];
    const candidates = new Set(current.hashes.keys());
    for (const name of await readdir(current.dir).catch(() => [] as string[])) candidates.add(name);
    for (const rel of candidates) {
      if ((SESSION_DIRS as readonly string[]).includes(rel.split("/")[0]!)) continue;
      const path = join(current.dir, rel);
      const info = await lstat(path).catch(() => null);
      if (!info?.isFile() || info.size > WRITEBACK_FILE_MAX) continue;
      const data = await readFile(path);
      if (current.hashes.get(rel) === sha(data)) continue;
      out.push({ path: relative(current.dir, path), data: data.toString("base64"), mode: info.mode & 0o777 });
    }
    return out;
  }

  private async pending(key: Key): Promise<(CredentialRef & { sealed: string }) | null> {
    const data = await readFile(join(this.cachePath(key), "pending.json"), "utf8").catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
      return null;
    });
    return data ? JSON.parse(data) as CredentialRef & { sealed: string } : null;
  }

  async flushPending(key: Key): Promise<boolean> {
    return this.locked(keyOf(key), () => this.flush(key));
  }

  private async flush(key: Key): Promise<boolean> {
    const pending = await this.pending(key);
    if (!pending) return true;
    const channel = this.options.channel();
    const main = this.options.mainBoxKey();
    const box = this.options.box();
    if (!channel || !main || !box || this.live.has(keyOf(key))) return false;
    const { sealed, ...ref } = pending;
    const bytes = open(sealed, box, credentialAad(ref));
    const lease = await channel.call("creds.lease", { subject: ref.subject, provider: ref.provider, dirName: ref.dirName });
    if (!lease.granted) return false;
    const result = await channel.call("creds.writeback", { ...ref, sealed: seal(bytes, main, credentialAad(ref)) });
    const dir = this.cachePath(key);
    if (result.accepted) {
      const updated = { ...ref, version: result.version };
      await writeFile(join(dir, ".updated.tmp"), seal(bytes, box.publicKey, credentialAad(updated)), { mode: 0o600 });
      await rename(join(dir, ".updated.tmp"), join(dir, String(result.version) + ".sealed"));
    }
    if (!result.accepted || result.version !== ref.version) await rm(join(dir, String(ref.version) + ".sealed"), { force: true });
    await rm(join(dir, "pending.json"), { force: true });
    return result.accepted;
  }

  private async writeBack(current: Live): Promise<void> {
    const files = await this.changed(current);
    if (files.length === 0) return;
    if (this.options.personal) {
      const { ref } = current;
      const login = files.filter(f => f.path === (ref.provider === "claude" ? ".credentials.json" : "auth.json"));
      const box = this.options.box();
      if (!login.length || !box) return;
      const sealed = seal(Buffer.from(JSON.stringify(login)), box.publicKey, credentialAad(ref));
      const dir = this.cachePath(ref);
      await writeFile(join(dir, ".pending.tmp"), JSON.stringify({ ...ref, sealed }), { mode: 0o600 });
      await rename(join(dir, ".pending.tmp"), join(dir, "pending.json"));
      const channel = this.options.channel();
      if (channel) {
        let complete = false;
        try {
          complete = await this.flush(ref);
        } finally {
          if (!complete) this.options.retryAccount?.(channel);
        }
      }
      return;
    }
    const channel = this.options.channel();
    const mainKey = this.options.mainBoxKey();
    if (!channel || !mainKey) return this.keepUnsent(current.ref, files);
    const sealed = seal(Buffer.from(JSON.stringify(files)), mainKey, credentialAad(current.ref));
    let result: { accepted: boolean; version: number };
    try {
      result = await channel.call("creds.writeback", { ...current.ref, sealed });
    } catch (error) {
      // The link went as it was being sent. Main takes the same files twice without harm.
      if (error instanceof NodeCallError && error.code === "ENODE_DOWN") return this.keepUnsent(current.ref, files);
      throw error;
    }
    if (result.accepted) await this.cacheRefreshed(current.ref, result.version, files);
    this.options.log?.(`${current.ref.provider} login write-back ${result.accepted ? `accepted as v${result.version}` : "refused: main has a newer one"}`);
  }

  /**
   * Main took a refresh and counts this node as holding the new version: the
   * cache gets it, under the old version as well, which a run may have been
   * told just before.
   */
  private async cacheRefreshed(ref: CredentialRef, version: number, changed: CredentialFile[]): Promise<void> {
    const box = this.options.box();
    const dir = this.cachePath(ref);
    const sealed = await readFile(join(dir, `${ref.version}.sealed`), "utf8").catch(() => null);
    if (!box || !sealed) return;
    const base = JSON.parse(open(sealed, box, credentialAad(ref)).toString("utf8")) as CredentialFile[];
    const bytes = Buffer.from(JSON.stringify([...base.filter((f) => !changed.some((c) => c.path === f.path)), ...changed]));
    for (const v of new Set([ref.version, version])) {
      await writeFile(join(dir, ".refreshed.tmp"), seal(bytes, box.publicKey, credentialAad({ ...ref, version: v })), { mode: 0o600 });
      await rename(join(dir, ".refreshed.tmp"), join(dir, `${v}.sealed`));
    }
  }

  /**
   * A server's refreshed login that could not be sent (plan17 D3), sealed for
   * this node itself. The provider has already retired the token main holds:
   * dropping this would sign the account out.
   */
  private async keepUnsent(ref: CredentialRef, files: CredentialFile[]): Promise<void> {
    const box = this.options.box();
    if (!box) throw new Error("not connected to main");
    const dir = this.cachePath(ref);
    // Files an earlier run left unsent and this one did not change again.
    const before = (await this.unsent(ref))?.files.filter((f) => !files.some((g) => g.path === f.path)) ?? [];
    const sealed = seal(Buffer.from(JSON.stringify([...before, ...files])), box.publicKey, credentialAad(ref));
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(join(dir, ".unsent.tmp"), JSON.stringify({ ...ref, sealed }), { mode: 0o600 });
    await rename(join(dir, ".unsent.tmp"), join(dir, "unsent.json"));
    this.options.log?.(`kept a refreshed ${ref.provider} login to send when main is back`);
  }

  private async unsent(key: Key): Promise<{ ref: CredentialRef; files: CredentialFile[] } | null> {
    const box = this.options.box();
    const text = await readFile(join(this.cachePath(key), "unsent.json"), "utf8").catch(() => null);
    if (!box || !text) return null;
    try {
      const { sealed, ...ref } = JSON.parse(text) as CredentialRef & { sealed: string };
      return { ref, files: JSON.parse(open(sealed, box, credentialAad(ref)).toString("utf8")) as CredentialFile[] };
    } catch (error) {
      this.options.log?.(`an unsent login is unreadable: ${(error as Error).message}`);
      return null;
    }
  }

  /** Main is back: sends every login a run refreshed without it. */
  async flushUnsent(): Promise<void> {
    if (this.options.personal) return;
    for (const name of await readdir(this.options.cacheDir).catch(() => [] as string[])) {
      const file = join(this.options.cacheDir, name, "unsent.json");
      const key = await readFile(file, "utf8").then((t) => JSON.parse(t) as Key, () => null);
      if (!key) continue;
      await this.locked(keyOf(key), async () => {
        const kept = await this.unsent(key);
        const channel = this.options.channel();
        const main = this.options.mainBoxKey();
        if (!kept || !channel || !main) return;
        const { ref } = kept;
        const result = await channel.call("creds.writeback", { ...ref, sealed: seal(Buffer.from(JSON.stringify(kept.files)), main, credentialAad(ref)) });
        this.options.log?.(`${ref.provider} login kept while main was away: ${result.accepted ? `accepted as v${result.version}` : "refused: main has a newer one"}`);
        if (result.accepted) await this.cacheRefreshed(ref, result.version, kept.files);
        await rm(file, { force: true });
      }).catch((error: unknown) => this.options.log?.(`could not send a kept login: ${(error as Error).message}`));
    }
  }

  /** Every transcript (file or folder) named by one of `ids`, in every login's session folders. */
  private async forgetSessions(ids: readonly string[]): Promise<number> {
    if (ids.length === 0) return 0;
    let removed = 0;
    const sweep = async (dir: string, depth: number): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        const path = join(dir, entry.name);
        if (ids.some((id) => entry.name.includes(id))) {
          await rm(path, { recursive: true, force: true });
          removed++;
        } else if (entry.isDirectory() && depth < 5) await sweep(path, depth + 1);
      }
    };
    await sweep(this.options.sessionsDir, 0);
    return removed;
  }

  /** In use right now, for tests. */
  liveCount(): number {
    return this.live.size;
  }
}
