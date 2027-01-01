import { createHash } from "node:crypto";
import { cpus, hostname } from "node:os";
import { join, posix, win32 } from "node:path";
import { NODE_PROTOCOL } from "@ucch/protocol";
import { z } from "zod";

/**
 * The headless node's configuration (plan10 B1), from the environment.
 *
 * Everything the node keeps lives under `DATA_DIR`, one Docker volume:
 *
 *   identity/      the Ed25519 keypair and the node id main gave it (0600)
 *   workspaces/    the workspace root, laid out as main lays out its own
 *   creds-cache/   logins main sent, encrypted with the node's key
 *   journal/       the replication journal of each workspace it is primary for
 *   state/         generations per workspace: the write fence
 *   run/           per-run folders and the bridge relay socket
 *   backups/       backups other nodes asked it to keep
 *
 * Native mode (plan14 Phase 0, the desktop app and a bare-metal node): set
 * `UCCH_DATA_DIR` (or pass `dataDir`) and the same layout goes under that
 * folder, with no Docker volume, no `/run/ucch` tmpfs and no mount check.
 * Logins are decrypted under `<dataDir>/run`, kept 0700 (on Windows the
 * folder inherits the user profile's ACL: there is no chmod, see
 * `ensurePrivateDir`). Paths use `path.win32` on Windows. Two more folders:
 *
 *   tools/         portable Git and agent CLIs installed on first use
 *
 * Without `UCCH_DATA_DIR` nothing changes: the container's config is built
 * exactly as before and carries none of the native fields.
 */

const Env = z.object({
  UCCH_MAIN_URL: z
    .string()
    .url()
    .transform((u) => u.replace(/\/+$/, "")),
  UCCH_JOIN_TOKEN: z.string().optional(),
  UCCH_NODE_NAME: z.string().trim().max(64).optional(),
  /** The machine's own system, as the installer read it: inside the container it would be the image's. */
  UCCH_HOST_SYSTEM: z.string().trim().max(128).optional(),
  DATA_DIR: z.string().default("/data"),
  UCCH_DIRECT_URL: z.string().url().optional(),
  UCCH_MAX_RUNS: z.coerce.number().int().positive().optional(),
  UCCH_DISK_RESERVE_GB: z.coerce.number().nonnegative().default(5),
  /** For a trusted LAN only: lets the node dial main over plain http/ws. */
  UCCH_ALLOW_INSECURE_MAIN: z.enum(["0", "1"]).default("0"),
  /** Tests and a deliberate throwaway node: run without a mounted `/data`. */
  ALLOW_EPHEMERAL_DATA: z.enum(["0", "1"]).default("0"),
  /** The command that updates the node, run by `node.update` (plan10 B8). */
  UCCH_UPDATE_COMMAND: z.string().optional(),
  /** The installer's updater sidecar is running: `node.update` asks it through a file in `run/` (plan10 B8). */
  UCCH_UPDATER: z.enum(["0", "1"]).default("0"),
});

/** Read only in native mode (`UCCH_DATA_DIR` set): the container never sees these. */
const NativeEnv = z.object({
  UCCH_DATA_DIR: z.string().trim().min(1).optional(),
  /** `personal` (the default in native mode: a desktop) or `server` (a bare-metal node). */
  UCCH_NODE_KIND: z.enum(["server", "personal"]).optional(),
  /** The app layer's version (plan14 §6): put in the link handshake by a later step. */
  UCCH_APP_VERSION: z.string().trim().min(1).max(64).optional(),
  /** The Electron shell's version. */
  UCCH_SHELL_VERSION: z.string().trim().min(1).max(64).optional(),
  /** The device key (PKCS#8 PEM) the desktop keeps in the OS keychain, and the node id it signed in as. */
  UCCH_NODE_KEY_PEM: z.string().trim().min(1).optional(),
  UCCH_NODE_ID: z.string().trim().min(1).max(64).optional(),
});

export type NodeKind = "server" | "personal";
export type NodeMode = "container" | "native";

export interface NodeConfig {
  mainUrl: string;
  joinToken: string | null;
  name: string;
  /** The machine's system ("Debian GNU/Linux 12"), when the installer said so. */
  hostSystem?: string;
  dataDir: string;
  workspaceRoot: string;
  identityDir: string;
  credsCacheDir: string;
  journalDir: string;
  stateDir: string;
  runDir: string;
  backupsDir: string;
  directUrl: string | null;
  maxRuns: number;
  diskReserveBytes: number;
  updateCommand: string | null;
  /** Whether the updater sidecar watches `run/update-requested`. */
  updater: boolean;
  allowEphemeralData: boolean;
  /**
   * The fields below are set only in native mode; a container's config has
   * none of them (read them through `helloFields` and `isNative`).
   */
  mode?: NodeMode;
  /** The OS the paths are written for: `win32` uses `path.win32`. */
  platform?: NodeJS.Platform;
  kind?: NodeKind;
  /** The node-link protocol this runtime speaks (`NODE_PROTOCOL`). */
  protocol?: number;
  appVersion?: string | null;
  shellVersion?: string | null;
  /** `<dataDir>/tools`: portable Git and the agent CLIs (`@ucch/providers`: native-shell, cli-tools). */
  toolsDir?: string;
  /** Where the OMP bridge relay listens: a named pipe on Windows. Default `<runDir>/scheduler.sock`. */
  bridgeSocket?: string;
  /** The desktop's keychain-held key and node id (plan14 §1), used instead of `identity/`. */
  injectedIdentity?: { privateKeyPem: string; nodeId: string | null };
}

/** What the desktop shell passes when it starts the runtime in-process. */
export interface NativeOptions {
  /** The data root; wins over `UCCH_DATA_DIR`. Setting either turns native mode on. */
  dataDir?: string;
  kind?: NodeKind;
  appVersion?: string;
  shellVersion?: string;
  /** For tests: the OS to lay paths out for. Default `process.platform`. */
  platform?: NodeJS.Platform;
}

export function isNative(config: Pick<NodeConfig, "mode">): boolean {
  return config.mode === "native";
}

/** The path module for an OS: Windows paths on win32, POSIX elsewhere. */
export function pathFor(platform: NodeJS.Platform = process.platform): typeof posix {
  return platform === "win32" ? win32 : posix;
}

/**
 * The handshake fields a later step sends in `hello` (plan14 Phase 2):
 * defaults for a container, which never sets them.
 */
export function helloFields(config: NodeConfig): { kind: NodeKind; protocol: number; appVersion: string | null; shellVersion: string | null } {
  return { kind: config.kind ?? "server", protocol: config.protocol ?? NODE_PROTOCOL, appVersion: config.appVersion ?? null, shellVersion: config.shellVersion ?? null };
}

/**
 * The bridge relay's address in native mode. Windows has no Unix socket
 * paths node can listen on reliably, so it is a named pipe, unique per data
 * folder so two runtimes on one machine do not collide.
 */
export function nativeBridgeSocket(dataDir: string, runDir: string, platform: NodeJS.Platform): string {
  if (platform !== "win32") return posix.join(runDir, "scheduler.sock");
  const tag = createHash("sha256").update(dataDir.toLowerCase()).digest("hex").slice(0, 16);
  return `\\\\.\\pipe\\ucch-${tag}-scheduler`;
}

export function loadNodeConfig(env: NodeJS.ProcessEnv = process.env, native: NativeOptions = {}): NodeConfig {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`invalid node configuration: ${issues}`);
  }
  const e = parsed.data;
  if (!e.UCCH_MAIN_URL.startsWith("https://") && e.UCCH_ALLOW_INSECURE_MAIN !== "1") {
    throw new Error("UCCH_MAIN_URL must be https://. Set UCCH_ALLOW_INSECURE_MAIN=1 only on a trusted LAN.");
  }
  const n = NativeEnv.safeParse(env);
  if (!n.success) {
    const issues = n.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`invalid node configuration: ${issues}`);
  }
  const nativeDir = native.dataDir ?? n.data.UCCH_DATA_DIR;
  if (nativeDir !== undefined) return nativeConfig(e, n.data, nativeDir, native);
  const dataDir = e.DATA_DIR;
  return {
    mainUrl: e.UCCH_MAIN_URL,
    joinToken: e.UCCH_JOIN_TOKEN?.trim() || null,
    name: e.UCCH_NODE_NAME || hostname(),
    ...(e.UCCH_HOST_SYSTEM ? { hostSystem: e.UCCH_HOST_SYSTEM } : {}),
    dataDir,
    workspaceRoot: join(dataDir, "workspaces"),
    identityDir: join(dataDir, "identity"),
    credsCacheDir: join(dataDir, "creds-cache"),
    journalDir: join(dataDir, "journal"),
    stateDir: join(dataDir, "state"),
    runDir: join(dataDir, "run"),
    backupsDir: join(dataDir, "backups"),
    directUrl: e.UCCH_DIRECT_URL ?? null,
    maxRuns: e.UCCH_MAX_RUNS ?? Math.max(1, cpus().length),
    diskReserveBytes: e.UCCH_DISK_RESERVE_GB * 1024 ** 3,
    updateCommand: e.UCCH_UPDATE_COMMAND ?? null,
    updater: e.UCCH_UPDATER === "1",
    allowEphemeralData: e.ALLOW_EPHEMERAL_DATA === "1",
  };
}

function nativeConfig(e: z.infer<typeof Env>, n: z.infer<typeof NativeEnv>, rawDir: string, native: NativeOptions): NodeConfig {
  const platform = native.platform ?? process.platform;
  const p = pathFor(platform);
  if (!p.isAbsolute(rawDir)) throw new Error(`invalid node configuration: UCCH_DATA_DIR must be an absolute path, got ${JSON.stringify(rawDir)}`);
  if (platform === "win32" && /^(\\\\|\/\/)[?.][\\/]/.test(rawDir)) throw new Error("invalid node configuration: UCCH_DATA_DIR must be a plain drive path, not a \\\\?\\ or \\\\.\\ device path");
  const dataDir = p.resolve(rawDir);
  const runDir = p.join(dataDir, "run");
  return {
    mainUrl: e.UCCH_MAIN_URL,
    joinToken: e.UCCH_JOIN_TOKEN?.trim() || null,
    name: e.UCCH_NODE_NAME || hostname(),
    dataDir,
    workspaceRoot: p.join(dataDir, "workspaces"),
    identityDir: p.join(dataDir, "identity"),
    credsCacheDir: p.join(dataDir, "creds-cache"),
    journalDir: p.join(dataDir, "journal"),
    stateDir: p.join(dataDir, "state"),
    runDir,
    backupsDir: p.join(dataDir, "backups"),
    directUrl: e.UCCH_DIRECT_URL ?? null,
    maxRuns: e.UCCH_MAX_RUNS ?? Math.max(1, cpus().length),
    diskReserveBytes: e.UCCH_DISK_RESERVE_GB * 1024 ** 3,
    updateCommand: e.UCCH_UPDATE_COMMAND ?? null,
    // The desktop's update manager replaces the runtime; there is no sidecar.
    updater: false,
    // A desktop's data folder sits on the system disk: the container's mount check does not apply.
    allowEphemeralData: true,
    mode: "native",
    platform,
    kind: native.kind ?? n.UCCH_NODE_KIND ?? "personal",
    protocol: NODE_PROTOCOL,
    appVersion: native.appVersion ?? n.UCCH_APP_VERSION ?? null,
    shellVersion: native.shellVersion ?? n.UCCH_SHELL_VERSION ?? null,
    toolsDir: p.join(dataDir, "tools"),
    bridgeSocket: nativeBridgeSocket(dataDir, runDir, platform),
    ...(n.UCCH_NODE_KEY_PEM ? { injectedIdentity: { privateKeyPem: n.UCCH_NODE_KEY_PEM.replace(/\\n/g, "\n"), nodeId: n.UCCH_NODE_ID ?? null } } : {}),
  };
}

/** The WebSocket URL of main's node endpoint. */
export function nodeSocketUrl(mainUrl: string): string {
  const url = new URL(mainUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/api/nodes/ws`;
  return url.toString();
}
