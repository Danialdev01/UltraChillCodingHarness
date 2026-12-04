import { cpus, hostname } from "node:os";
import { join } from "node:path";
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
 */

const Env = z.object({
  UCCH_MAIN_URL: z
    .string()
    .url()
    .transform((u) => u.replace(/\/+$/, "")),
  UCCH_JOIN_TOKEN: z.string().optional(),
  UCCH_NODE_NAME: z.string().trim().max(64).optional(),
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

export interface NodeConfig {
  mainUrl: string;
  joinToken: string | null;
  name: string;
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
}

export function loadNodeConfig(env: NodeJS.ProcessEnv = process.env): NodeConfig {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`invalid node configuration: ${issues}`);
  }
  const e = parsed.data;
  if (!e.UCCH_MAIN_URL.startsWith("https://") && e.UCCH_ALLOW_INSECURE_MAIN !== "1") {
    throw new Error("UCCH_MAIN_URL must be https://. Set UCCH_ALLOW_INSECURE_MAIN=1 only on a trusted LAN.");
  }
  const dataDir = e.DATA_DIR;
  return {
    mainUrl: e.UCCH_MAIN_URL,
    joinToken: e.UCCH_JOIN_TOKEN?.trim() || null,
    name: e.UCCH_NODE_NAME || hostname(),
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

/** The WebSocket URL of main's node endpoint. */
export function nodeSocketUrl(mainUrl: string): string {
  const url = new URL(mainUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/api/nodes/ws`;
  return url.toString();
}
