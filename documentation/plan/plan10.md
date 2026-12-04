# Plan 10 — UCCH Nodes: headless servers, placement, redundancy, backups and single sign-in

Written on 2026-12-04 against UCCH commit `5ef6ff1`. The goal: one UCCH web app controls every machine in the fleet. Each workspace lives on a server you choose. It can be mirrored to a second server, backed up into a portable file, and run AI agents on any server with logins made only once.

The fleet this has to serve:

| Machine | Count | Notes |
| --- | --- | --- |
| Dokploy servers | 2 | Always on, public domains, Docker + Dokploy compose apps |
| Plain Ubuntu VPS | 3 | Always on, Docker installed by the installer if missing |
| Office desktop, Linux | 1 | Sometimes off or asleep; behind office NAT |
| Office desktop, Windows | 1 | Sometimes off or asleep; behind office NAT; Docker Desktop (WSL2) |

Decisions already made:

- **One codebase, one branch.** The headless server is a new package at `apps/headless/`, and `pnpm-workspace.yaml` already globs `apps/*`. It ships as a `headless` target in the root `Dockerfile`, reusing the toolchain and agent-CLI stages but leaving out web, collab and the main Postgres. It comes with one compose file, `apps/headless/docker-compose.yml`, and a one-line installer.
- **Name.** A headless server is a **node**. The main UCCH app is **main**. Main is also a node: the built-in `local` node.
- **Nodes dial out.** Every node opens a WebSocket to main (`wss://<main>/api/nodes/ws`) and keeps it open. Office desktops behind NAT need no open ports, and main never needs SSH access to a node.
- **Identity.** Each node makes an Ed25519 keypair on first boot and signs a fresh challenge on every connect. It joins once with a one-time join token minted in Settings → Admin → Servers. The token is hashed at rest, expires after 15 minutes and follows the `PairingService` pattern.
- **Where data lives.**
  - Main's Postgres stays the catalog: users, workspaces, projects, threads, events, chat and metadata.
  - The workspace's node owns the bytes: project code and session worktrees, uploads, workspace resources, knowledge originals plus extracted text and graph blobs, the CLI session files a thread resumes from, and app databases (later, J1).
  - `notes` and Yjs documents stay on main in v1 (J2).
- **Single sign-in.** Main keeps the one authoritative `CREDS_ROOT`. A run on a node gets the needed login folder shipped to it encrypted over the channel. The node caches it encrypted with its own key and writes rotated tokens back. Logging in is still a terminal on main, done once. The harness (omp dir, MCP config, skills, agent settings) syncs the same way.
- **Redundancy is active–passive.** A redundant workspace has a primary and a secondary node.
  - The primary serves everything and streams changes to the secondary.
  - Every write is fenced by a `generation` number.
  - If the primary goes down, the secondary is promoted. If the primary runs out of room, a planned switchover moves the workspace to the secondary.
  - Main is not part of the redundancy pair; it is the controller.
- **Backups.** A `.ucchws` file is a zip of settings, knowledge, notes and resources, with no code. Secrets inside it are encrypted with a passphrase. It can be imported onto any node.
- **Windows.** The Windows desktop runs the node through Docker Desktop (WSL2) with the same compose file. A native Windows service is later work (J4).

## Current state: what the code gives us and what is missing

| Area | Today | Gap for nodes |
| --- | --- | --- |
| Agent CLIs | [`ProcessHost`](../../packages/providers/src/process.ts), whose only implementation is `HostProcessHost`, built in [index.ts](../../apps/server/src/index.ts#L480) and spawned by [run.ts](../../packages/providers/src/run.ts) with `cwd = treeFor(...)` | A `RemoteProcessHost` that runs on the node |
| Native agent loop | The [`Executor`](../../packages/agent/src/executor.ts) interface; [ssh-executor.ts](../../apps/server/src/ssh-executor.ts) already runs it on another machine | A `RemoteExecutor` over the node channel |
| Terminals | `TerminalProcess` in [terminals.ts](../../apps/server/src/terminals.ts) is a local PTY or an SSH shell | A node PTY |
| Files and git | [files.ts](../../apps/server/src/files.ts), [project-files.ts](../../apps/server/src/project-files.ts), [file-watcher.ts](../../apps/server/src/file-watcher.ts), [git.ts](../../apps/server/src/git.ts), [git-exec.ts](../../apps/server/src/git-exec.ts), [clone.ts](../../apps/server/src/clone.ts), [zip.ts](../../apps/server/src/zip.ts), [uploads.ts](../../apps/server/src/uploads.ts), [resource-stores.ts](../../apps/server/src/resource-stores.ts) and [knowledge.ts](../../apps/server/src/knowledge.ts) all call `fs` on `WORKSPACE_ROOT` directly; path rules are in [trees.ts](../../apps/server/src/trees.ts) | **No storage abstraction. This is the largest piece of work.** |
| Credentials | Login folders at `CREDS_ROOT/{subject}/{provider}` via `credsDir`, `ensureCredsDir` and `providerEnv` in [providers.ts](../../apps/server/src/providers.ts); env guards in [types.ts](../../packages/providers/src/types.ts); `agent_profiles` holds status only | Shipping, caching and write-back to nodes |
| OMP bridge | The MCP bridge talks to main over a local Unix socket (`UCCH_SCHEDULER_SOCK`, [bridge-leases.ts](../../apps/server/src/bridge-leases.ts)) | A relay socket on the node |
| Resume | [cli-session-files.ts](../../apps/server/src/cli-session-files.ts) finds a CLI's session files | Those files must live on, and replicate with, the workspace's node |
| Pairing | [pairing.ts](../../apps/server/src/connect/pairing.ts) has one-time hashed tokens; [audit.ts](../../apps/server/src/audit.ts); encrypted `server_settings` jsonb via [crypto.ts](../../apps/server/src/crypto.ts) | Machine identity (keypair), not a browser session |
| Data model | [`workspaces`](../../packages/db/src/schema.ts#L176) has no host column; `ssh_hosts` is the closest model of a machine | A `nodes` table and placement columns |
| Deploy | One multi-stage [Dockerfile](../../Dockerfile) under s6, [docker-compose.yml](../../docker-compose.yml), [ucch-backup](../../deploy/bin/ucch-backup), [deploy.md](../../deploy.md) | A headless target, a compose file and an installer |

## Architecture

```
                       ┌──────────────────────────── main (UCCH app) ───────────────────────────┐
 browser ──HTTPS/WS──▶ │ web · Fastify · WS gateway                                             │
                       │ catalog Postgres (users, workspaces, projects, threads, events, notes) │
                       │ nodes/: NodeRegistry · NodeChannel · RemoteProcessHost · RemoteExecutor│
                       │         RemoteStorage · CredentialVault · Placement · FailoverCtl       │
                       │         ReplicationRelay · BackupService                                │
                       │ local node (LocalStorage, HostProcessHost) — existing workspaces       │
                       └───────▲──────────────────────▲──────────────────────▲──────────────────┘
                     WSS (node dials out, Ed25519 challenge, multiplexed RPC + streams)
                       ┌───────┴───────┐      ┌───────┴───────┐      ┌───────┴───────┐
                       │ node: vps-1   │      │ node: dokploy-2│     │ node: office-win│
                       │ rpc: fs, git, │ ◀──▶ │  …            │      │ (intermittent)│
                       │ proc, pty     │ repl │               │      │               │
                       │ bridge relay  │(relay│               │      │               │
                       │ creds cache   │ or   │               │      │               │
                       │ journal       │direct│               │      │               │
                       │ metrics       │)     │               │      │               │
                       │ appdb (opt.)  │      │               │      │               │
                       │ /data         │      │               │      │               │
                       └───────────────┘      └───────────────┘      └───────────────┘
```

- **`packages/protocol/src/node.ts`**: the zod schemas for every frame on the node channel, shared by both sides.
- **`packages/workspace-fs/`** (new): the pure path, tree, git and zip helpers moved out of `apps/server`. Main's `LocalStorage` and the node both use it, so there is one copy of the path rules.
- **`apps/server/src/nodes/`** (new):
  - `registry.ts`: nodes in the DB, live channels, health.
  - `channel.ts`: multiplexed RPC with streams, timeouts, cancel and backpressure.
  - `routes.ts`: join, approve, install script, admin API.
  - `remote-process-host.ts`, `remote-executor.ts`, `remote-terminal.ts`.
  - `storage.ts`: the `WorkspaceStorage` interface, `LocalStorage`, `RemoteStorage` and `storageFor()`.
  - `placement.ts`, `failover.ts`, `replication.ts`.
  - `credential-vault.ts`, `harness-sync.ts`.
  - `backup.ts`, `ucchws.ts` (the format), `import.ts`.
- **`apps/headless/`** (new):
  - `src/main.ts`: boot, config, identity.
  - `src/link.ts`: dial, challenge, reconnect.
  - `src/rpc.ts`: dispatcher, allowlist, path jail.
  - `src/services/{fs,git,proc,pty,metrics,journal,backup,creds,appdb}.ts`.
  - `src/bridge-relay.ts`.
  - `Dockerfile` notes, `docker-compose.yml`, `install.sh.tmpl`, `README.md`.

## Todo list

Every item has a **Description** (what and why), a **Spec** (how) and **Done when** (the check that closes it). The IDs are stable, so later commits can cite them.

### A. Protocol and data model

- [x] **A1 — Node channel protocol.**
  - **Description:** One typed protocol for everything main and a node say to each other. Without it, every service invents its own framing.
  - **Spec:**
    - `packages/protocol/src/node.ts`, exported from the package index. Frames form a zod discriminated union on `t`:
      - `hello`: `{nodeId?, version, protocol: 1, os, arch, hostname, capabilities[]}`.
      - `challenge`: `{nonce}` from main.
      - `auth`: `{nodeId, sig}`, an Ed25519 signature over `nonce‖nodeId‖"ucch-node-v1"`.
      - `ready`: `{nodeId, settings}`.
      - `req`: `{id, method, params, generation?, deadlineMs}`.
      - `res`: `{id, ok, result?, error?{code,message}}`.
      - `stream`: `{id, seq, chunk (base64) | data, end?}`. Used for file bodies, process stdout/stderr, PTY output and replication chunks.
      - `cancel`: `{id}`.
      - `credit`: `{id, bytes}`, flow control with a 1 MiB window per stream.
      - `heartbeat`: `{at, metrics}`.
      - `event`: `{kind, payload}`. Used for file-watch changes, process exit and journal ticks.
    - `methods` is a const registry mapping each method name (`fs.read`, `fs.write`, `fs.list`, `fs.stat`, `fs.rm`, `fs.mkdir`, `fs.rename`, `fs.watch`, `git.exec`, `proc.spawn`, `proc.signal`, `pty.open`, `pty.input`, `pty.resize`, `creds.put`, `creds.drop`, `journal.*`, `backup.export`, `node.info`, `node.update`, `appdb.*`) to its params and result schemas.
    - Error codes: `ENOENT`, `EACCES`, `EJAIL`, `ESTALE_GENERATION`, `EFULL`, `ETIMEOUT`, `ECANCELLED`, `EUNSUPPORTED`.
  - **Done when:** both sides import the same schemas, and a unit test round-trips every frame and rejects unknown methods.

- [x] **A2 — Tables.**
  - **Description:** The catalog has to know which nodes exist and where each workspace lives.
  - **Spec:** in [schema.ts](../../packages/db/src/schema.ts), generated with `pnpm db:generate`.
    - `nodes`:
      - `id` (text, `local` or a uuid), `name`, `hostname`, `os` (`linux` | `windows` | `darwin`), `arch`, `publicKey` (base64 Ed25519; null for `local`).
      - `status` (`pending` | `active` | `draining` | `disabled` | `revoked`), `availability` (`always_on` | `intermittent`), `labels` (text[]).
      - `version`, `capabilities` (jsonb), `capacity` (jsonb `{diskTotal, diskFree, memTotal, memFree, cpus, load1, runs}`).
      - `directUrl` (nullable; for node-to-node replication), `lastSeenAt`, `createdBy`, `createdAt`.
    - `node_join_tokens`: `tokenHash` (sha256), `name`, `availability`, `labels`, `createdBy`, `expiresAt`, `usedAt`, `nodeId`.
    - New `workspaces` columns:
      - `primaryNodeId` (FK `nodes`, not null, default `'local'`), `secondaryNodeId` (nullable).
      - `redundancy` (`none` | `mirror`), `generation` (bigint, default 1).
      - `placementState` (`ok` | `moving` | `failing_over` | `degraded`).
    - `workspace_replicas`: `(workspaceId, nodeId)` PK, `role` (`primary` | `secondary`), `state` (`syncing` | `in_sync` | `stale` | `failed`), `journalSeq`, `lagBytes`, `lastSyncedAt`, `error`.
    - `workspace_backups`: `id`, `workspaceId`, `sourceNodeId`, `target` (`main` | `node:<id>` | `store:<resourceStoreId>`), `path`, `size`, `sha256`, `formatVersion`, `encrypted`, `trigger` (`manual` | `schedule` | `pre_move`), `createdBy`, `createdAt`, `expiresAt`.
    - `credential_sync`: `(subject, provider, dirName)` PK, `version` (bigint), `contentSha256`, `expiresAt`, `leaseNodeId`, `leaseUntil`, `updatedAt`.
    - `node_credential_cache`: `(nodeId, subject, provider, dirName)` PK, `version`, `syncedAt`.
    - `knowledge_documents`: add `storageNodeId` and `blobKey`. `text` and `graph` become nullable for remote docs (see F1).
  - **Done when:** the migration applies on a fresh database and on a copy of the live one.

- [x] **A3 — Backfill onto `local`.**
  - **Description:** Existing installs must keep working with no nodes added.
  - **Spec:** The migration inserts `nodes{id:'local', status:'active', availability:'always_on'}`, then sets `primaryNodeId='local'` on every workspace and adds a `workspace_replicas` primary row for each. `storageFor()` maps `local` to `LocalStorage` over today's `WORKSPACE_ROOT`. There is no data movement.
  - **Done when:** the full test suite passes unchanged after the migration.

### B. Headless node runtime (`apps/headless`)

- [x] **B1 — Package skeleton and config.**
  - **Description:** A small Node 22 service with no web UI.
  - **Spec:**
    - `apps/headless/package.json` (`@ucch/headless`), bundled with esbuild in the way [build.mjs](../../apps/server/build.mjs) does it, into `dist/headless.mjs`.
    - Config is read from env:
      - `UCCH_MAIN_URL` (required; `https://` unless `UCCH_ALLOW_INSECURE_MAIN=1`).
      - `UCCH_JOIN_TOKEN` (first boot only).
      - `UCCH_NODE_NAME` (default: hostname).
      - `DATA_DIR` (default `/data`).
      - `UCCH_DIRECT_URL` (optional).
      - `UCCH_MAX_RUNS` (default: cpus).
      - `UCCH_DISK_RESERVE_GB` (default 5).
    - Layout under `DATA_DIR`:
      - `identity/` (keypair, 0600).
      - `workspaces/` (the node's `WORKSPACE_ROOT`, same layout as [trees.ts](../../apps/server/src/trees.ts)).
      - `creds-cache/`, `journal/`, `backups/`, `appdb/`.
    - The node refuses to start without a mounted `/data`, the same rule as main's `ALLOW_EPHEMERAL_DATA`.
  - **Done when:** `pnpm --filter @ucch/headless build` produces a single file that starts and logs `waiting for main`.

- [x] **B2 — Identity, join and reconnect.**
  - **Description:** A node joins once and stays trusted until revoked.
  - **Spec:**
    - On first boot the node generates an Ed25519 key (`node:crypto` `generateKeyPairSync('ed25519')`).
    - If there is no `identity/node.json`, it `POST`s `/api/nodes/join` with `{token, publicKey, name, hostname, os, arch, version, capabilities}`. Main answers `{nodeId, status}`, and the node stores `nodeId`. The token is never needed again, so the installer deletes it from `.env` after the first successful join.
    - Connect: open WS `/api/nodes/ws`, send `hello`, receive `challenge`, send `auth`, receive `ready`.
    - Reconnect uses exponential backoff from 1 s up to 30 s with jitter.
    - A `revoked` close code (4401) makes the node wipe `creds-cache/` and stop retrying until it gets a new join token.
  - **Done when:** killing main's process or the network and bringing it back reconnects the node within 30 s, and a revoked node stops and wipes its credential cache.

- [x] **B3 — RPC dispatcher, allowlist and path jail.**
  - **Description:** The node does only what the protocol lists, and only inside its own data.
  - **Spec:**
    - `rpc.ts` validates every `req` against the A1 schemas and rejects unknown methods with `EUNSUPPORTED`.
    - Every path parameter is resolved under `DATA_DIR/workspaces` with `realpath`; a symlink that leads out of it gives `EJAIL`. This reuses the `projectIdOfPath` logic moved into `packages/workspace-fs`.
    - Write methods check `req.generation` against the node's stored generation for that workspace and reply `ESTALE_GENERATION` if it is lower. This is the fence for G3.
    - Concurrency limits: `UCCH_MAX_RUNS` for `proc.spawn`, and 64 concurrent fs requests.
  - **Done when:** tests show `../`, absolute paths and a symlink escape all get `EJAIL`, and a stale generation gets `ESTALE_GENERATION`.

- [x] **B4 — fs and git services, sharing code with main.**
  - **Description:** One implementation of file and git operations, so local and remote behave the same.
  - **Spec:**
    - Create `packages/workspace-fs` and move into it the pure parts of [trees.ts](../../apps/server/src/trees.ts), [git-exec.ts](../../apps/server/src/git-exec.ts) (the `execFile` wrapper and env scrubbing), [zip.ts](../../apps/server/src/zip.ts) and the tree-listing and ignore logic from [files.ts](../../apps/server/src/files.ts).
    - The node exposes `fs.*` (streamed reads and writes, list with ignore rules, stat, rm to `.trash`, rename, mkdir), `fs.watch` (chokidar, the same debounce as [file-watcher.ts](../../apps/server/src/file-watcher.ts), pushed as `event` frames), `git.exec` (an argv allowlist of `git` subcommands only, no shell, the same timeouts as today) and `fs.zip` (streamed).
  - **Done when:** the existing `files.test.ts`, `clone.test.ts` and git tests pass when run against `RemoteStorage` connected to an in-process node.

- [ ] **B5 — Process and PTY host.**
  - **Description:** Agent CLIs, commands and terminals run on the node, next to the files.
  - **Spec:**
    - `proc.spawn` takes a `SpawnSpec` shaped like [process.ts](../../packages/providers/src/process.ts) (`argv`, `cwd`, `env`, `stdin`). `cwd` must be jailed. The env is built on main and checked again on the node against `FORBIDDEN_ENV` (E5).
    - stdout and stderr go out as `stream` frames, exit as an `event`. `proc.signal` forwards signals.
    - `pty.open` uses `@lydell/node-pty`, the same as [terminals.ts](../../apps/server/src/terminals.ts), with `pty.input` and `pty.resize`.
    - Child priority follows [child-priority.ts](../../apps/server/src/child-priority.ts).
    - The node image includes the same `claude`, `codex` and `omp` CLI versions as main's image (shared Dockerfile stages).
  - **Done when:** a Claude run and a Codex run in a workspace on a node stream output to the UI exactly as a local run does.
  - **Status:** the host is done and used by every run on a node (`remote-process-host.ts`, node `proc.ts`/`pty.ts`, tested in the harness). Not ticked: no real Claude or Codex run on a node has been watched in the UI yet.

- [ ] **B6 — OMP bridge relay.**
  - **Description:** `packages/omp-bridge` reaches its scheduler over a Unix socket that only exists on main.
  - **Spec:**
    - The node listens on `DATA_DIR/run/scheduler.sock` and sets `UCCH_SCHEDULER_SOCK` to that path for spawned CLIs.
    - Each JSON line is forwarded as a `req` with method `bridge.line` carrying the `UCCH_BRIDGE_TOKEN` lease, and main's [bridge-leases.ts](../../apps/server/src/bridge-leases.ts) answers as if the line came from the local socket.
    - Bridge `spawn` requests then go through main's scheduler, which runs them on the same node.
  - **Done when:** an OMP subagent spawned from a node run appears in the UI and finishes.
  - **Status:** relay done (`apps/server/src/nodes/bridge.ts`, node `bridge-relay.ts`). `tests/nodes/bridge.test.ts` sends a spawn from a process on a node through main's real `BridgeLeases` and gets the answer, and a stale token is refused. Still unticked: no real OMP run on a node yet.

- [x] **B7 — Metrics heartbeat.**
  - **Description:** Placement and failover need live capacity data.
  - **Spec:**
    - Every 10 s the node sends `heartbeat` with: `statfs(DATA_DIR)` (total, free), `os.totalmem`/`freemem`, `os.cpus().length`, `loadavg`, the running process count, the number of `fs` requests in flight, and journal lag per workspace.
    - Main stores the latest values in `nodes.capacity` and `lastSeenAt`, at most once every 60 s, and keeps a 1-hour ring in memory for the UI sparkline.
  - **Done when:** the Servers page shows live disk, memory and load for every node.
  - **Status:** the heartbeat feeds `NodeRegistry` (a ring of recent samples) and `GET /api/admin/nodes` returns live capacity and a one-hour history, which the Servers page draws as bars and a load sparkline (`console.harness.test.ts` checks the API). Not watched in a browser in this session.

- [ ] **B8 — Version skew and self-update.**
  - **Description:** Main and nodes must speak the same protocol.
  - **Spec:**
    - `hello.protocol` must equal main's value or the connection is refused, with a clear message in the admin UI.
    - When `hello.version` differs from main's, the node shows an "Update" button. It calls `node.update`, and the node runs `docker compose pull && docker compose up -d` through a small sidecar script mounted from the compose file (`/var/run/docker.sock` is optional; without it the UI shows the manual command).
  - **Done when:** an outdated node shows the warning and updates with one click when the socket is mounted.
  - **Status:** version skew shows as **Update available** on the Servers page. **Update** runs the node's `UCCH_UPDATE_COMMAND`, or, with the opt-in updater sidecar (`install.sh --updater`: a `docker:27-cli` service with the Docker socket, `/api/nodes/dist/update.sh`), writes a trigger file the sidecar acts on. Tested at the unit level (`metrics.test.ts`). Not ticked: the sidecar has not been run against a real Docker host.

### C. Main server node layer

- [x] **C1 — `NodeRegistry` and `NodeChannel`.**
  - **Description:** Main's single place to find, call and watch nodes.
  - **Spec:**
    - `NodeChannel` wraps one WS:
      - `call(method, params, {deadlineMs, generation, signal})` returns a promise.
      - `open(method, params)` returns `{readable, writable, done}` for streams.
      - Credit-based flow control.
      - Cancel on abort.
      - Pending calls reject with `ENODE_DOWN` when the socket closes.
    - `NodeRegistry` holds `Map<nodeId, NodeChannel>`, emits `node.up`, `node.down` and `node.metrics` on the [bus](../../apps/server/src/bus.ts), and runs health: a node is `down` after 3 missed heartbeats (30 s).
    - The upgrade path in [ws.ts](../../apps/server/src/ws.ts) routes `/api/nodes/ws` to the node handler. It is never accepted under `DEV_AUTH_BYPASS` unless `NODES_DEV_INSECURE=1`.
  - **Done when:** unit tests cover call, stream, cancel, timeout, backpressure, and every pending call rejecting on disconnect.

- [x] **C2 — Join, approval and admin routes.**
  - **Description:** Adding a server is one dialog and one command.
  - **Spec:**
    - Admin-only routes (`isServerAdmin`, scope `admin`, step-up as in [step-up.ts](../../apps/server/src/step-up.ts)):
      - `POST /api/admin/nodes/join-tokens` with `{name, availability, labels}` returns `{token, expiresAt, command, compose}`. At most 5 tokens can be open.
      - `GET /api/admin/nodes`, `PATCH /api/admin/nodes/:id` (rename, labels, availability, `directUrl`).
      - `POST /api/admin/nodes/:id/drain`, `/disable`, `/revoke`, `/update`.
    - Public routes:
      - `POST /api/nodes/join` is rate-limited. It hashes the token, checks it is unused and unexpired, creates the `nodes` row as `active` (the token was minted by an admin, so no second approval is needed) and marks the token used.
      - `GET /api/nodes/install.sh?token=` (I3).
    - Every action writes [audit](../../apps/server/src/audit.ts) entries: `node.join`, `node.revoke`, `node.drain`, `node.update`, `workspace.move`, `workspace.failover`.
  - **Done when:** a token works exactly once and is useless after 15 minutes, and each action shows up in the audit log.

- [x] **C3 — `RemoteProcessHost`.**
  - **Description:** Agent CLIs run on the workspace's node.
  - **Spec:** It implements `ProcessHost` from [process.ts](../../packages/providers/src/process.ts):
    - `spawn` maps to `proc.spawn` plus streams, and exposes the same `ChildLike` surface (stdout, stderr, stdin, `on('exit')`, `kill`).
    - `run` maps to spawn and collect.
    - `wrapChild` is applied on the node side.
  - **Done when:** `packages/providers` tests pass against it with an in-process node.

- [x] **C4 — `RemoteExecutor`.**
  - **Description:** The native agent loop's tool calls (read, write, bash, grep) run on the node.
  - **Spec:** Modelled on [ssh-executor.ts](../../apps/server/src/ssh-executor.ts), implementing [executor.ts](../../packages/agent/src/executor.ts) with `fs.*` and `proc.spawn` instead of SFTP and SSH exec.
  - **Done when:** the native-loop tests in `packages/agent` pass with it.

- [x] **C5 — Node terminals.**
  - **Description:** Terminals open on the node that holds the workspace.
  - **Spec:** A new `TerminalProcess` variant `node` in [terminals.ts](../../apps/server/src/terminals.ts), backed by `pty.*`. The programs `shell` and `command` run on the node. `claude-login` and `codex-login` keep running on **main** (E1). [terminal-executor.ts](../../apps/server/src/terminal-executor.ts) works unchanged through the interface.
  - **Done when:** a workspace terminal on a node behaves like a local one, including resize and reconnect.

- [x] **C6 — `WorkspaceStorage` and moving every `fs` caller onto it.**
  - **Description:** The core refactor. Every place that touches workspace bytes goes through one interface, so a workspace can live anywhere.
  - **Spec:**
    - `interface WorkspaceStorage { read, readStream, write, writeStream, list, stat, rm, rename, mkdir, watch, git(argv, opts), zip, exists, du }`. Paths are relative to the workspace layout from `packages/workspace-fs`.
    - `LocalStorage` wraps today's code. `RemoteStorage` maps each method to a node RPC and passes the workspace `generation` on writes.
    - `storageFor(workspaceId)` resolves `primaryNodeId` and caches the answer, which is cleared on `workspace.placement.changed`.
    - Migrate one module at a time, each a sub-item with its own commit and tests:
      - [x] C6.1 [files.ts](../../apps/server/src/files.ts)
      - [x] C6.2 [project-files.ts](../../apps/server/src/project-files.ts)
      - [x] C6.3 [file-watcher.ts](../../apps/server/src/file-watcher.ts)
      - [x] C6.4 [git.ts](../../apps/server/src/git.ts) and [git-exec.ts](../../apps/server/src/git-exec.ts)
      - [x] C6.5 [clone.ts](../../apps/server/src/clone.ts)
      - [x] C6.6 [zip.ts](../../apps/server/src/zip.ts)
      - [x] C6.7 [uploads.ts](../../apps/server/src/uploads.ts)
      - [x] C6.8 [resource-stores.ts](../../apps/server/src/resource-stores.ts) (built-in disk store only; S3 stores are unchanged)
      - [x] C6.9 [knowledge.ts](../../apps/server/src/knowledge.ts) (see F1)
      - [x] C6.10 [cli-session-files.ts](../../apps/server/src/cli-session-files.ts)
      - [x] C6.11 file shares, previews and documents: [file-shares.ts](../../apps/server/src/file-shares.ts), [documents.ts](../../apps/server/src/documents.ts)
    - Add a lint test that forbids `node:fs` imports in those modules, except through `LocalStorage`.
  - **Done when:** `grep` finds no direct `fs` use on `WORKSPACE_ROOT` outside `LocalStorage`, and every existing test passes.

- [x] **C7 — Routing runs to the right node.**
  - **Description:** One function decides where a workspace's processes run.
  - **Spec:**
    - `hostFor(workspace)` returns `{processHost, executor, storage, nodeId}`.
    - Replace the single `new HostProcessHost(...)` at [index.ts:480](../../apps/server/src/index.ts#L480) with a resolver injected into [agent.ts](../../apps/server/src/agent.ts) (`resolved.ctx(workspace)`), the scheduler and the bridge.
    - If the node is down and the workspace has no healthy secondary, the run fails fast with `Server "<name>" is offline` instead of hanging.
  - **Done when:** two workspaces on two different nodes run agents at the same time and each one's files appear only on its own node's disk.

- [x] **C8 — Server control console.**
  - **Description:** The "control my servers" part. The admin gets a shell, system info and service actions for each node.
  - **Spec:**
    - On the Servers page, each node has a **Console** (a PTY with `cwd=/data`, shown only to admins with `exec` scope and after step-up). It runs as the container user. Host access is opt-in by mounting the host root read-only or using `nsenter`; this is documented but off by default.
    - A **System** tab shows OS, kernel, CPU, memory, disk and Docker version (`node.info`).
    - Actions: restart the node service, update (B8), drain, revoke.
  - **Done when:** an admin can open a shell on any node from the browser; a non-admin cannot, and gets a 403 from the API.
  - **Status:** `nodes/console.ts`: a single-use 60 s ticket from `POST /api/admin/nodes/:id/console` (admin, `exec` scope, fresh step-up, audited `node.console`), then a WebSocket bridged to `pty.open` with `console: true` in the node's data folder. `console.harness.test.ts` opens a shell over a real WebSocket, sends input and a resize, and checks that a non-admin gets 403 and a ticket works once. The Servers page's Console tab uses it.

### D. Placement

- [x] **D1 — Placement policy.**
  - **Description:** Suggest the best server, and know when one is too full.
  - **Spec:** `placement.ts` is a pure function `rank(nodes, need) → [{nodeId, score, reasons[], blocked?}]`.
    - **Blocked** if: the node is not `active`, the node is down, disk free is under max(10 %, `UCCH_DISK_RESERVE_GB`), or it is `intermittent` and the role is `secondary`.
    - **Score:** disk free (weighted 0.5), memory free (0.2), 1 − load per CPU (0.2), and a 0.1 bonus for `always_on`. Matching labels add a bonus.
    - A node is **full** when disk free is below the threshold, or memory free stays under 5 % for 5 minutes (G4 uses this).
  - **Done when:** table-driven unit tests cover every rule.

- [x] **D2 — Server picker when creating a workspace.**
  - **Description:** Creating a workspace asks which server to use.
  - **Spec:**
    - [new-workspace-dialog.tsx](../../apps/web/src/components/new-workspace-dialog.tsx) gets a **Server** step: cards per node with name, status dot, disk and memory bars, and an availability badge. They are ranked by D1, with the top one preselected. An `intermittent` node shows the warning "This computer may be off; the workspace is unavailable while it is."
    - A **Redundancy** switch: when on, pick a **Backup server**. It defaults to the second-ranked node and cannot be the same as the primary.
    - [first-workspace-gate.tsx](../../apps/web/src/components/first-workspace-gate.tsx) skips the step when only `local` exists.
    - The protocol command `workspace.create` gains `{primaryNodeId, secondaryNodeId?}`. The server re-checks with D1 and refuses a blocked node.
    - All styling uses theme tokens only ([ui-color-lint.test.ts](../../apps/web/src/lib/ui-color-lint.test.ts)).
  - **Done when:** a new workspace created on `vps-1` has its project clone on vps-1's disk, and nothing for it under main's `WORKSPACE_ROOT`.

- [x] **D3 — Move a workspace to another server.**
  - **Description:** Change servers later, and the building block for G4.
  - **Spec:**
    - From Workspace settings → **Placement**, choose a target and press **Move**. The steps:
      1. Set `placementState='moving'`.
      2. Take an automatic `pre_move` backup (H1).
      3. Do a full copy via the replication stream (G1).
      4. Pause new runs and wait for active ones, up to 10 minutes; after that the user is asked to stop them.
      5. Send a final delta.
      6. Bump `generation`, swap `primaryNodeId`, set `placementState='ok'`.
      7. Remove the old copy after 24 h (configurable).
    - Progress is pushed to the UI as `workspace.placement` events.
  - **Done when:** moving a workspace with 2 projects and knowledge documents ends with identical checksums on the target and every feature working.
  - **Status:** `nodes/placement-control.ts` (`move`), `run-gate.ts` (new runs refused while moving, running ones waited for up to 10 minutes, then the move gives up), Workspace settings → **Placement**. Progress is pushed as `resource.changed` `workspace_placement`, with the step's text from the API, rather than a new event type. `tests/nodes/replication.test.ts` moves a workspace with 2 git projects, a knowledge base and resources from main to a node (identical file hashes; reads then come from the node), then to a second node, whose old copy refuses the old generation. A retired copy is removed after 24 h by a sweep on main's minute timer.

### E. Single sign-in and harness sync

- [x] **E1 — Credential vault on main.**
  - **Description:** Log in once, on main. Every node uses that login.
  - **Spec:**
    - Main's `CREDS_ROOT` stays the source of truth ([providers.ts](../../apps/server/src/providers.ts) `credsDir`).
    - After any login terminal exits, or a write-back (E2), `credential-vault.ts` computes a content hash of the login folder and bumps `credential_sync.version`. Only the files the CLI needs are included (an allowlist per provider, such as `.credentials.json` and `.claude.json` for Claude, `auth.json` and `config.toml` for Codex). Caches and logs are excluded.
    - `creds.put` sends `{subject, provider, dirName, version, files}`. Files are encrypted with an ephemeral X25519 key agreement against the node's key (convert Ed25519 or keep a separate X25519 key in the identity), using AES-256-GCM, on top of the TLS channel.
  - **Done when:** after one `claude auth login` on main, a run on a node that has never seen a login succeeds.

- [x] **E2 — Node cache, tmpfs materialising and write-back.**
  - **Description:** Fast repeat runs, no plaintext tokens at rest on nodes, and rotated tokens flow back.
  - **Spec:**
    - The node stores the encrypted bundle in `creds-cache/` keyed by `(subject, provider, dirName, version)`.
    - On `proc.spawn` with a credential reference, the node decrypts to `/run/ucch/creds/<runId>/` (tmpfs, 0700, owned by the run user) and sets `CLAUDE_CONFIG_DIR` or `CODEX_HOME` there, built by main's `providerEnv`. Runs of the same subject share one directory per node so concurrent runs see the same refreshed token.
    - When the last run using it ends, the node hashes the directory. If it changed, it sends `creds.writeback` with the changed allowlisted files, then wipes the tmpfs copy.
    - Main accepts the write-back if the incoming token's `expiresAt` (parsed per provider) is newer than the stored one, then bumps the version and pushes it to the other nodes lazily, on their next run.
    - Session transcript files are not credentials. They go with the workspace (C6.10).
  - **Done when:** a token refreshed during a long run on node A is used by the next run on node B without signing in again.

- [x] **E3 — Refresh race and recovery.**
  - **Description:** OAuth refresh tokens rotate. Two nodes refreshing at the same time can invalidate each other.
  - **Spec:**
    - **Lease:** before starting a run, the node asks main for the `(subject, provider)` refresh lease if the cached access token expires within 10 minutes. Only the lease holder starts runs with a near-expiry token; the others wait up to 30 s for its write-back, then fetch the new version.
    - **Recovery:** if a CLI exits with an auth error, the run is retried once after fetching the latest version from main. If that fails too, `agent_profiles.authStatus` is set to `expired` and the UI shows "Sign in again", which is still a single login on main.
  - **Done when:** a test that starts 5 parallel runs on 3 nodes with an expiring token completes with no `expired` status.
  - **Status:** the lease is done and tested (`tests/nodes/credentials.test.ts`; with the lease turned off the same test fails with the 401). The lease is held by main per login and handed out in `CredentialVault.ensure`; `creds.lease` answers the same for a node that asks. **Not done:** the one automatic retry after a CLI auth error. Today such a turn fails with the existing "sign in again" message.

- [x] **E4 — Harness sync.**
  - **Description:** "Use my harness on the other server": the same omp config, MCP servers, skills and agent settings everywhere.
  - **Spec:**
    - Harness sources: the `omp` creds dir, per-workspace `agentSettings` (already in the DB), harness files written by [cli-instructions.ts](../../apps/server/src/cli-instructions.ts) and [workspace-harness-settings.tsx](../../apps/web/src/components/workspace-harness-settings.tsx), and MCP config written per run.
    - Anything written into a per-run directory is generated on main and shipped with `proc.spawn` as a `files` overlay. Anything persistent uses the same versioned vault as E1, with a provider key of `harness`.
  - **Done when:** a skill or MCP server added in settings is available to the next run on every node.

- [x] **E5 — Env-guard invariants on the node.**
  - **Description:** Nodes must not weaken the stray-API-key protections.
  - **Spec:** The node imports `FORBIDDEN_ENV`, `ALLOWED_CREDENTIAL_ENV` and `forbiddenEnvFor` from [types.ts](../../packages/providers/src/types.ts) and the [omp-credentials.ts](../../packages/providers/src/omp-credentials.ts) checks. It refuses any `proc.spawn` whose env breaks them, and its own process env is scrubbed at boot.
  - **Done when:** a test that injects `ANTHROPIC_API_KEY` into a spawn is refused on the node.

### F. Knowledge and resources on the node

- [x] **F1 — Knowledge documents stored on the node.**
  - **Description:** The knowledge base lives on the workspace's server.
  - **Spec:**
    - Originals already go under `.knowledge/`, which moves to the node with C6.9.
    - Extraction runs on the node (`extract` reuses [extract.ts](../../apps/server/src/extract.ts) via the node runtime).
    - Extracted `text` and `graph` are written as blobs `.knowledge/blobs/<docId>.{txt,graph.json}`, and `knowledge_documents` keeps only metadata plus `storageNodeId` and `blobKey`.
    - Search and agent reads ([agent-knowledge.ts](../../apps/server/src/agent-knowledge.ts)) fetch blobs through storage, with an LRU cache on main (100 MB, cleared on change).
    - A one-off migration moves existing rows' text and graph to blobs on `local`.
  - **Done when:** a workspace on a node has knowledge text on that node only, and knowledge search and agent tools work.
  - **Status:** verified by `apps/server/src/nodes/knowledge-blobs.db.test.ts` against a scratch Postgres (opt-in: `UCCH_TEST_DATABASE_URL`). Extraction still runs on main, reading the original from the node through routed storage; only the text and graph are kept on the node.

- [x] **F2 — Built-in resource store per node.**
  - **Description:** Workspace file resources live with the workspace.
  - **Spec:** The built-in disk store path `.resources/{workspaceId}` resolves through `storageFor`. S3 stores in `resource_stores` are unchanged and work from any node.
  - **Done when:** uploading a resource in a node workspace writes it to that node.

- [x] **F3 — Serving files to the browser.**
  - **Description:** The browser only ever talks to main.
  - **Spec:** Downloads, previews, file shares and uploads stream through main (`readStream`/`writeStream`) with HTTP range support. Main never buffers a whole file.
  - **Done when:** a 2 GB download from a node workspace works and main's memory stays flat.
  - **Status:** `tests/nodes/resources.test.ts` streams 2 GiB from a node (peak memory growth about 80 MB for main and node together) and uploads 512 MB the same way. Project files, file shares, staged uploads, resources and knowledge originals answer `Range` with 206 and `Content-Range`. The node link there is the in-process transport, not a WebSocket.

### G. Redundancy (primary + secondary)

- [x] **G1 — Change journal and replication stream.**
  - **Description:** The secondary keeps an up-to-date copy of the primary.
  - **Spec:**
    - **Journal:** the primary keeps a per-workspace append-only journal in `journal/<workspaceId>/`. Each entry is `{seq, op: put|rm|rename|mkdir, path, size, sha256, mtime}`.
    - **Sources:** `fs.write`/`rm`/`rename` calls (exact), plus a watcher for changes made by agent processes, plus a merkle scan every 10 minutes that catches anything missed. `.git` is included because commits and uncommitted work must survive failover. Ignored: `node_modules`, build output and anything else listed in `.ucchignore` (default list in `workspace-fs`).
    - **Transport:** the secondary pulls `journal.since(seq)` and fetches file bodies by content hash in chunks. By default this goes through main's relay (`replication.ts` pipes the streams without storing them). If the secondary can reach the primary's `directUrl` it connects directly, using a short-lived token minted by main.
    - The secondary applies entries in order into a staging area, then renames them into place, and acknowledges `seq`.
    - App databases (J1) replicate separately.
  - **Done when:** after 1,000 edits and 50 commits on the primary, the secondary's tree hash matches within 60 s.
  - **Status:** `@ucch/workspace-fs` `Journal` (`journal.ts`; `journal.*` on the node, `LocalEndpoint` for main's own disk) and `ReplicationRelay` (`nodes/replication.ts`, every 15 s). Changes are found by a scan before each pull (size and mtime first, the hash when those moved), which sees file-API writes and agents' own writes alike, so there is no separate watcher. Files that change under a sync (git repacking) make the page retry after a rescan. `tests/nodes/replication.test.ts`: 1,000 edits (half through the routed API, half straight to disk) and 50 real git commits, then the trees and `git log` match, well within 60 s. Always relayed through main: a direct `directUrl` connection is not built.

- [x] **G2 — Replica state machine and UI.**
  - **Description:** You can always see whether the backup copy is safe.
  - **Spec:**
    - States in `workspace_replicas`:
      - `syncing`: the initial copy.
      - `in_sync`: lag under 60 s and under 50 MB.
      - `stale`: lag above that.
      - `failed`: an error.
    - Workspace settings → **Placement** shows primary and secondary, the state, lag, the last sync time, and the buttons **Switch over** and **Resync**.
    - A badge appears in the workspace header when the workspace is `degraded`.
  - **Done when:** stopping the secondary turns the badge `degraded`, and starting it returns to `in_sync`.
  - **Status:** states are recorded by the relay (`in_sync` while the last sync is under a minute old). The workspace is `degraded` while its secondary is offline and `ok` once it is back, shown as a badge beside the workspace's name in the sidebar and on Workspace settings → **Placement** with **Switch over** and **Resync**. Tested in `replication.test.ts` (secondary disconnected and reconnected). Lag is shown per sync; there is no live lag-in-bytes meter between syncs.

- [x] **G3 — Automatic failover with fencing.**
  - **Description:** If the primary server dies, the workspace keeps working on the secondary.
  - **Spec:** `failover.ts`, driven by `node.down` events:
    1. Wait a 30 s grace period for reconnect.
    2. If the secondary is up and its state is `in_sync` or `stale`, set `placementState='failing_over'`, bump `workspaces.generation`, send the new generation to the secondary (`journal.promote`), then swap `primaryNodeId` and `secondaryNodeId`.
    3. Runs that were active on the old primary are marked interrupted (G6).
    4. The UI gets a toast and an audit entry.
    - Every write carries `generation`, so a primary that comes back cannot write (`ESTALE_GENERATION`).
    - If the secondary is `failed` or down, there is no failover; the workspace shows "offline".
    - Manual **Switch over** uses the same path without the grace period, after draining runs as D3 does.
  - **Done when:** in the two-node e2e, `docker stop` on the primary moves the workspace to the secondary within 60 s, and the UI keeps working.
  - **Status:** `PlacementControl.failover`, run by `listen()` 30 s after a `down` event. Without an `in_sync` or `stale` secondary the workspace becomes `offline`. `replication.test.ts` drops the primary's link: the secondary is promoted with the generation bumped, routed writes go to it, and the old node then refuses the old generation. Verified in the in-process harness, not yet in the two-node Docker e2e.

- [x] **G4 — Capacity-triggered switchover.**
  - **Description:** If one server's resources are full, the workspace moves to the other.
  - **Spec:**
    - When D1 marks the primary **full** for 5 minutes and the secondary is not full, run a planned switchover (drain, final sync, promote).
    - If both are full, block new runs and uploads in that workspace with "Both servers are out of space", alert admins (toast plus email if Resend is set), and keep serving reads.
    - Hysteresis: a workspace does not switch back until the old primary has 2× the threshold free.
  - **Done when:** filling the primary's disk past the threshold (a test fills a loop device or uses a fake `statfs`) switches the workspace and the UI says why.
  - **Status:** `PlacementControl.checkCapacity` (main's minute timer) uses D1's `isFull`. Full for 5 minutes leads to a planned switchover, whose progress line says why. With both full, new runs are held (`RunGate`) and the owner's activity gets the reason; uploads are not blocked. Hysteresis: not back to the server it left until that one has twice the threshold free. Tested with a fake `isFull` in `replication.test.ts`.

- [x] **G5 — Returning node: demotion and conflict quarantine.**
  - **Description:** A node that comes back after failover must not overwrite newer data.
  - **Spec:**
    - On reconnect, main tells the node its role and generation for each workspace.
    - An old primary with journal entries newer than the last `seq` the secondary acknowledged moves those files to `.ucch-conflicts/<timestamp>/` in the new primary (via replication), so nothing is silently lost. It then wipes its copy and resyncs as the secondary.
    - The UI lists conflict folders under Placement with **Discard** or **Open**.
  - **Done when:** an e2e test that edits on the old primary during a network split ends with those edits in `.ucch-conflicts/` and both replicas identical.
  - **Status:** `PlacementControl.demote`, run when the old primary reconnects. Main's `ready` already sends it the secondary role and the new generation. Its journal entries after the secondary's last acknowledged sequence are written into the new primary under `<project>/.ucch-conflicts/<time>/`, then its copy is dropped and refilled. Placement lists the folders, with **Discard** (Open is the file tree). Tested in `replication.test.ts`: a file written on the old primary during the split ends up in `.ucch-conflicts/` on the new one, and both copies match afterwards.

- [ ] **G6 — Interrupted runs and resume.**
  - **Description:** A run cut off by failover can be continued.
  - **Spec:**
    - Threads with `inflight` on the failed node get an `interrupted` event, "Server <name> went offline; continue on <new>".
    - CLI session files replicate with the workspace (C6.10), so **Continue** resumes with `providerSessionId` on the new node. If the session file did not make it, it falls back to a new session with the thread transcript as context.
  - **Done when:** after failover, pressing Continue resumes the conversation on the new node.
  - **Status:** on a node `down`, main notes the threads with a turn in flight in that server's workspaces. After a failover it schedules their continue through the existing restart-resume path (`scheduleContinue(…, "restart")`), which resumes the same CLI session on the new primary. Not ticked: not exercised with a real agent run, and the message is the restart one rather than "Server X went offline".

### H. Backup and restore (`.ucchws`)

- [x] **H1 — Exporter.**
  - **Description:** A workspace backup that holds settings and resources, never code.
  - **Spec:** `ucchws.ts` defines format version 1, a zip with:
    - `manifest.json`: `{format:"ucchws", formatVersion:1, exportedAt, ucchVersion, sourceNode, workspace:{id, slug, name}, counts, files:[{path, size, sha256}]}`.
    - `workspace.json`: name, slug, logo, kind, `credentialPolicy`, `agentSettings`, `redundancy`, members by **email** with role and flags, and knowledge bases.
    - `projects.json`: per project `{name, repoUrl, defaultBranch, sessionBranches, stack, previewPort, previewStaticDir, publicSlug, publicEnabled, taskAgent*, requiredContext, ompTrusted, gitAccount (label only)}`. No code, worktrees or uploads of code.
    - `knowledge/`: per base, `documents.json` (metadata) plus originals and `blobs/`.
    - `notes/`: `notes.json`, links and tags, and Yjs state as binary.
    - `resources/`: the built-in store's files. S3 stores are exported as config only.
    - `profiles.json`: `agent_profiles` metadata (label, provider, context). Never tokens.
    - `secrets.enc`: project `secrets`, `env-vault` entries, `ssh_hosts`, `database_connections`, `model_keys` and the workspace OpenRouter key, decrypted on main and encrypted again (H2). It is left out when no passphrase is given, and the manifest says so.
    - The node builds the file-heavy parts (knowledge, resources) as a stream. Main adds the DB parts and writes to the target.
  - **Done when:** an exported file opens with any zip tool, holds no file from a project checkout, and `manifest.files` checksums verify.
  - **Status:** `apps/server/src/backup/` (`ucchws.ts` writer and reader, `export.ts`, `source.ts`). `tests/nodes/backup.test.ts` opens the file with Python's `zipfile`, checks every `manifest.files` checksum, and finds nothing from the project checkout it placed beside the data. **Deviation:** no `backup.export` node RPC. Main reads knowledge and resources through routed storage as streams, so the node still sends only bytes and main never holds a whole file. The env vault (`.agent/env.val`) travels with the repository, and `model_keys` are per account, so neither goes in `secrets.enc`.

- [x] **H2 — Passphrase encryption.**
  - **Description:** A backup file can be stored anywhere without leaking secrets.
  - **Spec:** `secrets.enc` is `{v:1, kdf:"scrypt", N:2^17, r:8, p:1, salt, iv, ct, tag}` with AES-256-GCM. The passphrase is never stored. Scheduled backups use a per-workspace backup passphrase saved encrypted under `SECRET_KEY`, which can be shown once and rotated.
  - **Done when:** import with a wrong passphrase fails cleanly, and import without one restores everything except secrets, listing what was skipped.
  - **Status:** `sealSecrets`/`openSecrets` in `ucchws.ts`, plus `workspaces.backup_passphrase_encrypted` (migration 0068), made and shown once by `POST /api/workspaces/:id/backups/passphrase`. Tested: a wrong passphrase throws before anything is created, and an import without one lists what was skipped.

- [x] **H3 — Importer.**
  - **Description:** Bring a workspace back after an emergency, onto any server.
  - **Spec:**
    - `POST /api/workspaces/import` (multipart, streamed) with `{file, targetNodeId, secondaryNodeId?, passphrase?, nameOverride?}`.
    - Steps:
      1. Validate the manifest and checksums.
      2. Create the workspace and projects with **new IDs**, remapping every reference: knowledge bases, documents, notes and links, file shares.
      3. Match members by email; anyone without an account gets a pending invite.
      4. Write knowledge and resources to the target node.
      5. Queue a re-clone of each project from `repoUrl` (git accounts must be re-linked if the label is missing; the UI shows a checklist).
      6. Restore secrets when a passphrase was given.
    - The import is idempotent per `manifest.exportedAt` and `workspace.id`; importing the same file twice asks to replace or keep both.
  - **Done when:** a workspace exported from `vps-1` and imported onto `dokploy-2` on a different main install has the same settings, knowledge, notes and resources, and its projects re-cloned.
  - **Status:** `import.ts` and `sink.ts`; `POST /api/workspaces/import` streams the body (`application/x-ucchws`, passphrase in `x-backup-passphrase`) rather than multipart. Same-file detection asks to replace or keep both (`DUPLICATE_IMPORT`). `apps/server/src/backup/backup.db.test.ts` (opt-in Postgres) imports a workspace onto another node and finds settings, members, project, secrets, knowledge, notes with links, tags and Yjs state, and resources, all under new ids. Projects are created through `project.create` with their `repoUrl`, which clones; the test stands in for the engine there. File shares are not carried (they point into checkouts).

- [x] **H4 — Schedules, targets and retention.**
  - **Description:** Backups happen without thinking about them.
  - **Spec:**
    - In Workspace settings → **Backups**: a schedule (off, daily or weekly, plus a time), a target (main's `/data/backups`, another node, or an S3 `resource_stores` entry) and retention (keep the last N, default 7).
    - Runs on main's scheduler and records `workspace_backups`. A failure alerts the workspace owner.
    - The backup is never stored only on the node it came from, and the UI refuses that choice.
  - **Done when:** a daily schedule produces backups on the chosen target and prunes old ones.
  - **Status:** `service.ts` (`BackupService`: targets main `/data/workspace-backups`, `node:<id>` via new `backup.put|get|rm` node RPCs, or an S3 store; retention of scheduled backups; a minute tick) and `records.ts`. Main's folder is `/data/workspace-backups`, owned by `node`: `/data/backups` is root's, for `ucch-backup`. A failed scheduled backup is written to the owner's activity log, once per slot. Tested in `tests/nodes/backup.test.ts` (a node target, the own-node refusal, four days of a daily schedule keeping 2) and in Postgres.

- [x] **H5 — UI and CLI.**
  - **Description:** Backup and restore by hand, from the browser or a shell.
  - **Spec:**
    - **Backup now** and **Download** buttons, a list of past backups, and an **Import workspace** entry in [workspace-list.tsx](../../apps/web/src/components/workspace-list.tsx) and the workspace switcher.
    - `deploy/bin/ucch-workspace-export <slug> [--passphrase-file]` and `ucch-workspace-import <file> --node <id>` call the same services. They are documented beside [ucch-backup](../../deploy/bin/ucch-backup), which stays the whole-server backup.
  - **Done when:** both paths produce and accept the same file.
  - **Status:** Workspace settings → **Backups** (`workspace-backups-settings.tsx`), and **Import from a backup file** in the New workspace dialog, which the switcher, quick menu and first-workspace gate all open. `deploy/bin/ucch-workspace-export` and `ucch-workspace-import` call the running server over loopback with a token in `BACKUP_DIR/.cli-token` (`backup/cli.ts`). `apps/server/src/backup/cli.harness.test.ts` runs both scripts: the browser's route imports the script's file, and the script imports the file a browser backup made, from a path and from stdin.

### I. Install and operations

- [x] **I1 — `headless` Docker target.**
  - **Description:** One image for every node.
  - **Spec:**
    - Add `FROM toolchain AS headless` to the root [Dockerfile](../../Dockerfile). It reuses `deps`, the bundled CLIs (claude, codex, omp, codebase-memory-mcp) and git, but leaves out the web build, collab, Postgres, MySQL and cloudflared.
    - The entrypoint is `node /app/headless.mjs` under tini (no s6 needed). It runs as the non-root user `ucch` with `/data` owned by it.
    - Images are multi-arch (amd64 and arm64; arm64 without the heavy toolchain, matching the current note). They are published by CI to the same registry as main as `ucch-headless:<version>`, and buildable locally with `docker build --target headless`.
  - **Done when:** `docker build --target headless .` works and the image is under 60 % of the main image's size.
  - **Status:** the Dockerfile now has `agent-base` (the agent CLIs, OMP, codebase-memory-mcp, language servers and debug adapters, git and build tools), which both `toolchain` (main's document and database tools on top) and `headless` build on. `docker build --target headless .` makes a 2.26 GB image against 5.02 GB for `app`, 45 %. It runs as `node` (uid 1000), not `ucch`; tini comes from compose's `init: true`. CI (`image.yml`) pushes `ghcr.io/<owner>/ucch-headless:<sha>` and `:main`. The full target is amd64 only, like main's: OMP and codebase-memory-mcp are x64 downloads. On arm64, `install.sh` builds the light `apps/headless/Dockerfile.node` (Node and the npm CLIs only).

- [ ] **I2 — Compose file.**
  - **Description:** The "one compose file" option.
  - **Spec:** `apps/headless/docker-compose.yml`:
    ```yaml
    services:
      node:
        image: ${UCCH_HEADLESS_IMAGE:-ghcr.io/<owner>/ucch-headless:latest}
        restart: unless-stopped
        environment:
          UCCH_MAIN_URL: ${UCCH_MAIN_URL:?set UCCH_MAIN_URL}
          UCCH_JOIN_TOKEN: ${UCCH_JOIN_TOKEN:-}
          UCCH_NODE_NAME: ${UCCH_NODE_NAME:-}
          UCCH_DIRECT_URL: ${UCCH_DIRECT_URL:-}
        volumes:
          - ucch-node-data:/data
        tmpfs:
          - /run/ucch:mode=0700,size=64m
      appdb:            # J1, optional
        profiles: ["appdb"]
        image: postgres:17
        restart: unless-stopped
        volumes: [ucch-node-appdb:/var/lib/postgresql/data]
    volumes:
      ucch-node-data:
      ucch-node-appdb:
    ```
    - No ports are published by default. `UCCH_DIRECT_URL` needs an opt-in port mapping, which is documented.
  - **Done when:** `UCCH_MAIN_URL=… UCCH_JOIN_TOKEN=… docker compose -f apps/headless/docker-compose.yml up -d` makes a node appear on the Servers page.
  - **Status:** `apps/headless/docker-compose.yml` as specified, plus `init: true` and a build section for the repository's `headless` target. Not ticked: not run against a live main in this session (the in-process harness covers the join itself).

- [ ] **I3 — One-command installer.**
  - **Description:** The "one command" option for plain VPSs and the Linux desktop.
  - **Spec:**
    - The add-server dialog shows: `curl -fsSL https://<main>/api/nodes/install.sh?token=<token> | sh`.
    - The script is templated from `apps/headless/install.sh.tmpl` with `UCCH_MAIN_URL` and the token filled in. It:
      1. Checks for root or sudo.
      2. Installs Docker with the official convenience script if it is missing, asking first unless `-y` is given.
      3. Writes `/opt/ucch-node/{docker-compose.yml,.env}` with mode 0600.
      4. Runs `docker compose up -d`.
      5. Waits for the join to succeed, then removes the token from `.env`.
    - It is safe to re-run (it updates the image and keeps `/data`). `--uninstall` stops the node and keeps or removes data, asking each time.
    - A PowerShell variant `install.ps1` for Windows checks for Docker Desktop and does the same in `%ProgramData%\ucch-node`.
  - **Done when:** on a blank Ubuntu 24.04 VPS, the single command ends with the node `active` in the UI.
  - **Status:** `/api/nodes/install.sh` (templated in `nodes/install.ts`): root or sudo, Docker install after asking (`-y`), `/opt/ucch-node` with `.env` mode 0600, build or pull, then wait for the join and clear the token. Re-runnable; `--uninstall`, `--updater`. Not ticked: not run on a blank Ubuntu 24.04 VPS.

- [ ] **I4 — Dokploy.**
  - **Description:** Both Dokploy servers run the node as a Dokploy Compose app.
  - **Spec:** Document in `documentation/nodes.md`: in Dokploy, create a **Compose** service from this repo with compose path `apps/headless/docker-compose.yml`, set `UCCH_MAIN_URL` and `UCCH_JOIN_TOKEN` in Environment, deploy, then clear the token. The add-server dialog has a **Dokploy** tab with these exact steps and the values to paste.
  - **Done when:** both Dokploy servers join by following only the dialog.
  - **Status:** the Add server dialog's **Dokploy** tab gives the steps with the values filled in, and `documentation/nodes.md` repeats them. Not ticked: no Dokploy server has joined by following them yet.

- [ ] **I5 — Office desktops.**
  - **Description:** The Windows and Linux desktops join as `intermittent` nodes.
  - **Spec:**
    - **Windows:** Docker Desktop with the WSL2 backend, `install.ps1` or the compose file, and Docker Desktop's "start on login" setting. Note in the docs that the node is off while the PC sleeps, which is why `intermittent` is the default and cannot be a redundancy secondary (D1).
    - **Linux desktop:** the same as I3.
    - Both: the dialog's OS tabs show the right command.
  - **Done when:** both desktops appear, go `down` when asleep, and come back `active` on wake with no action needed.
  - **Status:** `/api/nodes/install.ps1` for Windows with Docker Desktop, and the dialog's Windows tab; `intermittent` is the default suggested for desktops, and D1 never makes one a secondary. Not ticked: needs the office desktops.

- [x] **I6 — Settings → Admin → Servers page.**
  - **Description:** One place to see and manage every server.
  - **Spec:**
    - A new `admin-servers-settings.tsx`, next to [admin-connect-settings.tsx](../../apps/web/src/components/admin-connect-settings.tsx). It has:
      - a table of nodes (name, status, availability, version, disk/memory/load bars with a 1 h sparkline, workspace count, last seen);
      - an **Add server** dialog with tabs **One command**, **Docker Compose**, **Dokploy** and **Windows**, plus a token countdown;
      - per-node pages with System, Console (C8), Workspaces and Actions.
    - Theme tokens only.
  - **Done when:** every action in C2 and C8 can be done from this page, and `ui-color-lint.test.ts` passes.
  - **Status:** `admin-servers-settings.tsx`: the table, the Add server dialog with the four tabs and a countdown, and per-server System, Console, Workspaces and Actions (rename, labels, update, restart, drain, enable, disable, revoke). Theme tokens only; `ui-color-lint.test.ts` passes.

- [x] **I7 — Documentation.**
  - **Description:** Operators can set up nodes without reading code.
  - **Spec:** A new `documentation/nodes.md` covering concepts, install per platform, placement, redundancy and failover behaviour, backups and restore, single sign-in, security and troubleshooting. Add a short "Adding servers" section to [deploy.md](../../deploy.md) and update [architecture.md](../architecture.md).
  - **Done when:** a fresh reader can add a VPS node and restore a backup by following only the docs.
  - **Status:** `documentation/nodes.md` (concepts, install per platform, settings, managing servers, updates, placement, moving, the second copy and failover, backups and restore from the browser and the shell, sign-in, security, limitations, troubleshooting), an **Adding servers** section in `deploy.md`, and §8.4 in `architecture.md`.

### J. Later (not in this plan's delivery)

- [ ] **J1 — App databases on the node.** Workspaces' apps get their own Postgres or MySQL on the workspace's node: the `appdb` compose profile, a `node_databases` table, and `appdb.create|drop|dump|restore` RPCs reusing [db-manager](../../apps/server/src/db-manager). Redundancy uses Postgres streaming replication to the secondary's `appdb`. Backups include an optional `pg_dump` when the user opts in. That is data rather than code, so it is off by default.
- [ ] **J2 — Notes and Yjs on the node.** Move `notes` and `note_ydocs` to the workspace node with a collab relay.
- [ ] **J3 — Active–active.** Both nodes serve runs, with per-project primaries.
- [ ] **J4 — Native Windows service.** A node without Docker, as an MSI with a Windows service.
- [ ] **J5 — Node-to-node direct mesh.** Automatic NAT traversal, for example over the Connect tunnel, once Remote access is enabled again.

## Security

- A node never receives `SECRET_KEY`. Secrets are decrypted on main and sent only for the run that needs them, inside the spawn env or files overlay. They are never stored on the node except in the encrypted credential cache, which is keyed to the node's identity.
- Node identity is an Ed25519 key with a fresh challenge on every connect. Join tokens are single-use, hashed and expire after 15 minutes.
- Revoking a node closes its socket with 4401, refuses its key from then on, and the node wipes its credential cache. The key never becomes valid again; it must re-join with a new token.
- Main must be `https://`. The `UCCH_ALLOW_INSECURE_MAIN` override exists for a trusted LAN and shows a red warning on the Servers page.
- Every RPC is allowlisted and schema-checked, every path is jailed (B3), and `git.exec` takes argv only, with no shell.
- Console access (C8) needs `admin` plus `exec` scope plus step-up and is audited with the node id.
- Every placement change, failover, credential write-back and backup or import is written to the audit log.

## Known limitations (go into `documentation/nodes.md`)

- A run in progress during a failover is interrupted. It can be continued (G6) but not seamlessly migrated.
- Replication is asynchronous. A failover can lose up to about 60 s of edits, which is the G2 `in_sync` bound.
- Two nodes refreshing the same OAuth token at the same moment is reduced by E3 but not impossible. The fallback is "Sign in again" once on main.
- Remote access (UCCH Connect) is currently hidden (commit `5ef6ff1`). Nodes need main reachable at a URL they can dial, such as main's Dokploy domain.
- An `intermittent` node's workspaces are unavailable while that computer is off, unless they have an always-on secondary.

## Implementation notes

- **Order inside C6:** migrate the read paths first (list, read, stat), then writes, then the watcher, then git. Keep `LocalStorage` as a thin wrapper so `local` behaviour and performance do not change.
- **Testing harness:** add `tests/nodes/harness.ts`. It starts main with an in-memory channel pair, plus N in-process `apps/headless` instances with temporary `DATA_DIR`s, so most C, E, F and G tests run without Docker.
- **Avoid unqualified columns** in any new correlated Drizzle `sql` (see the project memory on this). `tsx watch` applies migrations mid-edit, so generate migrations last.
- **Run a single spec** with `pnpm vitest run <path>`, not `pnpm test -- <path>`.
- **Keep protocol `1`** until the first release with nodes. Additive changes after that bump only a `capabilities` flag.

## Delivery and verification

**Delivery order:**

1. A1–A3.
2. B1–B3 and C1–C2: a node joins and is listed.
3. B4, B5, C3–C7 (C6 one module at a time): a workspace works fully on a node.
4. D1–D2: the picker.
5. E1–E5: single sign-in.
6. F1–F3.
7. I1–I7: installers and docs; ship to the 7 machines.
8. H1–H5: backups.
9. B6–B8, C8, D3.
10. G1–G6: redundancy, last, because it depends on D3 and H1.

**Verification:**

- **Unit:** protocol round-trips (A1), placement rules (D1), the replica state machine and fencing (G2, G3), `.ucchws` export → import round-trip with checksum and ID-remap assertions (H1, H3), the env guard on the node (E5).
- **Integration (in-process harness):** the existing file, git, clone and agent suites run against `RemoteStorage`, `RemoteProcessHost` and `RemoteExecutor`; credential ship, write-back and lease with parallel runs (E1–E3).
- **Two-node Docker e2e** (`tests/e2e/nodes.compose.yml`: main plus `node-a` plus `node-b`):
  1. Join both with tokens.
  2. Create a workspace on A with redundancy on B.
  3. Clone a repo and run an agent turn.
  4. Check files exist on A's volume only, then on B after sync.
  5. `docker stop node-a`, then check the workspace fails over to B within 60 s and a new turn runs on B without signing in again.
  6. `docker start node-a`, then check A is demoted with conflicts quarantined.
  7. Export a `.ucchws`, import it onto a fresh node C, and compare settings, knowledge and resources.
- **Browser:** drive the Servers page, the new-workspace picker, and Placement and Backups with the headless-Chrome method in the project memory (DEV_AUTH_BYPASS; `NODES_DEV_INSECURE=1` for the node socket).
- **Live rollout:** join the 3 VPSs with the one-line installer, the 2 Dokploy servers as Compose apps, and the 2 desktops as `intermittent`. Then move one real workspace to a VPS with redundancy on a Dokploy server.
- Each session's work is committed on its own branch for the user to merge.
