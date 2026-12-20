import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { and, eq } from "drizzle-orm";
import { credentialSync, nodeCredentialCache, type Database } from "@ucch/db";
import { NodeCallError, credentialAad, newBoxKeyPair, open, seal, type BoxKeyPair, type LinkChannel } from "@ucch/node-link";
import type { CredentialFile, CredentialRef } from "@ucch/protocol";

/**
 * One login, every server (plan10 E1–E4).
 *
 * Main's `CREDS_ROOT/<subject>/<dirName>` stays the only place anyone signs
 * in. Before a run on a node, `ensure` hashes the files the CLI needs from
 * that folder (a per-provider allowlist: tokens, settings, skills -- no
 * caches, logs or transcripts), bumps the version when they changed, and
 * pushes the bundle sealed for that node's box key if the node holds an
 * older one.
 *
 * A node sends back what changed during its runs (`writeback`). Main takes
 * it when nothing changed on main since the node's copy, or when the
 * incoming token expires later than the stored one, and only for the files
 * a CLI rotates (`WRITEBACK`).
 *
 * Refresh tokens rotate, so two servers refreshing one login at once can
 * lock each other out (E3). When the stored token expires within ten
 * minutes, the node that runs first holds the refresh lease; others wait up
 * to 30 s for its write-back (or the lease to end) and then get whatever
 * main holds.
 */

type Key = Pick<CredentialRef, "subject" | "provider" | "dirName">;

/** What a provider's CLI needs from its folder. A trailing `/` takes the folder. */
export const BUNDLE: Record<string, readonly string[]> = {
  claude: [".credentials.json", ".claude.json", "settings.json", "CLAUDE.md", "skills/", "agents/", "commands/", "output-styles/"],
  codex: ["auth.json", "config.toml", "AGENTS.md", "skills/", "prompts/"],
  omp: ["agent/config.yml", "agent/models.yml", "agent/agent.db", "agent/ucch-guard.ts", "agent/skills/", "agent/extensions/", "agent/prompts/"],
};

/** What a node may write back: the files a CLI changes when it refreshes a token or saves its state. */
export const WRITEBACK: Record<string, readonly string[]> = {
  claude: [".credentials.json", ".claude.json"],
  codex: ["auth.json"],
  omp: ["agent/agent.db"],
};

/**
 * Logins that never leave main (plan11): the Antigravity pilot's state
 * directory stays on the one node its executable is installed on, and is
 * never bundled, shipped or written back.
 */
export const NEVER_SYNCED: ReadonlySet<string> = new Set(["antigravity"]);

const BUNDLE_MAX = 32 * 1024 * 1024;
export const LEASE_WINDOW_MS = 10 * 60 * 1000;
export const LEASE_WAIT_MS = 30 * 1000;
const LEASE_FOR_MS = 5 * 60 * 1000;

export interface SyncRow {
  version: number;
  contentSha256: string;
  expiresAt: Date | null;
}

export interface VaultStore {
  getSync(key: Key): Promise<SyncRow | null>;
  putSync(key: Key, row: SyncRow): Promise<void>;
  cachedVersion(nodeId: string, key: Key): Promise<number | null>;
  setCached(nodeId: string, key: Key, version: number): Promise<void>;
}

export class DrizzleVaultStore implements VaultStore {
  constructor(private readonly db: Database) {}

  private whereSync(key: Key) {
    return and(eq(credentialSync.subject, key.subject), eq(credentialSync.provider, key.provider), eq(credentialSync.dirName, key.dirName));
  }

  async getSync(key: Key): Promise<SyncRow | null> {
    const [row] = await this.db.select().from(credentialSync).where(this.whereSync(key));
    return row ? { version: row.version, contentSha256: row.contentSha256, expiresAt: row.expiresAt } : null;
  }

  async putSync(key: Key, row: SyncRow): Promise<void> {
    await this.db
      .insert(credentialSync)
      .values({ ...key, ...row, updatedAt: new Date() })
      .onConflictDoUpdate({ target: [credentialSync.subject, credentialSync.provider, credentialSync.dirName], set: { ...row, updatedAt: new Date() } });
  }

  async cachedVersion(nodeId: string, key: Key): Promise<number | null> {
    const [row] = await this.db
      .select({ version: nodeCredentialCache.version })
      .from(nodeCredentialCache)
      .where(
        and(
          eq(nodeCredentialCache.nodeId, nodeId),
          eq(nodeCredentialCache.subject, key.subject),
          eq(nodeCredentialCache.provider, key.provider),
          eq(nodeCredentialCache.dirName, key.dirName),
        ),
      );
    return row?.version ?? null;
  }

  async setCached(nodeId: string, key: Key, version: number): Promise<void> {
    await this.db
      .insert(nodeCredentialCache)
      .values({ nodeId, ...key, version })
      .onConflictDoUpdate({
        target: [nodeCredentialCache.nodeId, nodeCredentialCache.subject, nodeCredentialCache.provider, nodeCredentialCache.dirName],
        set: { version, syncedAt: new Date() },
      });
  }
}

export class MemoryVaultStore implements VaultStore {
  readonly sync = new Map<string, SyncRow>();
  readonly cache = new Map<string, number>();
  private k(key: Key) {
    return `${key.subject}\0${key.provider}\0${key.dirName}`;
  }
  async getSync(key: Key) {
    return this.sync.get(this.k(key)) ?? null;
  }
  async putSync(key: Key, row: SyncRow) {
    this.sync.set(this.k(key), { ...row });
  }
  async cachedVersion(nodeId: string, key: Key) {
    return this.cache.get(`${nodeId}\0${this.k(key)}`) ?? null;
  }
  async setCached(nodeId: string, key: Key, version: number) {
    this.cache.set(`${nodeId}\0${this.k(key)}`, version);
  }
}

function decodeJwtExp(token: unknown): number | null {
  if (typeof token !== "string") return null;
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const exp = (JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as { exp?: unknown }).exp;
    return typeof exp === "number" ? exp * 1000 : null;
  } catch {
    return null;
  }
}

/** When the access token in a bundle expires, per provider; null when it cannot tell. */
export function expiresAtOf(provider: string, files: readonly CredentialFile[]): Date | null {
  const json = (path: string): Record<string, unknown> | null => {
    const f = files.find((x) => x.path === path);
    if (!f) return null;
    try {
      return JSON.parse(Buffer.from(f.data, "base64").toString("utf8")) as Record<string, unknown>;
    } catch {
      return null;
    }
  };
  if (provider === "claude") {
    const oauth = json(".credentials.json")?.claudeAiOauth as { expiresAt?: unknown } | undefined;
    return typeof oauth?.expiresAt === "number" ? new Date(oauth.expiresAt) : null;
  }
  if (provider === "codex") {
    const auth = json("auth.json");
    const tokens = auth?.tokens as { access_token?: unknown } | undefined;
    const exp = decodeJwtExp(tokens?.access_token);
    if (exp) return new Date(exp);
    return null;
  }
  return null;
}

function allowed(list: readonly string[], rel: string): boolean {
  return list.some((entry) => (entry.endsWith("/") ? rel.startsWith(entry) : rel === entry));
}

/** The login folder's allowlisted files, sorted by path. */
export async function readBundle(dir: string, provider: string): Promise<CredentialFile[]> {
  if (NEVER_SYNCED.has(provider)) return [];
  const list = BUNDLE[provider] ?? [];
  const out: CredentialFile[] = [];
  let total = 0;
  const walk = async (rel: string): Promise<void> => {
    const path = rel ? join(dir, rel) : dir;
    const info = await lstat(path).catch(() => null);
    if (!info) return;
    if (info.isDirectory()) {
      for (const name of (await readdir(path)).sort()) await walk(rel ? `${rel}/${name}` : name);
      return;
    }
    if (!info.isFile() || !allowed(list, rel)) return;
    total += info.size;
    if (total > BUNDLE_MAX) throw new NodeCallError("EFULL", `the ${provider} login folder is over ${BUNDLE_MAX / 1024 / 1024} MB`);
    out.push({ path: rel, data: (await readFile(path)).toString("base64"), mode: info.mode & 0o777 });
  };
  for (const entry of list) {
    const top = entry.replace(/\/$/, "");
    await walk(top);
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

export function bundleHash(files: readonly CredentialFile[]): string {
  const h = createHash("sha256");
  for (const f of files) h.update(f.path).update("\0").update(f.data).update("\0");
  return h.digest("hex");
}

interface Lease {
  nodeId: string;
  until: number;
}

export interface VaultOptions {
  credsRoot: string;
  store: VaultStore;
  /** A node's verified box key, from the registry. */
  boxKeyOf: (nodeId: string) => string | null;
  box?: BoxKeyPair;
  now?: () => number;
  log?: (message: string) => void;
}

export class CredentialVault {
  /** Main's key for this process: nodes seal write-backs for it. */
  readonly box: BoxKeyPair;
  private readonly leases = new Map<string, Lease>();
  /** Runs under way per node and login: a node writes back only when its last one ends. */
  private readonly active = new Map<string, number>();
  private readonly locks = new Map<string, Promise<unknown>>();
  /** Woken when a login's version or lease changes. */
  private readonly waiters = new Map<string, Set<() => void>>();
  private readonly now: () => number;

  constructor(private readonly options: VaultOptions) {
    this.box = options.box ?? newBoxKeyPair();
    this.now = options.now ?? Date.now;
  }

  private id(key: Key): string {
    return `${key.subject}\0${key.provider}\0${key.dirName}`;
  }

  dirOf(key: Key): string {
    const dir = resolve(this.options.credsRoot, key.subject, key.dirName);
    if (!dir.startsWith(resolve(this.options.credsRoot) + sep)) throw new NodeCallError("EJAIL", "login folder outside CREDS_ROOT");
    return dir;
  }

  private async locked<T>(key: Key, fn: () => Promise<T>): Promise<T> {
    const id = this.id(key);
    const prev = this.locks.get(id) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.locks.set(
      id,
      next.catch(() => {}),
    );
    return next;
  }

  private wake(key: Key): void {
    const set = this.waiters.get(this.id(key));
    if (!set) return;
    this.waiters.delete(this.id(key));
    for (const fn of set) fn();
  }

  private waitForChange(key: Key, ms: number): Promise<void> {
    return new Promise((done) => {
      const id = this.id(key);
      const set = this.waiters.get(id) ?? new Set();
      this.waiters.set(id, set);
      const fn = () => {
        clearTimeout(timer);
        done();
      };
      const timer = setTimeout(() => {
        set.delete(fn);
        done();
      }, ms);
      timer.unref?.();
      set.add(fn);
    });
  }

  /** The folder's current bundle and version: bumped when its content changed since last seen. */
  async current(key: Key): Promise<{ files: CredentialFile[]; row: SyncRow }> {
    return this.locked(key, () => this.refresh(key));
  }

  private async refresh(key: Key): Promise<{ files: CredentialFile[]; row: SyncRow }> {
    const files = await readBundle(this.dirOf(key), key.provider);
    const hash = bundleHash(files);
    const stored = await this.options.store.getSync(key);
    if (stored && stored.contentSha256 === hash) return { files, row: stored };
    const row: SyncRow = { version: (stored?.version ?? 0) + 1, contentSha256: hash, expiresAt: expiresAtOf(key.provider, files) };
    await this.options.store.putSync(key, row);
    this.wake(key);
    return { files, row };
  }

  requireLease(nodeId: string, key: Key): void {
    const held = this.leases.get(this.id(key));
    if (!held || held.nodeId !== nodeId || held.until <= this.now()) throw new NodeCallError("EUNSUPPORTED", "refresh lease required");
  }

  /** Takes the refresh lease for `nodeId`, if free. */
  lease(nodeId: string, key: Key): { granted: boolean; until: number } {
    const now = this.now();
    const held = this.leases.get(this.id(key));
    if (held && held.nodeId !== nodeId && held.until > now) return { granted: false, until: held.until };
    const until = now + LEASE_FOR_MS;
    this.leases.set(this.id(key), { nodeId, until });
    return { granted: true, until };
  }

  /** A run that `ensure` prepared ended on its node. The lease goes with the node's last run. */
  runEnded(nodeId: string, key: Key): void {
    const id = `${nodeId}\0${this.id(key)}`;
    const left = (this.active.get(id) ?? 1) - 1;
    if (left > 0) {
      this.active.set(id, left);
      return;
    }
    this.active.delete(id);
    this.releaseLease(nodeId, key);
  }

  /** The node holding the lease has nothing left to write back: others need not wait for it any more. */
  releaseLease(nodeId: string, key: Key): void {
    const held = this.leases.get(this.id(key));
    if (held?.nodeId !== nodeId) return;
    this.leases.delete(this.id(key));
    this.wake(key);
  }

  /** Whether `nodeId` may start a run with this login now, waiting for another node's refresh when one is under way. */
  private async waitForLease(nodeId: string, key: Key): Promise<void> {
    const deadline = this.now() + LEASE_WAIT_MS;
    for (;;) {
      const { row } = await this.current(key);
      const nearExpiry = row.expiresAt !== null && row.expiresAt.getTime() - this.now() < LEASE_WINDOW_MS;
      if (!nearExpiry) return;
      if (this.lease(nodeId, key).granted) return;
      const left = deadline - this.now();
      if (left <= 0) return;
      await this.waitForChange(key, left);
    }
  }

  /**
   * Makes sure `nodeId` holds the login at main's current version, and
   * returns the reference with that version: the `credentials` hook of
   * `RoutedProcessHost`.
   */
  async ensure(nodeId: string, ref: Omit<CredentialRef, "version">, channel: LinkChannel): Promise<CredentialRef> {
    if (NEVER_SYNCED.has(ref.provider)) throw new NodeCallError("EUNSUPPORTED", `the ${ref.provider} login is never synchronised to another node`);
    const key: Key = { subject: ref.subject, provider: ref.provider, dirName: ref.dirName };
    await this.waitForLease(nodeId, key);
    const full = await this.locked(key, async () => {
      const { files, row } = await this.refresh(key);
      const full: CredentialRef = { ...ref, version: row.version };
      if ((await this.options.store.cachedVersion(nodeId, key)) === row.version) return full;
      const boxKey = this.options.boxKeyOf(nodeId);
      if (!boxKey) throw new NodeCallError("EUNSUPPORTED", "this server cannot receive logins: update it");
      const sealed = seal(Buffer.from(JSON.stringify(files)), boxKey, credentialAad(full));
      await channel.call("creds.put", { ...full, sealed }, { deadlineMs: 60_000 });
      await this.options.store.setCached(nodeId, key, row.version);
      return full;
    });
    const id = `${nodeId}\0${this.id(key)}`;
    this.active.set(id, (this.active.get(id) ?? 0) + 1);
    return full;
  }

  /** `creds.writeback` from a node: the files its runs changed, sealed for main. */
  async writeback(nodeId: string, p: CredentialRef & { sealed: string }, personal = false): Promise<{ accepted: boolean; version: number }> {
    if (NEVER_SYNCED.has(p.provider)) return { accepted: false, version: 0 };
    const key: Key = { subject: p.subject, provider: p.provider, dirName: p.dirName };
    const incoming = (JSON.parse(open(p.sealed, this.box, credentialAad(p)).toString("utf8")) as CredentialFile[]).filter((f) => allowed(WRITEBACK[p.provider] ?? [], f.path));
    const result = await this.locked(key, async () => {
      const { files, row } = await this.refresh(key);
      if (personal) {
        this.requireLease(nodeId, key);
        const path = p.provider === "claude" ? ".credentials.json" : "auth.json";
        if (!files.some(f => f.path === path) || incoming.some(f => f.path !== path)) return { accepted: false, version: row.version };
      }
      if (incoming.length === 0) return { accepted: false, version: row.version };
      const merged = new Map(files.map((f) => [f.path, f]));
      for (const f of incoming) merged.set(f.path, f);
      const theirs = expiresAtOf(p.provider, [...merged.values()]);
      const unchangedSince = p.version === row.version;
      const newer = theirs !== null && (row.expiresAt === null || theirs.getTime() > row.expiresAt.getTime());
      if (!unchangedSince && !newer) return { accepted: false, version: row.version };
      const dir = this.dirOf(key);
      for (const f of incoming) {
        const path = resolve(dir, f.path);
        if (!path.startsWith(dir + sep)) continue;
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        const tmp = `${path}.ucch-${process.pid}.tmp`;
        await writeFile(tmp, Buffer.from(f.data, "base64"), { mode: 0o600 });
        await rename(tmp, path);
      }
      const after = await this.refresh(key);
      // The node already holds what it sent: it is current.
      await this.options.store.setCached(nodeId, key, after.row.version).catch(() => {});
      return { accepted: true, version: after.row.version };
    });
    this.options.log?.(`login ${p.provider} write-back from ${nodeId}: ${result.accepted ? `accepted, v${result.version}` : "refused"}`);
    this.releaseLease(nodeId, key);
    this.wake(key);
    return result;
  }

  /** What a node may call on main for logins. */
  handlers(nodeId: string) {
    return {
      "creds.writeback": (p: CredentialRef & { sealed: string }) => this.writeback(nodeId, p),
      "creds.lease": async (p: Key) => {
        const lease = this.lease(nodeId, p);
        const { row } = await this.current(p);
        return { ...lease, version: row.version };
      },
    };
  }
}
