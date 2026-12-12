import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream, existsSync, realpathSync, statSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, readlink, rename, rm, symlink } from "node:fs/promises";
import { delimiter, dirname, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";

/**
 * Settings -> AI providers -> Update harnesses: the vendor CLIs brought up to
 * their latest release without rebuilding the image.
 *
 * The image installs Claude Code and Codex under /usr/local and Antigravity's
 * `agy` under /opt/antigravity, as root, and the server runs as `node`, which
 * cannot write there. So an update lands in `HARNESS_ROOT` instead -- on the
 * /data volume, so it outlives a restart -- and `HARNESS_ROOT/bin` holds one
 * symlink per CLI, first on the server's PATH:
 *
 *   bin/claude -> npm/bin/claude      npm install -g --prefix npm
 *   bin/codex  -> npm/bin/codex
 *   bin/agy    -> antigravity/agy-1.5.29, or the image's /opt/antigravity/bin/agy
 *
 * A link is swapped with a rename, so a turn already running keeps the binary
 * it started with and the next one gets the new one. At boot `reconcile`
 * drops any update the image has since caught up with: a rebuild with newer
 * pins wins over an older copy left on the volume.
 */

export type HarnessId = "claude" | "codex" | "antigravity";

export const HARNESS_IDS: readonly HarnessId[] = ["claude", "codex", "antigravity"];

interface HarnessSpec {
  label: string;
  /** The command on PATH, and the name of its link in `bin/`. */
  command: string;
  /** Claude Code and Codex come from npm; Antigravity from Google's manifest. */
  npm?: string;
}

const SPECS: Record<HarnessId, HarnessSpec> = {
  claude: { label: "Claude Code", command: "claude", npm: "@anthropic-ai/claude-code" },
  codex: { label: "Codex", command: "codex", npm: "@openai/codex" },
  antigravity: { label: "Antigravity", command: "agy" },
};

/** What Google's own installer (antigravity.google/cli/install.sh) reads for linux x86_64. */
export const AGY_MANIFEST_URL =
  "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json";

/** Where the Dockerfile puts `agy`. */
export const IMAGE_AGY = "/opt/antigravity/bin/agy";

export interface HarnessStatus {
  id: HarnessId;
  label: string;
  /** The version that runs now, or null when the CLI is not found. */
  installed: string | null;
  /** The newest release, or null when it could not be looked up. */
  latest: string | null;
  updateAvailable: boolean;
  /** Whether what runs now is an update in HARNESS_ROOT rather than the image's copy. */
  managed: boolean;
  /** Why the latest version or the installed one could not be told. */
  error?: string;
}

export interface HarnessUpdateResult extends HarnessStatus {
  outcome: "updated" | "current" | "skipped" | "failed";
  /** The version before an update. */
  previous?: string | null;
  message?: string;
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface HarnessUpdaterOptions {
  root: string;
  /** ANTIGRAVITY_BIN as the operator set it, if they did. */
  antigravityBin?: string;
  /** Where the image's `agy` is. */
  imageAgy?: string;
  /** Replaced in tests. */
  run?: (argv: string[], options?: { env?: NodeJS.ProcessEnv; timeoutMs?: number }) => Promise<RunResult>;
  fetch?: typeof fetch;
  /** The PATH to look in; `process.env.PATH` when absent. */
  path?: () => string;
}

const VERSION_TIMEOUT_MS = 15_000;
const NPM_TIMEOUT_MS = 10 * 60_000;
const FETCH_TIMEOUT_MS = 20_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

/** `1.2.3` from the first version-looking run of text: `2.1.318 (Claude Code)`, `codex-cli 0.166.0`. */
export function parseVersion(text: string): string | null {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return match ? `${match[1]}.${match[2]}.${match[3]}` : null;
}

/** Negative, zero or positive as `a` is older than, the same as or newer than `b`. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** An executable file named `name` on `path`, or null. */
export function findOnPath(name: string, path: string): string | null {
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      const info = statSync(candidate);
      if (info.isFile() && (info.mode & 0o111) !== 0) return candidate;
    } catch {
      /* not here */
    }
  }
  return null;
}

/** `entry` first on `path`, once. */
export function prependPath(entry: string, path: string | undefined): string {
  return [entry, ...(path ?? "").split(delimiter).filter((p) => p && p !== entry)].join(delimiter);
}

export function defaultRun(argv: string[], options: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): Promise<RunResult> {
  const [file, ...args] = argv;
  return new Promise((done) => {
    execFile(
      file!,
      args,
      { env: options.env ?? process.env, timeout: options.timeoutMs ?? VERSION_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const code = error ? (typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : null) : 0;
        done({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") || (error && code === null ? error.message : "") });
      },
    );
  });
}

/** The real path, or the path itself when it does not exist (yet). */
function realOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function tail(text: string, max = 400): string {
  const t = text.trim();
  return t.length > max ? `…${t.slice(-max)}` : t;
}

export class HarnessUpdater {
  readonly root: string;
  readonly binDir: string;
  readonly #antigravityBin: string | undefined;
  readonly #imageAgy: string;
  readonly #run: NonNullable<HarnessUpdaterOptions["run"]>;
  readonly #fetch: typeof fetch;
  readonly #path: () => string;
  #running: Promise<HarnessUpdateResult[]> | null = null;

  constructor(options: HarnessUpdaterOptions) {
    this.root = resolve(options.root);
    this.binDir = join(this.root, "bin");
    this.#antigravityBin = options.antigravityBin?.trim() || undefined;
    this.#imageAgy = options.imageAgy ?? IMAGE_AGY;
    this.#run = options.run ?? defaultRun;
    this.#fetch = options.fetch ?? fetch;
    this.#path = options.path ?? (() => process.env.PATH ?? "");
  }

  /** The link the server runs `agy` through when ANTIGRAVITY_BIN is not set. */
  get managedAgy(): string {
    return join(this.binDir, "agy");
  }

  /** Whether an update is in progress. */
  get busy(): boolean {
    return this.#running !== null;
  }

  /** PATH without `bin/`: where the image's copies are found. */
  #imagePath(): string {
    return this.#path()
      .split(delimiter)
      .filter((p) => p && resolve(p) !== this.binDir)
      .join(delimiter);
  }

  async #version(bin: string): Promise<string | null> {
    const result = await this.#run([bin, "--version"], { timeoutMs: VERSION_TIMEOUT_MS }).catch(() => null);
    if (!result || result.code !== 0) return null;
    return parseVersion(result.stdout) ?? parseVersion(result.stderr);
  }

  async #isLink(path: string): Promise<boolean> {
    return lstat(path).then((s) => s.isSymbolicLink(), () => false);
  }

  /** Points `link` at `target` in one rename, so nothing ever sees it missing. */
  async #relink(link: string, target: string): Promise<void> {
    await mkdir(dirname(link), { recursive: true });
    const tmp = `${link}.tmp-${randomBytes(4).toString("hex")}`;
    await symlink(target, tmp);
    await rename(tmp, link);
  }

  /** The image's copy of a CLI, ignoring `bin/`. */
  #imageBin(id: HarnessId): string | null {
    if (id === "antigravity") {
      if (existsSync(this.#imageAgy)) return this.#imageAgy;
      return findOnPath("agy", this.#imagePath());
    }
    return findOnPath(SPECS[id].command, this.#imagePath());
  }

  /** The binary that runs for `id` now. */
  #currentBin(id: HarnessId): string | null {
    if (id === "antigravity") {
      if (this.#antigravityBin) return existsSync(this.#antigravityBin) ? this.#antigravityBin : null;
      return existsSync(this.managedAgy) ? this.managedAgy : this.#imageBin(id);
    }
    const link = join(this.binDir, SPECS[id].command);
    return existsSync(link) ? link : this.#imageBin(id);
  }

  /** Whether updates to `agy` reach what the server runs. */
  #antigravityUpdatable(): boolean {
    return !this.#antigravityBin || resolve(this.#antigravityBin) === this.managedAgy;
  }

  /**
   * At boot: drops an update the image has caught up with, and points
   * `bin/agy` at the newest `agy` there is. Never throws; a CLI it cannot
   * sort out is left as it was.
   */
  async reconcile(): Promise<void> {
    await mkdir(this.binDir, { recursive: true });
    for (const id of ["claude", "codex"] as const) {
      const link = join(this.binDir, SPECS[id].command);
      if (!(await this.#isLink(link))) continue;
      try {
        const [managed, imageBin] = [await this.#version(link), this.#imageBin(id)];
        const image = imageBin ? await this.#version(imageBin) : null;
        if (!managed || (image && compareVersions(image, managed) >= 0)) {
          await rm(link, { force: true });
          await rm(join(this.root, "npm", "lib", "node_modules", SPECS[id].npm!), { recursive: true, force: true });
        }
      } catch (error) {
        console.warn(JSON.stringify({ msg: `harness reconcile failed for ${id}`, error: String(error) }));
      }
    }
    try {
      await this.#reconcileAgy();
    } catch (error) {
      console.warn(JSON.stringify({ msg: "harness reconcile failed for agy", error: String(error) }));
    }
  }

  async #reconcileAgy(): Promise<void> {
    const dir = join(this.root, "antigravity");
    const candidates: { bin: string; version: string }[] = [];
    const imageBin = this.#imageBin("antigravity");
    if (imageBin) {
      const version = await this.#version(imageBin);
      if (version) candidates.push({ bin: imageBin, version });
    }
    const managed = (await readdir(dir).catch(() => [] as string[])).filter((f) => /^agy-\d+\.\d+\.\d+$/.test(f));
    for (const file of managed) {
      const version = await this.#version(join(dir, file));
      if (version) candidates.push({ bin: join(dir, file), version });
    }
    if (candidates.length === 0) return;
    candidates.sort((a, b) => compareVersions(b.version, a.version));
    const best = candidates[0]!;
    const current = await readlink(this.managedAgy).catch(() => null);
    if (current !== best.bin) await this.#relink(this.managedAgy, best.bin);
    for (const file of managed) if (join(dir, file) !== best.bin) await rm(join(dir, file), { force: true });
  }

  async #latest(id: HarnessId): Promise<string> {
    const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    if (id === "antigravity") {
      const manifest = await this.#agyManifest(signal);
      return manifest.version;
    }
    const pkg = SPECS[id].npm!;
    const response = await this.#fetch(`https://registry.npmjs.org/${pkg}/latest`, { signal });
    if (!response.ok) throw new Error(`npm registry answered ${response.status} for ${pkg}`);
    const body = (await response.json()) as { version?: unknown };
    const version = typeof body.version === "string" ? parseVersion(body.version) : null;
    if (!version) throw new Error(`npm registry gave no version for ${pkg}`);
    return version;
  }

  async #agyManifest(signal: AbortSignal): Promise<{ version: string; url: string; sha512: string }> {
    const response = await this.#fetch(AGY_MANIFEST_URL, { signal });
    if (!response.ok) throw new Error(`Antigravity's release manifest answered ${response.status}`);
    const body = (await response.json()) as { version?: unknown; url?: unknown; sha512?: unknown };
    const version = typeof body.version === "string" ? parseVersion(body.version) : null;
    if (!version || typeof body.url !== "string" || typeof body.sha512 !== "string") {
      throw new Error("Antigravity's release manifest is malformed");
    }
    if (!body.url.startsWith("https://")) throw new Error("Antigravity's release manifest points somewhere other than https");
    if (!/^[0-9a-f]{128}$/i.test(body.sha512)) throw new Error("Antigravity's release manifest has no valid sha512");
    return { version, url: body.url, sha512: body.sha512.toLowerCase() };
  }

  async #status(id: HarnessId): Promise<HarnessStatus> {
    const bin = this.#currentBin(id);
    const [installed, latest] = await Promise.all([
      bin ? this.#version(bin) : Promise.resolve(null),
      this.#latest(id).then(
        (v) => ({ v, error: undefined as string | undefined }),
        (e: unknown) => ({ v: null, error: e instanceof Error ? e.message : String(e) }),
      ),
    ]);
    const managed = bin !== null && realOr(bin).startsWith(`${realOr(this.root)}/`);
    return {
      id,
      label: SPECS[id].label,
      installed,
      latest: latest.v,
      updateAvailable: latest.v !== null && (installed === null || compareVersions(latest.v, installed) > 0),
      managed,
      ...(latest.error ? { error: latest.error } : {}),
    };
  }

  /** Each CLI's version now and its latest release. */
  check(): Promise<HarnessStatus[]> {
    return Promise.all(HARNESS_IDS.map((id) => this.#status(id)));
  }

  /**
   * Checks every CLI and installs the newer release of each that has one.
   * One at a time across the server: a second call while one runs gets the
   * same answer.
   */
  updateAll(): Promise<HarnessUpdateResult[]> {
    if (this.#running) return this.#running;
    this.#running = (async () => {
      try {
        const statuses = await this.check();
        const results: HarnessUpdateResult[] = [];
        // Sequentially: npm installs into one prefix, and each is a large download.
        for (const status of statuses) results.push(await this.#updateOne(status));
        return results;
      } finally {
        this.#running = null;
      }
    })();
    return this.#running;
  }

  async #updateOne(status: HarnessStatus): Promise<HarnessUpdateResult> {
    if (!status.latest) {
      return { ...status, outcome: "failed", message: status.error ?? "Could not look up the latest version." };
    }
    if (!status.updateAvailable) return { ...status, outcome: "current" };
    if (status.id === "antigravity" && !this.#antigravityUpdatable()) {
      return {
        ...status,
        outcome: "skipped",
        message: "ANTIGRAVITY_BIN points at an agy this server does not manage; update it there, or unset ANTIGRAVITY_BIN.",
      };
    }
    try {
      const installed = status.id === "antigravity" ? await this.#installAgy() : await this.#installNpm(status.id, status.latest);
      return { ...status, previous: status.installed, installed, updateAvailable: false, managed: true, outcome: "updated" };
    } catch (error) {
      return { ...status, outcome: "failed", message: error instanceof Error ? error.message : String(error) };
    }
  }

  async #installNpm(id: "claude" | "codex", version: string): Promise<string> {
    const spec = SPECS[id];
    const prefix = join(this.root, "npm");
    const cache = join(this.root, ".npm-cache");
    await mkdir(prefix, { recursive: true });
    try {
      const result = await this.#run(
        ["npm", "install", "--global", "--prefix", prefix, "--no-audit", "--no-fund", "--loglevel=error", `${spec.npm}@${version}`],
        { env: { ...process.env, npm_config_cache: cache, npm_config_update_notifier: "false" }, timeoutMs: NPM_TIMEOUT_MS },
      );
      if (result.code !== 0) throw new Error(`npm install ${spec.npm}@${version} failed: ${tail(result.stderr || result.stdout)}`);
    } finally {
      await rm(cache, { recursive: true, force: true });
    }
    const bin = join(prefix, "bin", spec.command);
    const installed = await this.#version(bin);
    if (!installed) throw new Error(`${spec.label} ${version} installed but \`${spec.command} --version\` did not answer.`);
    await this.#relink(join(this.binDir, spec.command), bin);
    return installed;
  }

  async #installAgy(): Promise<string> {
    const manifest = await this.#agyManifest(AbortSignal.timeout(FETCH_TIMEOUT_MS));
    const dir = join(this.root, "antigravity");
    const staging = join(dir, `.staging-${randomBytes(4).toString("hex")}`);
    await mkdir(staging, { recursive: true });
    try {
      const payload = join(staging, "payload");
      const response = await this.#fetch(manifest.url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
      if (!response.ok || !response.body) throw new Error(`Downloading Antigravity ${manifest.version} failed (${response.status}).`);
      const hash = createHash("sha512");
      await pipeline(
        Readable.fromWeb(response.body as unknown as WebReadableStream<Uint8Array>),
        new Transform({
          transform(chunk: Buffer, _enc, done) {
            hash.update(chunk);
            done(null, chunk);
          },
        }),
        createWriteStream(payload, { mode: 0o600 }),
      );
      if (hash.digest("hex") !== manifest.sha512) throw new Error("The Antigravity download does not match its manifest's checksum; nothing was installed.");

      let binary = payload;
      if (new URL(manifest.url).pathname.endsWith(".tar.gz")) {
        const result = await this.#run(["tar", "-xzf", payload, "-C", staging, "antigravity"], { timeoutMs: 120_000 });
        if (result.code !== 0) throw new Error(`Unpacking Antigravity failed: ${tail(result.stderr)}`);
        binary = join(staging, "antigravity");
      }
      const target = join(dir, `agy-${manifest.version}`);
      await chmod(binary, 0o755);
      await rename(binary, target);
      const installed = await this.#version(target);
      if (!installed) {
        await rm(target, { force: true });
        throw new Error(`Antigravity ${manifest.version} downloaded but \`agy --version\` did not answer.`);
      }
      await this.#relink(this.managedAgy, target);
      // Older managed copies; a turn still running one keeps its open inode.
      for (const file of await readdir(dir)) {
        if (/^agy-\d+\.\d+\.\d+$/.test(file) && join(dir, file) !== target) await rm(join(dir, file), { force: true });
      }
      return installed;
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
}
