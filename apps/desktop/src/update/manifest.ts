import { createPrivateKey, createPublicKey, sign, verify, type KeyObject } from "node:crypto";

/**
 * The signed release manifest (plan 14 §6): what the newest build is, which
 * shell it needs, and the app-layer tarballs with their sha256. CI writes
 * `manifest.json` and signs its exact bytes with the Ed25519 release key
 * (`DESKTOP_RELEASE_KEY`), giving `manifest.json.sig` (the base64 signature).
 *
 * Clients fetch both from the rolling `desktop-latest` release by their fixed
 * asset URLs, never the GitHub API (no token, no API rate limit), and trust
 * the manifest only when the signature verifies against the public key built
 * into the shell. Installer signing (Authenticode) plays no part (D11).
 */

export interface ManifestAsset {
  /** The file name on the release, e.g. `app-<sha>-linux-x64.tar.gz`. */
  name: string;
  /** Lower-case hex sha256 of the file. */
  sha256: string;
  size: number;
  /**
   * `linux-x64` or `win32-x64`. The app layer carries production
   * node_modules (Next's sharp, node-pty prebuilds), so each OS has its own.
   */
  platform?: string;
}

export interface Manifest {
  /** The full commit sha of the build. */
  sha: string;
  /** `0.<run_number>.0`, the same version as the shell built with it. */
  version: string;
  /** The oldest shell version (semver) that can run this app layer. */
  shellMin: string;
  /** The link protocol the runtime speaks to main. */
  protocol: number;
  /** How many database migrations the layer carries. */
  migrations: number;
  assets: ManifestAsset[];
}

export const MANIFEST_NAME = "manifest.json";
export const SIGNATURE_NAME = "manifest.json.sig";
export const LATEST_TAG = "desktop-latest";
export const DEFAULT_RELEASE_REPO = "Danialdev01/UltraChillCodingHarness";

/** The per-build release tag: `desktop-<first 12 of the sha>`. */
export function releaseTag(sha: string): string {
  return `desktop-${sha.slice(0, 12)}`;
}

/** A release asset's download URL (github.com, not api.github.com). */
export function assetUrl(repo: string, tag: string, name: string): string {
  return `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;
}

/** `linux-x64` or `win32-x64` for the running machine. */
export function currentPlatform(platform: string = process.platform, arch: string = process.arch): string {
  return `${platform}-${arch}`;
}

// --- keys ----------------------------------------------------------------------

// DER prefixes that wrap a raw 32-byte Ed25519 key as SPKI / PKCS#8.
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** An Ed25519 public key from PEM (SPKI) or base64 of the raw 32 bytes. */
export function parsePublicKey(text: string): KeyObject {
  const trimmed = text.trim();
  if (trimmed.startsWith("-----BEGIN")) return createPublicKey(trimmed);
  const raw = Buffer.from(trimmed, "base64");
  if (raw.length !== 32) throw new Error("public key must be PEM or base64 of 32 raw bytes");
  return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: "der", type: "spki" });
}

/** An Ed25519 private key from PEM (PKCS#8) or base64 of the raw 32-byte seed. */
export function parsePrivateKey(text: string): KeyObject {
  const trimmed = text.trim();
  if (trimmed.startsWith("-----BEGIN")) return createPrivateKey(trimmed);
  const raw = Buffer.from(trimmed, "base64");
  if (raw.length !== 32) throw new Error("private key must be PEM or base64 of the 32-byte seed");
  return createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, raw]), format: "der", type: "pkcs8" });
}

/** Base64 of the raw 32-byte public key, the form built into the shell. */
export function rawPublicKeyBase64(key: KeyObject): string {
  const der = key.export({ format: "der", type: "spki" });
  return der.subarray(der.length - 32).toString("base64");
}

export function signManifestBytes(bytes: Uint8Array, privateKey: KeyObject): string {
  return sign(null, bytes, privateKey).toString("base64");
}

/** True when `signature` (base64) is the release key's signature of `bytes`. */
export function verifyManifestBytes(bytes: Uint8Array, signature: string, publicKey: KeyObject): boolean {
  const sig = Buffer.from(signature.trim(), "base64");
  if (sig.length !== 64) return false;
  try {
    return verify(null, bytes, publicKey, sig);
  } catch {
    return false;
  }
}

// --- schema ----------------------------------------------------------------------

const SHA = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const SEMVER = /^\d+\.\d+\.\d+$/;
const ASSET_NAME = /^[A-Za-z0-9._-]{1,200}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The manifest, or an error naming the first field that is wrong. */
export function parseManifest(value: unknown): Manifest {
  if (!isRecord(value)) throw new Error("manifest: not an object");
  const { sha, version, shellMin, protocol, migrations, assets } = value;
  if (typeof sha !== "string" || !SHA.test(sha)) throw new Error("manifest: sha must be a 40-char hex commit");
  if (typeof version !== "string" || !SEMVER.test(version)) throw new Error("manifest: version must be x.y.z");
  if (typeof shellMin !== "string" || !SEMVER.test(shellMin)) throw new Error("manifest: shellMin must be x.y.z");
  if (typeof protocol !== "number" || !Number.isInteger(protocol) || protocol < 0) throw new Error("manifest: protocol must be a whole number");
  if (typeof migrations !== "number" || !Number.isInteger(migrations) || migrations < 0) throw new Error("manifest: migrations must be a whole number");
  if (!Array.isArray(assets) || assets.length === 0) throw new Error("manifest: assets must be a non-empty list");
  const parsed: ManifestAsset[] = assets.map((asset, index) => {
    if (!isRecord(asset)) throw new Error(`manifest: assets[${index}] is not an object`);
    const { name, sha256, size, platform } = asset;
    if (typeof name !== "string" || !ASSET_NAME.test(name)) throw new Error(`manifest: assets[${index}].name is invalid`);
    if (typeof sha256 !== "string" || !SHA256.test(sha256)) throw new Error(`manifest: assets[${index}].sha256 is invalid`);
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) throw new Error(`manifest: assets[${index}].size is invalid`);
    if (platform !== undefined && (typeof platform !== "string" || !/^[a-z0-9]+-[a-z0-9]+$/.test(platform))) {
      throw new Error(`manifest: assets[${index}].platform is invalid`);
    }
    return platform === undefined ? { name, sha256, size } : { name, sha256, size, platform };
  });
  return { sha, version, shellMin, protocol, migrations, assets: parsed };
}

/** Checks the signature first, then parses: an unsigned byte is never parsed. */
export function verifyAndParseManifest(bytes: Uint8Array, signature: string, publicKey: KeyObject): Manifest {
  if (!verifyManifestBytes(bytes, signature, publicKey)) throw new Error("manifest signature does not verify");
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    throw new Error("manifest: not JSON");
  }
  return parseManifest(json);
}

// --- fetching ------------------------------------------------------------------

/** The slice of a fetch Response the updater reads. */
export interface ResponseLike {
  ok: boolean;
  status: number;
  arrayBuffer(): Promise<ArrayBuffer>;
  body: AsyncIterable<Uint8Array> | null;
}

export type FetchLike = (url: string, init?: { signal?: AbortSignal; redirect?: "follow" }) => Promise<ResponseLike>;

/** The global fetch, as the updater's `FetchLike`. */
export const defaultFetch: FetchLike = (url, init) => fetch(url, init) as unknown as Promise<ResponseLike>;

export interface FetchManifestOptions {
  repo: string;
  publicKey: KeyObject;
  fetch?: FetchLike;
  timeoutMs?: number;
}

async function getBytes(fetcher: FetchLike, url: string, timeoutMs: number): Promise<Buffer> {
  const response = await fetcher(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "follow" });
  if (!response.ok) throw new Error(`GET ${url}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > 1024 * 1024) throw new Error(`GET ${url}: too large`);
  return bytes;
}

/** Downloads `manifest.json` and its signature from `desktop-latest` and verifies them. */
export async function fetchManifest(options: FetchManifestOptions): Promise<Manifest> {
  const fetcher = options.fetch ?? defaultFetch;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const [bytes, sig] = await Promise.all([
    getBytes(fetcher, assetUrl(options.repo, LATEST_TAG, MANIFEST_NAME), timeoutMs),
    getBytes(fetcher, assetUrl(options.repo, LATEST_TAG, SIGNATURE_NAME), timeoutMs),
  ]);
  return verifyAndParseManifest(bytes, sig.toString("utf8"), options.publicKey);
}

// --- selection -----------------------------------------------------------------

/** -1, 0 or 1 for two `x.y.z` versions. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

export interface SelectionInput {
  manifest: Manifest;
  /** The running app layer, or null on a first run with nothing installed. */
  current: { sha: string; version: string } | null;
  /** Shas that failed and are never retried. */
  bad: readonly string[];
  shellVersion: string;
  platform: string;
}

export type Selection =
  | { action: "none"; reason: "current" | "bad" | "older" | "no-asset" }
  | { action: "needs-shell"; shellMin: string }
  | { action: "install"; asset: ManifestAsset };

/** What to do with a verified manifest. */
export function selectUpdate(input: SelectionInput): Selection {
  const { manifest, current } = input;
  if (current && manifest.sha === current.sha) return { action: "none", reason: "current" };
  if (input.bad.includes(manifest.sha)) return { action: "none", reason: "bad" };
  // Never step back: a newer shell may have brought a newer bundled layer.
  if (current && compareVersions(manifest.version, current.version) <= 0) return { action: "none", reason: "older" };
  const asset =
    manifest.assets.find((a) => a.platform === input.platform) ??
    manifest.assets.find((a) => a.platform === undefined && a.name.includes(input.platform));
  if (!asset) return { action: "none", reason: "no-asset" };
  if (compareVersions(input.shellVersion, manifest.shellMin) < 0) return { action: "needs-shell", shellMin: manifest.shellMin };
  return { action: "install", asset };
}
