import { z } from "zod";

/**
 * UCCH Nodes (plan10): the wire contract between the main UCCH server and a
 * headless node.
 *
 * A node dials out to main (`/api/nodes/ws`) and keeps one WebSocket open.
 * Every frame on it is one JSON object discriminated by `t`. Both ends parse
 * every frame they receive with `NodeFrame`, so neither trusts the other's
 * shape.
 *
 * Calls run in both directions: main calls the node's services (files, git,
 * processes, terminals), and the node calls main for the few things only main
 * has (the OMP scheduler, credential write-back). A call is a `req` answered
 * by one `res`; a call that moves bytes or output also opens a stream, whose
 * `stream` frames share the call's id.
 */

export const NODE_PROTOCOL = 1 as const;
/** The node runtime's release: main shows "Update" when a node reports another (plan10 B8). */
export const NODE_RELEASE = "0.2.0";

/** The context string an `auth` signature covers, so a signature can never be replayed elsewhere. */
export const NODE_AUTH_CONTEXT = "ucch-node-v1";

/** The WebSocket close code that tells a node it is revoked: stop retrying, wipe the credential cache. */
export const NODE_CLOSE_REVOKED = 4401;
/** Closed because the protocol versions differ. */
export const NODE_CLOSE_PROTOCOL = 4426;
/** Closed because a newer connection for the same node replaced this one. */
export const NODE_CLOSE_REPLACED = 4409;

/** Flow control: bytes a stream may send before the receiver grants more `credit`. */
export const NODE_STREAM_WINDOW = 1024 * 1024;

/** A node is down after this many heartbeats in a row go missing. */
export const NODE_HEARTBEAT_MS = 10_000;
export const NODE_MISSED_HEARTBEATS = 3;

export const NodeOs = z.enum(["linux", "windows", "darwin"]);
export type NodeOs = z.infer<typeof NodeOs>;

export const NodeStatus = z.enum(["pending", "active", "draining", "disabled", "revoked"]);
export type NodeStatus = z.infer<typeof NodeStatus>;

/** `intermittent`: a desktop that sleeps. Never chosen as a redundancy secondary. */
export const NodeAvailability = z.enum(["always_on", "intermittent"]);
export type NodeAvailability = z.infer<typeof NodeAvailability>;

/**
 * `server`: a headless node an admin added (or `local`, main itself).
 * `personal`: a UCCH Native desktop one person signed in (plan14 §1). A
 * personal node is always `intermittent` and never holds a workspace or its
 * second copy.
 */
export const NodeKind = z.enum(["server", "personal"]);
export type NodeKind = z.infer<typeof NodeKind>;

export const NodeCapacity = z.object({
  diskTotal: z.number().nonnegative(),
  diskFree: z.number().nonnegative(),
  memTotal: z.number().nonnegative(),
  memFree: z.number().nonnegative(),
  cpus: z.number().int().nonnegative(),
  load1: z.number().nonnegative(),
  /** CPU utilization across all reported cores, added by newer nodes. */
  cpuPercent: z.number().min(0).max(100).optional(),
  runs: z.number().int().nonnegative(),
  /** Most agent runs the node takes at once (`UCCH_MAX_RUNS`), added by newer nodes. */
  maxRuns: z.number().int().positive().optional(),
});
export type NodeCapacity = z.infer<typeof NodeCapacity>;

export const NodeMetrics = NodeCapacity.extend({
  gpus: z.array(z.object({
    name: z.string().min(1).max(160),
    utilization: z.number().min(0).max(100),
    usedBytes: z.number().int().nonnegative(),
    totalBytes: z.number().int().positive(),
  })).max(32).optional(),
  /** Requests being served right now. */
  inflight: z.number().int().nonnegative(),
  /** Replication lag per workspace this node is primary for, in journal entries. */
  journalLag: z.record(z.string(), z.number().int().nonnegative()).default({}),
});
export type NodeMetrics = z.infer<typeof NodeMetrics>;

export const NodeErrorCode = z.enum([
  "ENOENT",
  "EEXIST",
  "EACCES",
  "EJAIL",
  "ESTALE_GENERATION",
  "EFULL",
  "ETIMEOUT",
  "ECANCELLED",
  "EUNSUPPORTED",
  "EINVAL",
  "EBUSY",
  "ENODE_DOWN",
  "EINTERNAL",
]);
export type NodeErrorCode = z.infer<typeof NodeErrorCode>;

const Id = z.string().min(1).max(64);
const NodeId = z.string().min(1).max(64);
const Base64 = z.string().max(64 * 1024 * 1024);

// -- Handshake ----------------------------------------------------------------

const Hello = z.object({
  t: z.literal("hello"),
  nodeId: NodeId.optional(),
  protocol: z.number().int(),
  version: z.string().max(64),
  os: NodeOs,
  arch: z.string().max(32),
  hostname: z.string().max(253),
  capabilities: z.array(z.string().max(64)).max(64).default([]),
  /** base64 X25519 key logins are sealed for (plan10 E1), and the node's Ed25519 signature over it. */
  boxKey: z.string().max(64).optional(),
  boxSig: z.string().max(256).optional(),
  /** What the node says it is (plan14 §6); main refuses a hello whose kind differs from how the node was registered. Absent: `server`. */
  kind: NodeKind.optional(),
  /** A desktop's app layer (bundle sha or `0.<run>.0`) and Electron shell versions. */
  appVersion: z.string().max(64).optional(),
  shellVersion: z.string().max(64).optional(),
});

const Challenge = z.object({ t: z.literal("challenge"), nonce: z.string().min(16).max(256) });

const Auth = z.object({
  t: z.literal("auth"),
  nodeId: NodeId,
  /** base64 Ed25519 signature over `nodeAuthMessage(nonce, nodeId)`. */
  sig: z.string().max(256),
});

const Ready = z.object({
  t: z.literal("ready"),
  nodeId: NodeId,
  name: z.string().max(128),
  /** The generation of every workspace this node holds a copy of, and its role there. */
  placements: z
    .array(z.object({ workspaceId: z.string(), role: z.enum(["primary", "secondary"]), generation: z.number().int() }))
    .default([]),
  mainVersion: z.string().max(64),
  /** base64 X25519 key a node seals write-backs for (plan10 E2); new each time main starts. */
  mainBoxKey: z.string().max(64).optional(),
  /** Main's `NODE_PROTOCOL`: a desktop whose own is older updates before any synced write (plan14 §6). */
  protocol: z.number().int().optional(),
});

// -- Calls --------------------------------------------------------------------

const Req = z.object({
  t: z.literal("req"),
  id: Id,
  method: z.string().max(64),
  params: z.unknown(),
  /** The workspace generation this write was made under: the fence of plan10 G3. */
  generation: z.number().int().optional(),
  /** The workspace the generation belongs to. */
  workspaceId: z.string().max(64).optional(),
  deadlineMs: z.number().int().positive().max(24 * 60 * 60 * 1000).optional(),
});

export const NodeError = z.object({ code: NodeErrorCode, message: z.string().max(4096) });
export type NodeError = z.infer<typeof NodeError>;

const Res = z.object({
  t: z.literal("res"),
  id: Id,
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: NodeError.optional(),
});

const Stream = z.object({
  t: z.literal("stream"),
  id: Id,
  seq: z.number().int().nonnegative(),
  /** Which of the call's streams: `out` (file body, stdout), `err` (stderr), `in` (upload, stdin). */
  ch: z.enum(["in", "out", "err"]).default("out"),
  chunk: Base64.optional(),
  end: z.boolean().optional(),
});

const Credit = z.object({ t: z.literal("credit"), id: Id, ch: z.enum(["in", "out", "err"]).default("out"), bytes: z.number().int().positive() });

const Cancel = z.object({ t: z.literal("cancel"), id: Id });

// -- Push ---------------------------------------------------------------------

const Heartbeat = z.object({ t: z.literal("heartbeat"), at: z.number().int(), metrics: NodeMetrics });

const Event = z.object({ t: z.literal("event"), kind: z.string().max(64), payload: z.unknown() });

export const NodeFrame = z.discriminatedUnion("t", [Hello, Challenge, Auth, Ready, Req, Res, Stream, Credit, Cancel, Heartbeat, Event]);
export type NodeFrame = z.infer<typeof NodeFrame>;
export type NodeFrameOf<T extends NodeFrame["t"]> = Extract<NodeFrame, { t: T }>;

/** The exact bytes an `auth` signature covers. */
export function nodeAuthMessage(nonce: string, nodeId: string): Uint8Array {
  return new TextEncoder().encode(`${NODE_AUTH_CONTEXT}\n${nodeId}\n${nonce}`);
}

/** Parses one raw frame; null for anything that is not a valid frame. */
export function parseNodeFrame(raw: string | Buffer): NodeFrame | null {
  let value: unknown;
  try {
    value = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
  } catch {
    return null;
  }
  const parsed = NodeFrame.safeParse(value);
  return parsed.success ? parsed.data : null;
}

// -- Methods ------------------------------------------------------------------

/** A path relative to the node's workspace root, as `packages/workspace-fs` lays it out. */
const RelPath = z
  .string()
  .min(1)
  .max(4096)
  .refine((p) => !p.includes("\0"), "path contains NUL");

const Env = z.record(z.string().max(256), z.string().max(128 * 1024));

/**
 * Placeholders main writes into a spawn's argv, env and cwd where a path is on
 * main's disk; the node puts its own path in their place. Main's paths mean
 * nothing on a node: its workspace root, a run's private folder, a
 * materialised login and the bridge socket are all somewhere else there.
 */
export const NODE_PATH_TOKENS = {
  root: "@@UCCH_ROOT@@",
  run: "@@UCCH_RUN@@",
  creds: "@@UCCH_CREDS@@",
  bridge: "@@UCCH_BRIDGE@@",
} as const;

export const FsEntry = z.object({
  name: z.string(),
  type: z.enum(["file", "dir", "symlink", "other"]),
  size: z.number().nonnegative(),
  mtimeMs: z.number(),
});
export type FsEntry = z.infer<typeof FsEntry>;

export const FsStat = FsEntry.extend({ mode: z.number().int() });
export type FsStat = z.infer<typeof FsStat>;

export const CredentialFile = z.object({ path: z.string().max(512), data: Base64, mode: z.number().int().optional() });
export type CredentialFile = z.infer<typeof CredentialFile>;

export const CredentialRef = z.object({
  subject: z.string().max(128),
  provider: z.string().max(64),
  dirName: z.string().max(128),
  version: z.number().int().nonnegative(),
  /** The env var the CLI reads its folder from: `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `PI_CODING_AGENT_DIR`. */
  envVar: z.string().max(64),
});
export type CredentialRef = z.infer<typeof CredentialRef>;

/** The schemas of every method, by name. A method missing here does not exist. */
export const JournalEntry = z.object({
  seq: z.number().int(),
  op: z.enum(["put", "rm", "mkdir", "link"]),
  path: z.string().min(1).max(4096),
  size: z.number().nonnegative(),
  sha256: z.string().max(64),
  mtime: z.number(),
  mode: z.number().int().optional(),
  target: z.string().max(4096).optional(),
});

/** A backup file's name on a node: no folders, always `.ucchws`. */
export const BackupFileName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.ucchws$/);

/**
 * One day of a device's Native usage for one model and project (plan14 §4).
 * `projectKey` is a hash of the project id unless the owner allowed names.
 */
export const DeviceUsageRow = z.object({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  model: z.string().min(1).max(128),
  projectKey: z.string().min(1).max(128),
  projectName: z.string().max(200).nullable().optional(),
  requests: z.number().int().nonnegative(),
  inputTokens: z.number().nonnegative(),
  outputTokens: z.number().nonnegative(),
  cacheReadTokens: z.number().nonnegative(),
  cacheWriteTokens: z.number().nonnegative(),
  costUsd: z.number().nonnegative(),
  timeSpentMs: z.number().nonnegative(),
  sessions: z.number().int().nonnegative(),
});
export type DeviceUsageRow = z.infer<typeof DeviceUsageRow>;

/** What main keeps of a Native project: no code, no threads (plan14 §2). */
export const NativeProjectStub = z.object({
  projectId: z.string().uuid(),
  name: z.string().trim().min(1).max(200),
  remoteControl: z.boolean(),
});
export type NativeProjectStub = z.infer<typeof NativeProjectStub>;

// Only project-scoped operations cross the Native boundary. The desktop must
// also resolve symlinks within the project and enforce its local opt-in.
const NativePath = RelPath.refine((path) => !/[:\\]/.test(path) && !path.split("/").some((part) => !part || part === ".."));
export const NativeRemoteRequest = z.discriminatedUnion("method", [
  z.object({ method: z.literal("files.list"), path: NativePath }).strict(),
  z.object({ method: z.literal("files.read"), path: NativePath }).strict(),
  z.object({ method: z.literal("files.write"), path: NativePath, text: z.string().max(512 * 1024) }).strict(),
  z.object({ method: z.literal("git.status") }).strict(),
  z.object({ method: z.literal("git.diff") }).strict(),
  z.object({ method: z.literal("thread.subscribe"), threadId: z.string().uuid(), cursor: z.string().max(256).optional() }).strict(),
  z.object({ method: z.literal("terminal.open"), cols: z.number().int().positive().max(1000), rows: z.number().int().positive().max(1000) }).strict(),
  z.object({ method: z.literal("terminal.input"), data: z.string().max(65536) }).strict(),
  z.object({ method: z.literal("terminal.read") }).strict(),
  z.object({ method: z.literal("terminal.close") }).strict(),
]);
export type NativeRemoteRequest = z.infer<typeof NativeRemoteRequest>;

// Sync mode (plan14 §3): the shapes of `sync.*`.
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);
/** Project-relative, `/`-separated, never escaping the project. */
const SyncPath = z
  .string()
  .min(1)
  .max(4096)
  .refine((p) => !p.startsWith("/") && !p.split("/").some((s) => s === ".." || s === "" || s === "."), "not a project-relative path");
const SyncVector = z.record(z.string().max(200), z.number().int().nonnegative());
export const SyncFileVersion = z.object({ path: SyncPath, vector: SyncVector, sha256: Sha256.nullable(), size: z.number().int().nonnegative().optional(), mtime: z.number().optional() });
export type SyncFileVersion = z.infer<typeof SyncFileVersion>;
export const SyncManifest = z.object({ sha256: Sha256, size: z.number().int().nonnegative(), chunks: z.array(z.object({ sha256: Sha256, size: z.number().int().nonnegative() })).max(100_000) });
const SyncLeaseResult = z.object({
  ok: z.boolean(),
  reason: z.string().nullable(),
  holder: z.string().nullable(),
  epoch: z.number().int(),
  leaseUntil: z.number().nullable(),
  /** The runner must cancel this turn: the person moved the session with Run here / Run on server and confirmed. */
  cancelTurn: z.string().nullable(),
});
export const SyncOutboxEvent = z.object({
  threadId: z.string().uuid(),
  localSeq: z.number().int().positive(),
  originNode: z.string().min(1).max(200),
  epoch: z.number().int().nonnegative(),
  turnId: z.string().max(200).nullable(),
  type: z.string().min(1).max(200),
  payload: z.unknown(),
});

export const NODE_METHODS = {
  "native.remote": {
    params: z.object({
      projectId: z.string().uuid(),
      sessionId: z.string().uuid(),
      request: z.union([NativeRemoteRequest, z.object({ method: z.literal("session.close") }).strict()]),
    }).strict(),
    result: z.object({ data: z.unknown() }),
  },
  // main → node: files
  "fs.read": { params: z.object({ path: RelPath, offset: z.number().int().nonnegative().optional(), length: z.number().int().positive().optional() }), result: z.object({ size: z.number() }) },
  "fs.write": { params: z.object({ path: RelPath, mode: z.number().int().optional(), append: z.boolean().optional(), mkdirs: z.boolean().optional() }), result: z.object({ size: z.number() }) },
  "fs.list": { params: z.object({ path: RelPath }), result: z.object({ entries: z.array(FsEntry) }) },
  "fs.stat": { params: z.object({ path: RelPath, follow: z.boolean().optional() }), result: FsStat.nullable() },
  "fs.mkdir": { params: z.object({ path: RelPath, recursive: z.boolean().optional() }), result: z.object({}) },
  "fs.rm": { params: z.object({ path: RelPath, recursive: z.boolean().optional(), force: z.boolean().optional() }), result: z.object({}) },
  "fs.rename": { params: z.object({ from: RelPath, to: RelPath }), result: z.object({}) },
  "fs.du": { params: z.object({ path: RelPath }), result: z.object({ bytes: z.number() }) },
  "fs.realpath": { params: z.object({ path: RelPath }), result: z.object({ path: z.string() }) },
  "fs.copy": { params: z.object({ from: RelPath, to: RelPath, exclusive: z.boolean().optional() }), result: z.object({}) },
  "fs.chmod": { params: z.object({ path: RelPath, mode: z.number().int() }), result: z.object({}) },
  "fs.utimes": { params: z.object({ path: RelPath, atimeMs: z.number(), mtimeMs: z.number() }), result: z.object({}) },
  "fs.link": { params: z.object({ from: RelPath, to: RelPath }), result: z.object({}) },
  "fs.watch": { params: z.object({ path: RelPath, watchId: Id }), result: z.object({}) },
  "fs.unwatch": { params: z.object({ watchId: Id }), result: z.object({}) },
  // main → node: git, processes, terminals
  "git.exec": {
    params: z.object({ cwd: RelPath, args: z.array(z.string().max(16 * 1024)).max(512), env: Env.optional(), timeoutMs: z.number().int().positive().optional(), input: z.string().optional() }),
    result: z.object({ code: z.number().int(), stdout: z.string(), stderr: z.string() }),
  },
  "proc.spawn": {
    params: z.object({
      argv: z.array(z.string().max(128 * 1024)).min(1).max(1024),
      cwd: RelPath,
      env: Env,
      /** Written to the child first; with `holdStdin`, later lines come on the call's `in` stream. */
      stdin: z.string().max(16 * 1024 * 1024).optional(),
      holdStdin: z.boolean().optional(),
      /** Per-run files written before the spawn under `@@UCCH_RUN@@`: MCP config, instructions, settings. */
      overlay: z.array(CredentialFile).max(256).optional(),
      credential: CredentialRef.optional(),
      runId: Id,
    }),
    /** The call lasts as long as the process: it settles with the exit status. */
    result: z.object({ pid: z.number().int().nullable(), code: z.number().int().nullable(), signal: z.string().nullable() }),
  },
  "proc.signal": { params: z.object({ runId: Id, signal: z.enum(["SIGINT", "SIGTERM", "SIGKILL", "SIGHUP", "SIGSTOP", "SIGCONT"]) }), result: z.object({ found: z.boolean() }) },
  "pty.open": {
    params: z.object({
      ptyId: Id,
      argv: z.array(z.string()).min(1).max(256),
      cwd: RelPath,
      env: Env,
      cols: z.number().int().positive().max(1000),
      rows: z.number().int().positive().max(1000),
      /** The server console (plan10 C8): a login shell in the node's data folder, outside any workspace. */
      console: z.boolean().optional(),
    }),
    /** Like `proc.spawn`, the call lasts as long as the terminal: its output is the `out` stream. */
    result: z.object({ pid: z.number().int().nullable(), code: z.number().int().nullable(), signal: z.number().int().nullable() }),
  },
  "pty.input": { params: z.object({ ptyId: Id, data: z.string().max(1024 * 1024) }), result: z.object({ found: z.boolean() }) },
  "pty.resize": { params: z.object({ ptyId: Id, cols: z.number().int().positive().max(1000), rows: z.number().int().positive().max(1000) }), result: z.object({ found: z.boolean() }) },
  "pty.close": { params: z.object({ ptyId: Id }), result: z.object({ found: z.boolean() }) },
  // main → node: credentials
  "creds.put": { params: CredentialRef.extend({ sealed: z.string().max(64 * 1024 * 1024) }), result: z.object({}) },
  /** Whether a CLI transcript the node keeps can be resumed (plan10 C6.10); `cwd` may hold node placeholders. */
  "creds.transcript": {
    params: z.object({ subject: z.string().max(128), provider: z.string().max(64), dirName: z.string().max(128), sessionId: z.string().max(128), cwd: z.string().max(4096).optional() }),
    result: z.object({ exists: z.boolean() }),
  },
  /** Removes the transcripts of deleted sessions from every login folder the node keeps. */
  "creds.forget": { params: z.object({ sessionIds: z.array(z.string().min(16).max(128)).max(10_000) }), result: z.object({ removed: z.number().int() }) },
  "creds.drop": { params: z.object({ subject: z.string().optional() }), result: z.object({ removed: z.number().int() }) },
  // main → node: replication and backups
  /**
   * The change journal and replication (plan10 G1, `@ucch/workspace-fs`
   * `Journal`). Paths are relative to the workspace root; `roots` are the
   * workspace's top folders there, which main knows and the node does not.
   */
  "journal.scan": { params: z.object({ workspaceId: Id, roots: z.array(z.string().min(1).max(512)).max(10_000) }), result: z.object({ head: z.number().int(), files: z.number().int(), treeHash: z.string(), changed: z.number().int() }) },
  "journal.since": { params: z.object({ workspaceId: Id, seq: z.number().int().nonnegative(), limit: z.number().int().positive().max(10_000).optional() }), result: z.object({ entries: z.array(JournalEntry), head: z.number().int() }) },
  /** Streams a journaled file's bytes, while it still has that hash. */
  "journal.blob": { params: z.object({ workspaceId: Id, path: z.string().min(1).max(4096), sha256: z.string().regex(/^[0-9a-f]{64}$/) }), result: z.object({ size: z.number() }) },
  /** The entries, with each `put`'s bytes in order as the call's upload. */
  "journal.apply": { params: z.object({ workspaceId: Id, entries: z.array(JournalEntry).max(10_000) }), result: z.object({ seq: z.number().int(), treeHash: z.string() }) },
  "journal.tree": { params: z.object({ workspaceId: Id, roots: z.array(z.string().min(1).max(512)).max(10_000).optional() }), result: z.object({ treeHash: z.string(), files: z.number().int(), head: z.number().int() }) },
  /** This node's role and generation for a workspace, from main. */
  "journal.promote": { params: z.object({ workspaceId: Id, generation: z.number().int(), role: z.enum(["primary", "secondary"]) }), result: z.object({}) },
  /** Deletes this node's copy and journal. Refused while the node is the workspace's primary. */
  "journal.drop": { params: z.object({ workspaceId: Id, roots: z.array(z.string().min(1).max(512)).max(10_000) }), result: z.object({ removed: z.number().int() }) },
  /**
   * Backups another server asked this node to keep (plan10 H4), in its
   * `backups/<workspaceId>/`: `put` takes the file as its upload, `get`
   * streams it back.
   */
  "backup.put": { params: z.object({ workspaceId: Id, name: BackupFileName }), result: z.object({ size: z.number(), sha256: z.string() }) },
  "backup.get": { params: z.object({ workspaceId: Id, name: BackupFileName }), result: z.object({ size: z.number() }) },
  "backup.rm": { params: z.object({ workspaceId: Id, name: BackupFileName }), result: z.object({ removed: z.boolean() }) },
  // main → node: the node itself
  "node.info": { params: z.object({}), result: z.object({ os: z.string(), release: z.string(), arch: z.string(), cpus: z.number(), memTotal: z.number(), uptime: z.number(), version: z.string(), docker: z.string().nullable() }) },
  "node.update": { params: z.object({}), result: z.object({ started: z.boolean(), command: z.string() }) },
  "node.restart": { params: z.object({}), result: z.object({}) },
  // node → main
  /**
   * One connection to main's scheduler socket, relayed byte for byte: the
   * call's `in` stream is what the bridge wrote, `out` is main's answer, and
   * the call lasts as long as the connection -- which, there, is the lease.
   */
  /**
   * One connection to a dev server on the node, both ways, for a preview.
   * `host` is the project's own loopback address; the node connects only to
   * a listener that is the project's. `probe`: only whether there is one.
   */
  "tcp.connect": {
    params: z.object({ projectId: z.string().uuid(), host: z.string().regex(/^127(\.\d{1,3}){3}$/), port: z.number().int().min(1).max(65535), probe: z.boolean().optional() }).strict(),
    result: z.object({ open: z.boolean() }),
  },
  /** node → main: one connection to the shared development database server. The node names an engine, never an address. */
  "devdb.connect": { params: z.object({ engine: z.enum(["postgresql", "mysql"]) }).strict(), result: z.object({}) },
  "bridge.connect": { params: z.object({}), result: z.object({}) },
  "creds.writeback": { params: CredentialRef.extend({ sealed: z.string().max(64 * 1024 * 1024) }), result: z.object({ accepted: z.boolean(), version: z.number().int() }) },
  "device.account": {
    params: z.object({ defaultsOnly: z.boolean().optional() }),
    result: z.object({
      defaults: z.object({
        owner: z.string(), harness: z.string(), model: z.string(),
        appearance: z.object({ sidebarMode: z.string() }),
        git: z.object({ name: z.string(), email: z.string().nullable() }),
        github: z.object({ linked: z.boolean(), login: z.string().nullable() }),
        workspaceId: z.string().nullable(),
      }),
      credentials: z.array(CredentialRef.extend({ sealed: z.string() })),
    }),
  },
  "creds.lease": { params: z.object({ subject: z.string(), provider: z.string(), dirName: z.string() }), result: z.object({ granted: z.boolean(), until: z.number().int(), version: z.number().int() }) },
  // A personal device's Native usage roll-ups and project stubs (plan14 §4).
  "usage.upload": { params: z.object({ rows: z.array(DeviceUsageRow).max(5000) }), result: z.object({ stored: z.number().int() }) },
  "projects.stub": { params: NativeProjectStub, result: z.object({ ok: z.boolean() }) },
  "projects.unstub": { params: z.object({ projectId: z.string().uuid() }), result: z.object({ ok: z.boolean() }) },
  /**
   * Sync mode (plan14 §3), a personal device holding a clone of a `sync`
   * project. The device runs the sync round (`@ucch/sync` `syncOnce`) with
   * main as the remote side: it reads main's index, moves bytes as
   * content-addressed chunks through main's chunk store, and writes main's
   * files by manifest. Main refuses a write whose vector does not dominate
   * what main has now (`stale`), so a round that raced a change is redone.
   */
  "sync.index": { params: z.object({ projectId: z.string().uuid() }), result: z.object({ files: z.array(SyncFileVersion) }) },
  "sync.read": { params: z.object({ projectId: z.string().uuid(), path: SyncPath }), result: z.object({ manifest: SyncManifest.nullable() }) },
  "sync.write": { params: z.object({ projectId: z.string().uuid(), path: SyncPath, version: SyncFileVersion.omit({ path: true }), manifest: SyncManifest.nullable() }), result: z.object({ ok: z.boolean(), reason: z.string().nullable() }) },
  "sync.record": { params: z.object({ projectId: z.string().uuid(), path: SyncPath, vector: SyncVector }), result: z.object({ ok: z.boolean() }) },
  /** The end of a round: main refreshes git's index if `.git` changed and lists the conflicts the round filed. */
  "sync.done": {
    params: z.object({ projectId: z.string().uuid(), changed: z.array(SyncPath).max(100_000), conflicts: z.array(z.object({ path: SyncPath, conflictPath: SyncPath, nodeId: z.string().max(200), sha256: Sha256 })).max(10_000) }),
    result: z.object({ ok: z.boolean() }),
  },
  "sync.chunks.missing": { params: z.object({ sha256: z.array(Sha256).max(10_000) }), result: z.object({ missing: z.array(Sha256) }) },
  /** One piece, base64. Pieces are at most 4 MiB. */
  "sync.chunk.put": { params: z.object({ sha256: Sha256, data: z.string().max(6 * 1024 * 1024) }), result: z.object({ ok: z.boolean() }) },
  "sync.chunk.get": { params: z.object({ sha256: Sha256 }), result: z.object({ data: z.string().nullable() }) },
  /** The runner lease of a session: take it, keep it (every 10 s), or hand it back to main. */
  "sync.lease": {
    params: z.object({ threadId: z.string().uuid(), op: z.enum(["acquire", "renew", "release"]), epoch: z.number().int().nonnegative().optional() }),
    result: SyncLeaseResult,
  },
  /** The lease holder starts or ends a turn: the boundary where a waiting handover happens. */
  "sync.turn": { params: z.object({ threadId: z.string().uuid(), epoch: z.number().int().nonnegative(), turnId: z.string().min(1).max(200), phase: z.enum(["started", "ended"]) }), result: SyncLeaseResult },
  /** The device outbox, uploaded on reconnect; idempotent by `(origin, localSeq)`. */
  "sync.upload": {
    params: z.object({ events: z.array(SyncOutboxEvent).max(1000) }),
    result: z.object({ verdicts: z.array(z.object({ localSeq: z.number().int(), status: z.enum(["accepted", "duplicate", "branch"]), seq: z.number().int(), branchTurnId: z.string().nullable() })) }),
  },
  /** The Sync projects this device holds a clone of, where, and the sessions whose lease it holds: what its sync loop works on. */
  "sync.projects": {
    params: z.object({}),
    result: z.object({
      projects: z.array(z.object({ projectId: z.string().uuid(), localPath: z.string().min(1).max(4096), threads: z.array(z.object({ threadId: z.string().uuid(), epoch: z.number().int().nonnegative(), takenSeq: z.number().int().nonnegative() })) })),
    }),
  },
  /** Messages for a session after `afterSeq`, in seq order: what a runner that was away picks up. */
  "sync.queue": {
    params: z.object({ threadId: z.string().uuid(), afterSeq: z.number().int().nonnegative() }),
    result: z.object({ messages: z.array(z.object({ seq: z.number().int(), text: z.string(), event: z.unknown() })) }),
  },
} as const;

export type NodeMethod = keyof typeof NODE_METHODS;
export type NodeParams<M extends NodeMethod> = z.input<(typeof NODE_METHODS)[M]["params"]>;
export type NodeResult<M extends NodeMethod> = z.infer<(typeof NODE_METHODS)[M]["result"]>;

/** The `sync.*` methods a personal device calls on main (plan14 §3). */
export const SYNC_METHODS = ["sync.index", "sync.read", "sync.write", "sync.record", "sync.done", "sync.chunks.missing", "sync.chunk.put", "sync.chunk.get", "sync.lease", "sync.turn", "sync.upload", "sync.queue", "sync.projects"] as const satisfies readonly NodeMethod[];

/** Where a worker offers main's development databases to the projects on it (loopback only). */
export const NODE_DEV_DB_PORTS = { postgresql: 55432, mysql: 53306 } as const;

/** Methods a node calls on main. */
export const NODE_TO_MAIN: readonly NodeMethod[] = ["device.account", "bridge.connect", "devdb.connect", "creds.writeback", "creds.lease", "usage.upload", "projects.stub", "projects.unstub", ...SYNC_METHODS];

/** Methods only main may call. A node calling one of them is refused. */
export const MAIN_TO_NODE = new Set<NodeMethod>(
  (Object.keys(NODE_METHODS) as NodeMethod[]).filter((m) => !NODE_TO_MAIN.includes(m)),
);

/** Methods that change workspace bytes: they must carry the workspace's `generation`. */
export const FENCED_METHODS = new Set<NodeMethod>(["fs.write", "fs.mkdir", "fs.rm", "fs.rename", "fs.copy", "fs.chmod", "fs.utimes", "fs.link", "journal.apply"]);

export function isNodeMethod(name: string): name is NodeMethod {
  return Object.prototype.hasOwnProperty.call(NODE_METHODS, name);
}

/** Validates a call's params; the error message names the method. */
export function parseNodeParams<M extends NodeMethod>(method: M, params: unknown): z.infer<(typeof NODE_METHODS)[M]["params"]> {
  const parsed = NODE_METHODS[method].params.safeParse(params ?? {});
  if (!parsed.success) throw new Error(`${method}: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
  return parsed.data as z.infer<(typeof NODE_METHODS)[M]["params"]>;
}

// -- Admin-facing shapes --------------------------------------------------------

export const NodeSummary = z.object({
  id: z.string(),
  name: z.string(),
  hostname: z.string().nullable(),
  os: z.string().nullable(),
  arch: z.string().nullable(),
  status: NodeStatus,
  availability: NodeAvailability,
  labels: z.array(z.string()),
  version: z.string().nullable(),
  capacity: NodeCapacity.nullable(),
  online: z.boolean(),
  lastSeenAt: z.string().nullable(),
  workspaces: z.number().int(),
  local: z.boolean(),
  /** `personal` nodes are people's desktops: listed apart, never placement targets. */
  kind: NodeKind,
  /** A personal node's owner. */
  ownerUserId: z.string().nullable(),
});
export type NodeSummary = z.infer<typeof NodeSummary>;

export const NodeName = z.string().trim().min(1).max(64);
export const NodeLabel = z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9._-]{0,31}$/);

export const CreateJoinToken = z.object({
  name: NodeName,
  availability: NodeAvailability.default("always_on"),
  labels: z.array(NodeLabel).max(16).default([]),
});
export type CreateJoinToken = z.infer<typeof CreateJoinToken>;

export const NodeJoinRequest = z.object({
  token: z.string().min(16).max(256),
  publicKey: z.string().min(16).max(256),
  name: z.string().max(64).optional(),
  hostname: z.string().max(253),
  os: NodeOs,
  arch: z.string().max(32),
  version: z.string().max(64),
  capabilities: z.array(z.string().max(64)).max(64).default([]),
});
export type NodeJoinRequest = z.infer<typeof NodeJoinRequest>;

export const UpdateNode = z.object({
  name: NodeName.optional(),
  availability: NodeAvailability.optional(),
  labels: z.array(NodeLabel).max(16).optional(),
  directUrl: z.string().url().max(512).nullable().optional(),
});
export type UpdateNode = z.infer<typeof UpdateNode>;

/** How a workspace is placed: on one node, or mirrored across two (plan10 G). */
export const Redundancy = z.enum(["none", "mirror"]);
export type Redundancy = z.infer<typeof Redundancy>;

export const PlacementState = z.enum(["ok", "moving", "failing_over", "degraded", "offline"]);
export type PlacementState = z.infer<typeof PlacementState>;

export const ReplicaState = z.enum(["syncing", "in_sync", "stale", "failed"]);
export type ReplicaState = z.infer<typeof ReplicaState>;

export const LOCAL_NODE_ID = "local";

/**
 * `GET /api/workspaces/:id/host`: how loaded the server holding a workspace
 * is, for the gauge in the icon rail. Each reading is null where it cannot
 * be measured (a node that has not sent a heartbeat, a disk statfs refuses).
 */
export interface WorkspaceHostLoad {
  server: { id: string; name: string; local: boolean; online: boolean };
  /** CPU utilization, or 1-minute load relative to core count on older nodes. */
  cpuPercent: number | null;
  cpuCores: number | null;
  cpuEstimated: boolean;
  /** Memory in use and what the server may use (its container limit where it has one). */
  memory: { usedBytes: number; totalBytes: number } | null;
  /** The volume the workspace's projects live on. */
  disk: { usedBytes: number; totalBytes: number } | null;
  sampledAt: string | null;
  /**
   * The CPU and memory limits an admin set (Settings → Admin → Resources),
   * in percent, where the resource governor enforces them on this server;
   * absent when it is off. A bar at its limit shows the warning colour.
   */
  limits?: { cpuPercent: number; memoryPercent: number } | null;
}

// -- Personal devices (plan14 §1, D12) -----------------------------------------

/** The pairing scope of a UCCH Native sign-in: approving it registers a personal node. */
export const DEVICE_NODE_SCOPE = "device-node";

/** `POST /api/nodes/device/start`: the app asks to sign in, with the key it made. */
export const DeviceSignInRequest = z.object({
  /** base64 raw Ed25519 public key (32 bytes). */
  publicKey: z.string().min(40).max(64),
  name: z.string().trim().min(1).max(64),
  os: NodeOs,
  arch: z.string().max(32),
  hostname: z.string().max(253).optional(),
  /** "Arch Linux", "Windows 11 Pro": shown on the approval page and kept as `device_label`. */
  label: z.string().trim().max(128).optional(),
  appVersion: z.string().max(64).optional(),
  shellVersion: z.string().max(64).optional(),
});
export type DeviceSignInRequest = z.infer<typeof DeviceSignInRequest>;

export interface DeviceSignInStarted {
  /** The secret the app polls with; never shown. */
  deviceCode: string;
  /** What the person sees and approves: `XXXX-XXXX`. */
  userCode: string;
  /** `https://<main>/pair?device=<userCode>`, opened in the default browser. */
  verificationUrl: string;
  expiresAt: string;
  /** Seconds between polls. */
  interval: number;
}

/** `POST /api/nodes/device/poll`. */
export type DeviceSignInPoll =
  | { status: "pending" }
  | { status: "denied" }
  | { status: "approved"; nodeId: string; name: string; mainUrl: string; wsUrl: string; protocol: number };

/** `GET /api/nodes/device/pending?code=`: what the person is about to approve. */
export interface PendingDeviceSignIn {
  userCode: string;
  name: string;
  label: string | null;
  os: string;
  arch: string;
  hostname: string | null;
  appVersion: string | null;
  /** The address the sign-in started from. */
  ip: string | null;
  expiresAt: string;
}

/** Account → Devices: one of my personal nodes. */
export const PersonalDevice = z.object({
  id: z.string(),
  name: z.string(),
  label: z.string().nullable(),
  os: z.string().nullable(),
  arch: z.string().nullable(),
  appVersion: z.string().nullable(),
  shellVersion: z.string().nullable(),
  protocol: z.number().int().nullable(),
  /** Its protocol is older than main's: it updates before syncing. */
  outdated: z.boolean(),
  status: NodeStatus,
  online: z.boolean(),
  lastSeenAt: z.string().nullable(),
  remoteControlDefault: z.boolean(),
  createdAt: z.string(),
});
export type PersonalDevice = z.infer<typeof PersonalDevice>;

/** `PATCH /api/account/device-nodes/:id`. */
export const UpdatePersonalDevice = z
  .object({ name: NodeName, remoteControlDefault: z.boolean() })
  .partial()
  .strict();
export type UpdatePersonalDevice = z.infer<typeof UpdatePersonalDevice>;
