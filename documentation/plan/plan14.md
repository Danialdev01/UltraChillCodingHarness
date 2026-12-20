# Plan 14 — UCCH Native: a desktop app with Cloud, Sync and Native projects that updates itself like a website

Most UCCH use is in the browser, and everything runs on main: files, agents, terminals and previews. This plan adds **UCCH Native**, a desktop app for Windows and Linux (Arch first). The app:

- works on files that live on the machine;
- runs code on the machine's own hardware (GPU, large Docker stacks, desktop and mobile toolchains);
- works offline;
- updates itself from GitHub on every push to `main`, without the person doing anything, the way a website does;
- has almost no setup: you sign in once and the account's settings apply.

## Description: three modes per project


| Mode       | Where the code lives                                         | Where sessions and terminals run                                          | Upside                                                                                                                           | Downside                                                                                                                     |
| ---------- | ------------------------------------------------------------ | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| **Cloud**  | On main (or the workspace's server), as today                | On main                                                                   | Use it anywhere, from any browser                                                                                                | Uses the server's CPU, memory and disk. A poor fit for big Docker stacks, GPU work, or desktop and mobile builds             |
| **Sync**   | On main, with a clone on one or more of the person's devices | On whichever place holds the session's **runner lease**: main or a device | Local hardware, and you can still reach the project from anywhere. Chats and changes show up live on the web and on every device | Edits from two places can conflict. Handled with one runner per session, queued chats, versioned files and a conflict folder |
| **Native** | Only on the device                                           | On the device                                                             | Private, works offline, costs main nothing                                                                                       | Only on that machine. Usage and metrics still go to the account                                                              |


Example: code on a Linux PC starts as a **Native** project. Turning on **Cloud sync** uploads it to main and makes it a **Sync** project. On a Windows PC with UCCH Native, the same project appears in the sidebar. There you can **Clone to this device** and run it locally, or **Run on server** and drive it as a Cloud session. On the web the project works as normal; when a session's runner is the Linux PC, its turns run there.

## Scope and reference

- **In scope:**
  - Windows 10/11 x64.
  - Linux x64 as an AppImage, tested on Arch.
  - Opening existing local folders **in place** as projects.
  - The three modes, and moving between them.
  - Offline use.
  - Silent self-update from GitHub Releases.
  - Personal devices tied to an account.
  - Usage and metrics upload.
- **Out of scope here:** macOS, arm64, mobile, server-to-server direct links (`UCCH_DIRECT_URL`), and AUR, `.deb` or `.rpm` packages.
- **Reference:**
  - [nodes.md](../nodes.md): headless servers, replication, failover, the credential vault.
  - [connect.md](../connect.md): pairing and device approval.
  - [spec.md §23](../spec.md#23-app-shell-pwa-and-offline): PWA and the `BUILD_ID` update toast.
  - [architecture.md](../architecture.md).

## What UCCH already has (reused, not rebuilt)

- **Headless runtime:**
  - [apps/headless](../../apps/headless/src/main.ts) holds files and runs agents, terminals (`services/pty.ts`), git (`services/git.ts`), a change journal (`services/journal.ts`), metrics (`services/metrics.ts`) and backups.
  - It dials out to main over `wss://<main>/api/nodes/ws` using [packages/node-link](../../packages/node-link/src/channel.ts), proving itself with an Ed25519 key ([identity.ts](../../apps/headless/src/identity.ts)).
  - Today it is shipped only as a Docker container.
- **Nodes on main** ([apps/server/src/nodes](../../apps/server/src/nodes/registry.ts)):
  - a registry;
  - `intermittent` availability for desktops that sleep;
  - remote executor, terminal and process host;
  - a run gate;
  - one-way replication ([replication.ts](../../apps/server/src/nodes/replication.ts)) with `.ucch-conflicts/<time>/`;
  - the credential vault ([credential-vault.ts](../../apps/server/src/nodes/credential-vault.ts)), which sends only the logins a run needs, sealed to the node's key.
- **Placement is per workspace:** `workspaces.primary_node_id` and `secondary_node_id` in [schema.ts](../../packages/db/src/schema.ts). This plan adds placement **per project** for Sync and Native.
- **Events:** sequenced per thread (`events_thread_seq_idx`, gapless and unique). Main stays the one sequencer for synced threads.
- **Pairing and approval:** [connect/pairing.ts](../../apps/server/src/connect/pairing.ts), the `device_pairings` table, and the `/pair` and `/approve-device` pages.
- **Usage and metrics:** `usage_days`, [usage-history.ts](../../apps/server/src/usage-history.ts), [usage-report.ts](../../apps/server/src/usage-report.ts) and [metrics-history.ts](../../apps/server/src/metrics-history.ts).
- **Builds:**
  - The web app builds as Next.js `output: "standalone"` ([next.config.ts](../../apps/web/next.config.ts)).
  - The server and headless are bundled with esbuild ([apps/server/build.mjs](../../apps/server/build.mjs), [apps/headless/build.mjs](../../apps/headless/build.mjs)).
  - [image.yml](../../.github/workflows/image.yml) publishes the Docker image on every push to `main`.

## Decisions


| #   | Decision                                                                                                                                                                                                                                                      | Why                                                                                                                                       |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | **Electron** shell.                                                                                                                                                                                                                                           | The runtime is Node (node-pty, the server, headless). Electron runs it in-process with no sidecar, and its auto-update support is mature. |
| D2  | **Two update layers.** The *app layer* (server bundle, web standalone, headless bundle) is swapped silently when the app is idle, with no reinstall. The *shell layer* (Electron and native modules) uses `electron-updater` and installs on quit or restart. | Most releases change only JavaScript, so they arrive like a website deploy. The shell changes rarely.                                     |
| D3  | A release on **every push to `main`** once CI is green.                                                                                                                                                                                                       | Matches how main deploys today. The desktop never lags the web.                                                                           |
| D4  | The repository is **public**. Clients download straight from **GitHub Releases** (asset URLs, not the API).                                                                                                                                                   | No token needed, main stays out of the update path, and updates work even when main is down.                                              |
| D5  | **PGlite** as the local database, with the same Drizzle schema and migrations as main.                                                                                                                                                                        | One schema and one query dialect. Nothing to install.                                                                                     |
| D6  | **Access:** the owner's devices control each other. Workspace members may also run sessions on a device for **Sync** projects in that workspace.                                                                                                              | Your machine is yours. Sharing happens through a synced project.                                                                          |
| D7  | **One runner per session** in Sync mode: a lease. Chats from elsewhere queue for the runner. Files sync both ways with a version per file. True clashes go to `.ucch-conflicts/`.                                                                             | Predictable. No two agents edit one worktree at once.                                                                                     |
| D8  | **Native projects can be driven from the web, opt-in per project.** Frames are relayed live through main and never stored. Off by default.                                                                                                                    | Native stays private unless the owner chooses otherwise.                                                                                  |
| D9  | **Windows runs commands natively** (Git Bash, falling back to PowerShell). **WSL2 can be turned on per project.**                                                                                                                                             | Works on a stock Windows PC. WSL is there for Linux-only toolchains.                                                                      |
| D10 | **Linux ships as an AppImage.**                                                                                                                                                                                                                               | It updates itself, needs no root, and runs on Arch as is.                                                                                 |
| D11 | **Windows installers are unsigned for now**, with a later phase for **Azure Trusted Signing**. Every update package is checked against UCCH's own **Ed25519 release key**, signed or not.                                                                     | Ship now. Update integrity never depends on Authenticode.                                                                                 |
| D12 | **No setup:** sign in through the browser with a device code. The device joins as a **personal node** owned by the user, with no admin and no join token. Logins come from main's vault, and defaults come from account settings.                             | "Install, sign in, done."                                                                                                                 |


## Architecture

```
┌──────────────────────────── UCCH Native (Electron) ────────────────────────────┐
│ main process: tray · window · folder picker · update manager · keychain        │
│                                                                                │
│ local runtime (utility process, Node):                                         │
│   ucch-server bundle  ── PGlite (userData/db)                                  │
│   web standalone      ── http://127.0.0.1:<random>  (the window loads this)    │
│   headless services   ── pty · git · journal · metrics · proc (in-process)     │
│   link client         ── wss://<main>/api/nodes/ws  (kind: personal)           │
│   outbox              ── usage, metrics, events, file changes waiting to upload │
└────────────────────────────────────────────────────────────────────────────────┘
                 │ node-link (Ed25519, sealed creds, allowlisted RPC)
                 ▼
┌──────────────── main (ucch server + Postgres) ───────────────┐
│ nodes registry (+ personal nodes) · project placement        │
│ runner leases · event sequencer · two-way replication        │
│ usage_days (+ per device) · credential vault · relay         │
└──────────────────────────────────────────────────────────────┘
```

- The window always loads the **local** web server. When online, the local server acts as a **client of main** for Cloud and Sync data and as the **owner** of Native data. One UI shows all three. Each project carries a mode badge: Cloud, Sync, or Native, with a device name.
- The web app on main shows Sync projects as normal, plus a device chip on each session ("runs on: Linux PC", online or offline). Native projects appear on the web only when remote control is on (D8).

### What lives where


| Data                         | Cloud | Sync                                                         | Native                                                 |
| ---------------------------- | ----- | ------------------------------------------------------------ | ------------------------------------------------------ |
| Code and `.git`              | main  | main + device clones                                         | device                                                 |
| Threads, events, turns       | main  | main (sequencer); the device caches them and holds an outbox | device PGlite                                          |
| Agent and terminal processes | main  | the runner (main or a device)                                | device                                                 |
| Notes, tasks, `.agent/`      | main  | main (synced as files)                                       | device                                                 |
| Usage and metrics            | main  | main                                                         | device, uploaded as roll-ups                           |
| Claude and Codex logins      | vault | vault, sealed to the runner                                  | vault, sealed to the device and cached for offline use |


## Spec

### 1. Identity, sign-in and devices

- **First run:**
  1. The app makes an Ed25519 key pair and stores the private key with Electron `safeStorage` (DPAPI on Windows; libsecret or kwallet on Linux, falling back to a file with mode 0600 and a warning).
  2. It shows **Sign in**, which opens `https://<main>/pair?device=<code>` in the default browser. The main URL defaults to the one baked into the build (`UCCH_DEFAULT_MAIN`) and can be changed on the sign-in screen.
  3. The person approves in the browser while already signed in. This is the existing pairing and approval flow, with a new `scope: device-node`.
  4. Main answers the app's poll with a personal-node grant and registers the public key.
- **Schema** (`packages/db/src/schema.ts` and a migration):
  - `nodes.kind` `text not null default 'server'`: `server` or `personal`.
  - `nodes.owner_user_id` uuid, null for servers.
  - `nodes.device_label`.
  - A personal node is always `intermittent`, is never chosen for workspace placement or as a second copy, and never holds another user's data except Sync projects shared with the owner's workspaces (D6).
- **Account settings → Devices** (extends the pairing devices list): name, OS, version, online state, last seen, mode counts, **Rename**, **Sign out device** (revoke key, wipe sealed logins) and **Remote control** defaults.
- **Defaults come from the account:**
  - default harness and model, appearance, git identity (name and email);
  - GitHub link for clone and push;
  - default workspace for new projects;
  - the workspace's Settings → Preferences, including the done gate.

  Nothing is asked on the device except the folder for new projects (default `~/UCCH` or `%USERPROFILE%\UCCH`).
- **Autostart:** the app starts at login and minimises to the tray (on by default, turned off from the tray menu), so Sync and remote control work without the window open.

### 2. Project modes and placement

- **Schema:**
  - `projects.mode` `text not null default 'cloud'`: `cloud`, `sync` or `native`.
  - `projects.home_node_id`: the device that created a Native project.
  - New table `project_devices`:
    
    | Column                                | Meaning                                                             |
    | ------------------------------------- | ------------------------------------------------------------------- |
    | `project_id`, `node_id` (primary key) | Which project on which device                                       |
    | `local_path`                          | Where the clone lives on the device                                 |
    | `state`                               | `cloning`, `in_sync`, `behind`, `offline`, `conflict` or `detached` |
    | `last_version`                        | Last synced version                                                 |
    | `wsl`                                 | bool                                                                |
    | `created_at`, `updated_at`            |                                                                     |
    
  - Native projects are rows in the **device's** PGlite. Main keeps only a stub: id, name, device, `remote_control` flag, and no code.
- **Opening a folder in place:** **Open folder** registers an existing directory as a Native project without copying it. A folder that is not a git repository is offered `git init`, which can be skipped. Session worktrees go under `<folder>/.ucch/worktrees/` (added to `.git/info/exclude`) or, if that is not allowed, under app data.
- **Moving between modes:**
  
  | From → to      | Action                             | What happens                                                                                                                                                                                              |
  | -------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | native → sync  | **Turn on cloud sync**             | Pick a workspace. Upload a full snapshot, including `.git` and minus `.ucchignore` and the default ignores. Upload local threads and events (renumbered by main). Make `project_devices` the first clone. |
  | sync → native  | **Detach**                         | Keep the local copy and history. Main's copy is archived for 30 days, then deleted.                                                                                                                       |
  | cloud → sync   | **Clone to this device**           | Download a snapshot and start two-way sync. The project stays `sync` while any device holds a clone.                                                                                                      |
  | sync → cloud   | **Remove from this device**        | When the last clone is removed, the mode returns to `cloud`.                                                                                                                                              |
  | native → cloud | Sync, then remove the device clone |                                                                                                                                                                                                           |
  

### 3. Sync mode

- **Runner lease:**
  - `threads.runner_node_id` (null means main), `runner_lease_until` and `runner_epoch`.
  - The runner renews every 10 s and the lease lasts 30 s.
  - **Run here** and **Run on server** move the lease at a turn boundary. A running turn finishes first, or is cancelled after a confirmation.
  - If a device runner's lease runs out mid-turn (sleep, lost network), the turn is marked *interrupted on &lt;device&gt;*. The next message asks to run it on the server or wait for the device.
- **Chat queue:**
  - A message sent from anywhere is written to main's event log with its seq, then delivered to the runner.
  - A message that arrives while a turn is running joins the existing queue (pause and queue cards).
  - A device that is offline when the message is sent picks it up on reconnect, in seq order.
  - Main is the only sequencer.
- **Device outbox (offline):**
  - Events made on a device runner while offline go to a local outbox with `(thread, local_seq, origin_node, epoch)`.
  - On reconnect they are uploaded idempotently, keyed by `(origin_node, local_seq)`, and main assigns real seqs.
  - Only the lease holder may write turn events. A device that lost the lease uploads its offline turn as a **branch turn** shown as "ran offline on &lt;device&gt;", and does not interleave it.
- **Two-way file sync** (extends `replication.ts` and `services/journal.ts`):
  - Each side journals changes with `path, size, mtime, sha256`.
  - Each file has a version vector `{nodeId: counter}`, stored on main in `project_file_versions` and on the device in PGlite.
  - Pushes and pulls run every 2 s while active and every 15 s when idle. Content-addressed chunks travel through main, so the same blob is never sent twice.
  - A file changed on both sides is kept as the newer by vector order, unless the vectors are concurrent. In that case the main side wins in place and the other copy is saved under `.ucch-conflicts/<time>/<path>`. The conflict is listed in the project header and the Placement view.
  - `.git` is synced as files except `index` and the lock files. Each side runs `git update-index --refresh` after a pull. Refs are versioned like files.
  - Ignored: `.ucchignore` plus the default list (`node_modules`, `.next`, `.turbo`, `.cache`, `__pycache__`, `.venv`, `dist`, `target`, `build`).
- **States shown:** In sync, Behind (n files), Uploading, Offline (queued n changes, n messages) and Conflict (n).

### 4. Native mode

- Everything runs locally: the server bundle on PGlite, the headless services in-process, and agents launched directly.
- **Usage and metrics upload:**
  - The local runtime writes the same usage records as main.
  - A roll-up job builds `usage_days`-shaped rows per day, model and project. Project names are hashed unless the owner allows names.
  - The rows go into the outbox and are uploaded to `POST /api/nodes/usage` over the link.
  - Main stores them with `meta.source = {nodeId}`, so **Account → Usage** shows totals with a per-device split, and Native projects are labelled "on &lt;device&gt;".
  - Runtime metrics (CPU, memory, disk, GPU when available) travel on the node heartbeat, as servers' do today.
- **Remote control (D8):**
  - Per-project toggle **Allow control from the web**, off by default.
  - When on and the device is online, main relays UI requests to the device: the thread subscription, files, terminal and git calls, all on the node RPC allowlist.
  - Main stores nothing but the project stub and the audit entries.
  - When the device is offline, the web shows the project as unavailable.
- **Offline:**
  - The app works fully with no network.
  - AI calls go straight to the providers using the sealed logins cached on the device, encrypted with the device key. A refreshed token is pushed back to the vault on reconnect, using the existing lease, so another device does not refresh it at the same time.
  - If a login expires while offline, the composer says to sign in again once online.
  - The outbox holds without limit up to 1 GiB, then keeps the newest and warns.

### 5. Running locally

- **Processes:** the headless services run in the Electron utility process. node-pty is rebuilt for Electron's ABI by `@electron/rebuild` in CI.
- **Windows:**
  - The shell is found in this order: Git Bash (`git.exe` on PATH or in the standard install folders), then a silent per-user install of portable Git into app data, then PowerShell 7, then Windows PowerShell.
  - Paths are normalised at the boundary (`packages/workspace-fs`).
  - The agent CLIs get `SHELL` and `MSYS` settings.
- **WSL2 per project:**
  - `project_devices.wsl` with a distro name.
  - Terminals and agents run through `wsl.exe -d <distro> --cd <path>`.
  - Files sit on the Windows side (`/mnt/c/...`) or inside WSL (`\\wsl$\...`), chosen on first use; inside WSL is recommended for speed.
- **Agent CLIs:** use the Claude Code and Codex already installed on the machine (found on PATH). Otherwise install them into `<appData>/tools` on first use, as the server image does. Logins come from the vault (§1).
- **Previews:**
  - Use loopback plus `$UCCH_PREVIEW_HOST`, as on main.
  - A **Share** link relays through main's preview proxy only for Sync and remote-control projects.
  - The GPU and local Docker are used directly; the Docker panel connects to the local socket or named pipe.

### 6. Updates

- **CI** (new `.github/workflows/desktop.yml`, on `workflow_run` after `ci.yml` succeeds on `main`):
  1. Build the app layer: `apps/server` bundle, `apps/web` standalone, `apps/headless` bundle and the migrations, packed as `app-<sha>.tar.zst`.
  2. Build the shell with electron-builder: NSIS `.exe` (per user, one click) and an AppImage, plus electron-updater's `latest.yml` and `latest-linux.yml`.
  3. Write `manifest.json` with `{sha, version, shellMin, protocol, migrations, assets:{name,sha256,size}}`. Sign it with the Ed25519 release key (`DESKTOP_RELEASE_KEY` secret), producing `manifest.json.sig`.
  4. Publish a GitHub Release tagged `desktop-<shortsha>` and move the rolling `desktop-latest` release's assets. Releases older than the newest 10 are deleted.
  5. `version` is `0.<run_number>.0`, so electron-updater's semver comparison works.
- **Client update manager** (Electron main process):
  - **When it checks:** at start, every 15 minutes, on `online` events, and when main's handshake reports a newer `protocol`.
  - **App layer:**
    1. Download `manifest.json` and its `.sig` from `desktop-latest` and verify the signature against the public key built into the shell.
    2. If `sha` differs, download the tarball in the background, check its sha256, and unpack it into `<appData>/versions/<sha>/`.
    3. **Swap when idle:** no turn running and no terminal input for 60 s, or at once when the window is hidden. Stop the utility process, start it on the new version, run its PGlite migrations, wait for `/health`, then reload the window.
    4. A subtle toast says "Updated to &lt;sha&gt;", with a changelog link that is the commit list from GitHub.
  - **Rollback:** if the health check fails within 30 s, or the new runtime crashes twice within 5 minutes, go back to the previous version and mark the sha bad so it is never retried. Back up the database (copy the PGlite directory) before migrations, and restore it on rollback. The last 3 versions are kept.
  - **Shell layer:** when `manifest.shellMin` is higher than the running shell, or a new shell is published, electron-updater downloads it in the background and installs on quit. If the shell is too old for the new app layer, the app layer waits and a banner asks to restart.
  - **Compatibility with main:** the link handshake sends `protocol`. If main is newer, the device updates before any synced writes. Native work continues offline in the meantime.
- **Web parity:** the `BUILD_ID` toast stays for the browser. The desktop window never shows it, because the app-layer swap covers it.

### 7. Installation

- **Download page** `https://<main>/download`:
  - detects the OS and links straight to the latest GitHub asset;
  - has a copy button for an optional one-liner: `curl -fsSL https://<main>/download/linux.sh | sh`, which fetches the AppImage into `~/.local/bin` and writes a `.desktop` file.
- **Windows:** run the `.exe`. It installs per user with no admin rights and no questions, starts the app, and the app shows **Sign in**. Check the publisher before accepting the signed installer.
- **Arch:** `chmod +x UCCH-*.AppImage && ./UCCH-*.AppImage`. The first run offers desktop integration (menu entry and icon). FUSE2 note: `pacman -S fuse2`, or run with `--appimage-extract-and-run`.
- **Setup after install:** one click (Sign in), then approve in the browser.

### 8. Security

- Device private keys live in the OS keychain through `safeStorage`. Sealed logins are cached encrypted with the device key.
- **Sign out device** revokes the key on main, and the device wipes its cached logins and outbox credentials on its next contact.
- Personal nodes reuse the node RPC allowlist and schema checks. Workspace members can reach a device only through Sync projects in that workspace (D6), checked on main per request.
- Remote-control relay frames are not persisted. Each remote session is audited: who, which project, start and end.
- Update packages are verified with the Ed25519 release key regardless of installer signing. The shell updater uses electron-updater's sha512 check on the assets.
- The local web server binds `127.0.0.1` with a random port and a per-launch secret header, so other local users and processes cannot drive it.

## Implementation checklist

### Phase 0 — Spike: run UCCH outside Docker on PGlite

- [x] Add `@electric-sql/pglite` and the Drizzle `pglite` driver to `packages/db`, behind a `DATABASE_DRIVER=pglite|postgres` switch in [packages/db/src/index.ts](../../packages/db/src/index.ts). Run all migrations on PGlite and list the ones that fail (extensions such as `pg_stat_statements`, `pg_trgm`, `vector`).
- [x] Make Postgres-only features optional: metrics SQL top list, search, any `LISTEN/NOTIFY`. Record each fallback in this plan.
- [x] Make [apps/headless/src/paths.ts](../../apps/headless/src/paths.ts) and [config.ts](../../apps/headless/src/config.ts) work without Docker: data root from an argument, no `/run/ucch` (use app data with mode 0700), Windows paths.
- [ ] Make the server boot with headless services **in-process** (an `embedded` executor next to `remote-executor.ts`), so a laptop runs one process tree.
- [x] Create `apps/desktop` (Electron, electron-builder, TypeScript, esbuild). It starts the runtime in a utility process and loads `http://127.0.0.1:<port>`.
- [ ] Measure: install size, cold start, idle memory, PGlite query times against Postgres for the thread replay path. **Gate:** cold start under 5 s and idle memory under 600 MB, or revisit D5.

#### Phase 0 measurements and D5 review

The Linux x64 production layer ran on Node 22 with the API and standalone Next. The sample excludes Electron, the installer and the signed-in device process. The initial archive was 64,422,815 bytes and unpacked to 261,962,306 bytes. Fresh startup took 12.920 s and combined RSS after eight idle seconds was 701 MiB. Restart took 5.845 s and 553 MiB. Both starts returned HTTP 200 and WebSocket 101 with the launch header and 403 without it for the protected routes.

All 91 migrations in that layer ran on PGlite. Full-text and trigram search worked with the bundled pg\_trgm extension. PGlite omits the pg\_connections gauge. The SQL top list uses the existing Drizzle duration histogram. No LISTEN/NOTIFY dependency was found. Native commands use EmbeddedExecutor inside the API. The signed-in device link still runs in a separate utility process.

For the newest 128 of 10,000 events with 512-byte text, 50 warm EventStore.readThreadRaw calls gave median and p95 times of 28.55 and 38.86 ms on PGlite versus 4.07 and 10.56 ms on PostgreSQL. Reproduce with `pnpm exec tsx apps/server/scripts/desktop-replay.ts` using a disposable PostgreSQL DATABASE\_URL and `pnpm exec tsx scripts/desktop/smoke-runtime.ts <unpacked-layer>` for startup.

With a fresh, pre-migrated template built from the same 91 migrations, the archive grew to 69,761,054 bytes and unpacked to 305,695,204 bytes. The extracted layer passed the same HTTP and WebSocket checks. First startup took 8.364 s at 602 MiB idle and restart took 5.811 s at 532 MiB idle. These single runs on a shared machine include template copying but exclude unpacking. Both first-start targets are still missed.

D5 remains provisional. The template reduces initialization work without changing query semantics. It cannot address the observed replay cost. Before accepting D5, compare bundled PostgreSQL under the same load and include the full signed-in shell in the startup and memory measurements.

### Phase 1 — Release pipeline and self-update

- [x] `.github/workflows/desktop.yml`: app tarball, NSIS and AppImage builds (matrix `windows-latest`, `ubuntu-latest`), `@electron/rebuild` for node-pty, signed manifest, GitHub Release `desktop-<sha>` plus `desktop-latest`, and pruning to 10.
- [x] `apps/desktop/src/update/`: `manifest.ts` (fetch and verify Ed25519), `app-layer.ts` (download, unpack, version dirs, idle swap, health check, rollback, bad-sha list), `shell.ts` (electron-updater wiring), `idle.ts` (turn and terminal activity from the runtime).
- [x] Back up the PGlite directory before migrations and restore it on rollback.
- [x] `/download` page on main, plus `download/linux.sh`.
- [x] Tests: manifest signature (good, bad, wrong key), version selection, idle gate, rollback after failed health, bad-sha skip.

### Phase 2 — Personal devices and zero-setup sign-in

- [x] Migration: `nodes.kind`, `owner_user_id`, `device_label`. The registry and placement exclude `personal` from workspace placement and second copies ([placement.ts](../../apps/server/src/nodes/placement.ts), [registry.ts](../../apps/server/src/nodes/registry.ts)).
- [x] Pairing scope `device-node` in [connect/pairing.ts](../../apps/server/src/connect/pairing.ts). Device-code poll endpoint. Personal-node registration without a join token.
- [x] Link handshake fields: `kind`, `protocol`, `appVersion`, `shellVersion`.
- [x] Account → Devices page: list, rename, sign out, remote-control default.
- [ ] Account defaults sent to the device on connect: harness, model, appearance, git identity, GitHub link, default workspace.
- [ ] Credential vault: seal logins to personal nodes, allow cached offline use, refresh write-back with the existing lease.
- [x] Tray, autostart and single instance in `apps/desktop`.

### Phase 3 — Native mode

- [ ] **Open folder in place** (folder picker IPC). Native project rows in local PGlite. Stub on main (`POST /api/nodes/projects/stub`).
- [ ] Worktrees under `<folder>/.ucch/worktrees`, with `.git/info/exclude`.
- [ ] Windows shell detection and portable Git install. Path normalisation in `packages/workspace-fs`.
- [ ] Find agent CLIs on PATH, or install them to `<appData>/tools`.
- [ ] Usage roll-up and outbox. `POST /api/nodes/usage`. Per-device split in [usage-history.ts](../../apps/server/src/usage-history.ts) and the Usage page.
- [ ] Offline: link reconnect with backoff, outbox persistence and cap, a "working offline" indicator, and login-expired messaging.
- [ ] Tests: usage roll-up idempotency (upload twice, counted once), outbox ordering, offline start with cached logins.

### Phase 4 — Sync mode

- [ ] Migration: `projects.mode`, `home_node_id`, `project_devices`, `project_file_versions`, and `threads.runner_node_id`, `runner_lease_until`, `runner_epoch`.
- [ ] Turn replication two-way ([replication.ts](../../apps/server/src/nodes/replication.ts), [services/journal.ts](../../apps/headless/src/services/journal.ts)): version vectors, content-addressed chunks, the conflict folder, `.git` handling, default ignores.
- [ ] Runner lease: acquire, renew and expire, **Run here** and **Run on server**, the interrupted-turn flow. Route turns to the lease holder in the run gate ([run-gate.ts](../../apps/server/src/nodes/run-gate.ts)).
- [ ] Chat queue across places. Device event outbox with idempotent upload and main-assigned seqs. Branch turns for work done offline without the lease.
- [ ] Mode moves: Turn on cloud sync (snapshot upload plus thread import), Clone to this device, Detach, Remove from this device.
- [ ] UI: mode badge, device chip on sessions, sync state, conflict list with open, keep-mine, keep-theirs and discard.
- [ ] Access: workspace members can run sessions on a device for Sync projects only.
- [ ] Tests: version-vector merge table, concurrent edit leading to a conflict file, lease handover mid-queue, offline device replaying 100 events, two simulated devices plus main end to end (`tests/`).

### Phase 5 — Remote control of Native projects

- [ ] Per-project toggle, a stub flag on main, and a relay path for thread, files, terminal and git over the node RPC allowlist, with no persistence.
- [x] Web: Native projects with remote control appear on the web with an online or offline state.
- [x] Audit entries for each remote-control session.

### Phase 6 — Windows WSL2, signing and polish

- [ ] WSL2 per project: distro picker, `wsl.exe` runner, path translation, file location choice.
- [x] Azure Trusted Signing in `desktop.yml` for the NSIS installer and the executables. Drop the SmartScreen note.
- [x] GPU readings in metrics (nvidia-smi or rocm-smi when present).
- [x] Docs: `documentation/native.md` (people) and a "Personal devices" section in [nodes.md](../nodes.md) (operators).

## Verification

- **Unit (Vitest):** manifest signing; update selection and rollback; version-vector merges; lease state machine; queue ordering; outbox idempotency; usage roll-up; path normalisation on Windows paths.
- **Integration:** run main and two headless runtimes in desktop mode in one test process with PGlite. Simulate offline by cutting the link, edit on both sides, reconnect, and assert files, conflicts and event order.
- **CI smoke:** on `windows-latest` and `ubuntu-latest`, start the built app headless (`--smoke`): runtime up, migrations applied, `/health` OK, exit.
- **Update drill:** publish two consecutive builds to a test release channel. A running app swaps without a restart prompt. A deliberately broken build rolls back.
- **Manual:**
  - Arch: AppImage first run, desktop integration, Sign in, Open folder, a native session, Turn on cloud sync.
  - Windows: install, Clone to this device, run on the device, and see the chat live on the web.

## Risks

- **PGlite parity:** extensions and performance for long threads. Phase 0 gates on it, with SQLite or a bundled Postgres as the fallback.
- **A release on every push:** a bad commit ships to every desktop. Mitigated by the green-CI requirement, the health check and rollback, the protocol handshake, and the bad-sha list.
- **Two-way sync** is the riskiest part. Conflict copies are never deleted automatically, and Detach keeps both sides.
- **Native modules** (node-pty) per Electron ABI and OS. A rebuild in CI plus the smoke test on both operating systems.
- **Windows shells:** quoting and path differences break agent tools. Git Bash comes first, and there is a test matrix for path handling.
- **Windows release availability:** the signing profile must be configured and valid for the release workflow to succeed.
- **GitHub limits:** asset downloads are not rate-limited like the API. Never call the API from clients; use the fixed `desktop-latest` asset URLs.
- **Leaving the personal-node data boundary** (D6): every relay and run checks the project's mode and the workspace membership on main.

## Open questions (later)

- macOS and arm64 builds.
- Letting Sync projects choose a device as their *default* runner for new sessions.
- Peer-to-peer sync on a LAN without main (`UCCH_DIRECT_URL`).
