# Servers (headless nodes)

UCCH can keep workspaces on other machines. **Main** is the UCCH app you
already run: the website, sign-in, the database. A **server** (in the code, a
*node*) is a small container on another computer that holds workspaces'
files and runs their agents, terminals and git. You use everything through
main as before; only where the work happens changes.

Use servers to:

- spread agents across machines when one box runs out of CPU, memory or disk:
  a whole workspace, one project, one session or one delegated task;
- keep a client's code on a machine you choose;
- use office desktops' spare capacity while they are on.

This page is for operators. It covers concepts, installing a server on each
platform, placement, backups and restore, sign-in, security and
troubleshooting.

## Concepts

| Word | Meaning |
| --- | --- |
| **main** | The UCCH app. It also counts as a server, `local`: workspaces made before servers existed live there. |
| **server / node** | A `ucch-headless` container that has joined main. It dials out to main over WebSocket (`wss://<main>/api/nodes/ws`), so it needs no open ports. |
| **join token** | A single-use code from **Add server**, valid 15 minutes. The server swaps it for its own key on first start; after that the token is spent. |
| **availability** | `always_on` (a VPS) or `intermittent` (a desktop that sleeps). |
| **status** | `active`, `draining` (no new workspaces), `disabled` (nothing runs) or `revoked` (key refused forever). Separately, a server is online or down. |
| **placement** | Which server files live on. A workspace has a *primary*; a project or a session may have a server of its own instead. |

What lives where:

| On the workspace's server | On main |
| --- | --- |
| Project checkouts and session worktrees | Accounts, workspaces, projects, chats, notes, tasks (the database) |
| Knowledge originals, extracted text and graphs | Knowledge search index metadata |
| The workspace's built-in resource store | Login folders for Claude and Codex (the vault, see below) |
| Agent and terminal processes | The web app and every browser connection |

The browser never talks to a server directly: main relays files, terminals
and agent output, streaming them without holding whole files in memory.

## Adding a server

You need to be a server admin. Open **Settings → Admin → Servers → Add
server**, give the server a name, choose *always on* or *intermittent*, and
pick the tab for the machine. Each tab shows the exact command or values with
the token already filled in, and a countdown until it expires.

Main must be reachable from the server at its public `https://` address. A
plain `http://` main works only with `UCCH_ALLOW_INSECURE_MAIN=1` on the
server, for a trusted LAN; the Servers page then shows a red warning.

### A Linux server without a token

On the machine, as a user that can `sudo`:

```sh
curl -fsSL 'https://<main>/api/nodes/install.sh' | sh
```

It installs the server as below, then shows a link and a code. Open the link
in a browser where a **server admin** is signed in, check that the code, name,
system and address are the machine you are at, confirm your password, and
approve. The server connects within seconds. Nothing secret is copied: the code
alone lets nobody in. A code lasts 10 minutes; the server shows a new one after
that. Turned down, it stops asking until `ucch-node restart`. It joins as
*always on*; change that on the Servers page.

Add `-s -- --name vps-1` after `sh` to choose its name. On Windows, run
`irm 'https://<main>/api/nodes/install.ps1' | iex` in PowerShell.

### A Linux VPS or desktop: one command with a token

On the machine, as a user that can `sudo`:

```sh
curl -fsSL 'https://<main>/api/nodes/install.sh?token=<token>&name=<name>' | sh
```

The script:

1. installs Docker with Docker's official script if it is missing (it asks
   first; `-y` skips the question);
2. writes `/opt/ucch-node/docker-compose.yml` and `.env` (mode 0600), and
   downloads the server's build files from main;
3. builds and starts the container (`docker compose up -d`);
4. waits for it to connect, then removes the spent token from `.env`.

Re-running it updates the server and keeps its data. `--updater` turns on the
one-click **Update** button (see [Updating](#updating)).

### The `ucch-node` command

Both installers also put `ucch-node` on the machine:

| Command | What it does |
| --- | --- |
| `ucch-node up` | Installs the server, or starts it, and waits until it has joined. `--main`, `--name`. |
| `ucch-node status` | State, latency, runs, version and the last error. Exit code 0 only when connected. `--json` for scripts. |
| `ucch-node doctor` | Checks Docker, DNS, the certificate, main, the clock, WebSockets, the version, the disk and the link, in that order, and says what to fix first. Exit code 1 when something failed. `--json`. |
| `ucch-node logs` | The log. `-f` follows it. |
| `ucch-node update` | Fetches the build main hands out. Keeps the data. |
| `ucch-node restart` | Restarts it and waits until it has joined. |
| `ucch-node uninstall` | Stops it and asks whether to delete the data. |

A server set up by hand or by Dokploy has no such command. Run the same checks
in its container: `docker compose exec node node /app/headless.mjs doctor`
(`/app/headless/dist/headless.mjs` in the full image).

The node writes what `status` shows to `/data/run/status.json`. It holds no
project, folder or person.

### Docker Compose by hand

Copy the compose file from the dialog's **Docker Compose** tab, or use
[apps/headless/docker-compose.yml](../apps/headless/docker-compose.yml) from
this repository:

```sh
UCCH_MAIN_URL=https://<main> UCCH_JOIN_TOKEN=<token> \
  docker compose -f apps/headless/docker-compose.yml up -d --build
```

Remove `UCCH_JOIN_TOKEN` once the server shows as online. No ports are
published. If you want a server to accept direct connections from others for
replication, set `UCCH_DIRECT_URL` and publish the port yourself.

### Dokploy

1. In Dokploy, open the project for that machine and create a **Compose**
   service.
2. Provider: this UCCH repository. Compose path:
   `apps/headless/docker-compose.yml`.
3. Environment: `UCCH_MAIN_URL=https://<main>` and
   `UCCH_JOIN_TOKEN=<token>` (both shown in the dialog's **Dokploy** tab).
4. Deploy and wait for the server to show as online on the Servers page.
5. Clear `UCCH_JOIN_TOKEN` in Dokploy's Environment tab. It is spent.

Dokploy builds the full `headless` target of the root
[Dockerfile](../Dockerfile), the same agent toolchain as main's image
without the web app, databases or document tools.

### Windows desktop

Install [Docker Desktop](https://docs.docker.com/desktop/setup/install/windows-install/)
with the WSL 2 backend, then in PowerShell:

```powershell
irm 'https://<main>/api/nodes/install.ps1?token=<token>&name=<name>' | iex
```

It does the same as the Linux script in `%ProgramData%\ucch-node`. Turn on
Docker Desktop's **Start Docker Desktop when you sign in**, so the server
comes back after a restart.

A desktop should be added as **intermittent**. While the PC sleeps, its
server is down and its workspaces are unavailable; it comes back online on
its own when the PC wakes. An intermittent server is never chosen to hold a
backup copy of another workspace.

### Server settings

Set these in the server's `.env` (or Dokploy's Environment):

| Variable | Meaning |
| --- | --- |
| `UCCH_MAIN_URL` | Main's address. Required. |
| `UCCH_JOIN_TOKEN` | First start only. |
| `UCCH_NODE_NAME` | The name shown in UCCH; defaults to the host name. |
| `UCCH_MAX_RUNS` | Most agent runs at once (default: the number of CPUs). Each server has its own limit, so adding one adds room. |
| `UCCH_DISK_RESERVE_GB` | Disk kept free; below it, no new workspaces go here. |
| `UCCH_DIRECT_URL` | Optional, for server-to-server connections. |
| `UCCH_ALLOW_INSECURE_MAIN` | `1` to allow an `http://` main on a LAN. |
| `UCCH_UPDATER` | `1` when the update sidecar is installed. |

## Managing servers

**Settings → Admin → Servers** lists every server with its status, version
(with a badge when it is behind main), disk, memory, a one-hour load graph,
its workspaces and when it was last seen. Click a server for:

- **System**: OS, CPU, memory, uptime, Docker version, the latency to main,
  and when and why the connection last dropped.
- **Console**: a root-less shell inside the server's container, in its data
  folder. It needs your password again and is written to the audit log.
- **Hosted here**: the workspaces, projects and sessions on it. **Revoke**
  asks again while a project or session is still there.
- **Actions**: rename, labels, **Automatic choice**, **Update**, **Restart**, **Drain** (no new
  workspaces), **Disable**, **Enable** and **Revoke**.

**Revoke** is final: the server's key is refused from then on and it wipes
its cached sign-ins. To use that machine again, add it again with a new token.

### Updating

When a server's version differs from main's, the Servers page shows **Update
available**. **Update** works when the installer was run with `--updater`
(it adds a small sidecar, the only part with access to Docker). Without it,
update by hand on the machine:

```sh
cd /opt/ucch-node && sudo docker compose build --pull && sudo docker compose up -d
```

On Dokploy, redeploy the Compose service.

## Placement: where a new workspace goes

**New workspace** has a server picker. It suggests the best server and lets
you choose another. A server is left out when it is not `active`, is down,
or has less free disk than the larger of 10 % and its reserve. Among the
rest, the score favours free disk, then free memory, then low load, then
`always_on`, then servers whose labels match the workspace's.

Workspaces made before servers existed stay on main (`local`).

### Moving a workspace

**Workspace settings → Placement → Move to another server**. UCCH then:

1. takes a backup of the workspace to main (see below);
2. copies its files to the new server while you keep working;
3. holds new agent runs ("This workspace is moving…") and waits up to 10
   minutes for running ones to finish. If they do not, the move stops and
   nothing changes: stop them and move again;
4. copies what changed meanwhile, checks the two copies match, and switches.

The Placement page shows each step. The old copy is deleted a day later.

### A second copy and failover

**Placement → Second server** keeps a copy of the workspace on another
server, refreshed every 15 seconds through main. It covers the projects'
checkouts including `.git` (commits and uncommitted work), worktrees,
uploads, the resource store and knowledge files. It leaves out
`node_modules`, `.next`, `.turbo`, `.cache`, `__pycache__`, `.venv`, and any
name listed in a `.ucchignore` file in a project.

The copy's state is **In sync** (copied within the last minute), **Behind**,
**Copying** or **Failed**. While the second server is offline the
workspace shows **degraded** beside its name in the sidebar; it clears when
the server is back and caught up.

If the first server is offline for 30 seconds and the copy is in sync or
behind, the workspace **fails over**: the second server becomes the first,
and agents cut off mid-turn continue there. Up to the last refresh (about a
minute) of edits can be lost. Without a usable copy the workspace shows
**offline** until its server returns.

When the old first server comes back it becomes the second copy. Anything it
changed that never reached the copy is not thrown away: it is saved on the
new first server in the project's `.ucch-conflicts/<time>/` folder, listed
under Placement, where you can open the files and **Discard** the folder.

**Switch over** moves to the second server on purpose (the same steps as a
move, and the old server keeps the copy). **Resync** checks and refills the
copy from scratch. If the first server stays full (disk under its reserve,
or memory under 5 % for five minutes), the workspace switches over on its
own; if both are full, new agent runs wait and the owner is told.

An intermittent server cannot hold the second copy.

## Projects and sessions on another server

A server needs release 0.2.0 or later for this; an older one shows **Update
available** and cannot be picked. Personal devices are not in the server list.

**A project.** **New project** has a **Server** select when there is more than
one server, with the least loaded one chosen (free memory first, then CPU
load). A project put on its workspace's own server simply follows the
workspace. One with a server of its own stays there when the workspace
moves, and is not covered by the workspace's second copy or failover.

**Moving a project.** **Manage → Server → Move to another server** copies the
checkout, uncommitted work and session branches, holds new runs, waits up to
10 minutes for running ones, closes terminals, copies the last changes,
compares the two copies and switches. A failure before the switch changes
nothing. The old copy is deleted a day later. Projects that also live on a
device cannot move.

**A session.** **New session → Where** starts a session on another server
than its project, or on one of your devices. It works in a clone of its own, on its `ucch/…` branch;
opening its changes, or settling it, brings the commits to the project and
merges them. That branch is never pushed. Files
git ignores, such as `.env` and `node_modules`, are not in the clone. A
session stays where it was started unless you move it.

**Moving a session.** Choose **Move…** in the session's menu, then a server.
Uncommitted work goes along and is uncommitted on arrival; staged and
unstaged changes become one set. The dialog lists the files git ignores by
name, and copies only those you tick. If the agent is working, the move waits
for the turn to end. Terminals and dev servers close. The agent program's own
history is copied when possible; otherwise the next turn starts from a
summary. A failure before the switch changes nothing, and **Stop the move**
works until then. The old copy is deleted a day later. A session cannot move
while its subagents run, or when other sessions share its folder. To move one
from a personal computer to the cloud, see
[UCCH Native](native.md#move-older-chats-to-the-cloud). `SESSION_MOVE=false` turns moves off.

**Automatic.** Choose **Automatic** under **Where**, or ask for a subagent
"on whichever server has room". UCCH then picks the server with the most idle
CPU cores, free memory and free places for agents, and says which one and
why. It leaves out personal devices and servers that are offline, draining,
out of date, short of disk, at 95 % CPU, at 5 % free memory or at their limit
of agents. Work stays where the session is unless another server has clearly
more room, because moving costs a copy of the repository. A server marked
*Sometimes off* is used only when no other can take the work. When none has
room, the work waits where the session is. An admin sets how much each server
is liked under **Settings → Admin → Servers → Actions → Automatic choice**.

A server keeps one bare copy of a project's commits (`.repos/` in its data
folder), so the next session there downloads only new commits. It is deleted
with the project.

**A delegated task.** Name a server when you ask for a subagent ("run the
tests on worker-2"). It starts from a copy of the asking session's files,
uncommitted changes included. Its changes come back as a branch in that
session's repository, with the command that applies them; nothing is merged
by itself. The subagent is told which ignored files are missing, by name. If the server is unknown, full or offline the agent is told so
and the task does not run anywhere else.

**Previews** of dev servers on a server open as usual, hot reload included.
Main carries the traffic and the server connects only to a port the project's
own process listens on. Agents' browser runs on main; when a session is on
another server than its project, it cannot open that session's dev server by
its local address.

**Development databases** stay on main. A server offers them to its projects
at `127.0.0.1:55432` (PostgreSQL) and `127.0.0.1:53306` (MySQL). UCCH writes
that address to a new project's `.env`, and corrects it after a move if the
line is still the one it wrote.

**When the connection drops.** Agents, their commands and terminals keep
running on the server for up to 10 minutes. The session shows *Reconnecting to
worker-2. The agent is still running.* When the server is back, UCCH reads on
from the exact place it had reached, so nothing is lost or run twice. A tool
call the agent makes meanwhile waits up to a minute. **Stop** works during the
cut: the chat stops at once, and the server stops the work before it is used
again.

- With a second copy, the limit is 25 seconds. By then the first server has
  stopped everything it ran for the workspace, background commands included,
  so the two servers never both work on it.
- After 10 minutes the server stops the work. UCCH then tries the turn again
  when the server returns.
- If main itself restarts, the server stops what the old main had started,
  and the session continues with a new turn.
- An older server, from before this release, still loses its agents with the
  connection. Update it.

Set `NODE_DETACH=false` on main to turn this off.

**Offline.** Chats stay readable. New messages wait and say which server they
wait for.

## Backups and restore

A **workspace backup** is one `.ucchws` file: a zip with a checksummed
`manifest.json`. It holds the workspace's settings, members (by email),
projects (their repository addresses and settings, **not** their code: that
is in git), knowledge bases with their documents, notes with their history,
and the built-in resource store's files. S3 stores come back as their
configuration.

Secrets (the workspace OpenRouter key, project secrets and keys, SSH hosts,
database connections, S3 secret keys) go in only when you give a passphrase.
They are sealed with it (scrypt and AES-256-GCM) and the passphrase is never
stored in the file. Without the passphrase the backup leaves them out and
the import lists what to add again.

Not in a backup: project code and checkouts (cloned again from the
repository), Claude and Codex sign-ins (sign in once on main again), and
file share links.

### Backing up

In **Workspace settings → Backups**:

- **Back up now** makes a backup, with a passphrase if you type one.
- **Schedule**: off, daily or weekly at a UTC time; **Keep** the last N
  scheduled backups (default 7); and **Where**: main, another server, or one
  of the workspace's S3 stores. The server the workspace lives on cannot be
  chosen: losing it would lose the backups too. A failed scheduled backup is
  reported in the owner's activity.
- **Backup passphrase**: scheduled backups seal secrets with a passphrase
  UCCH makes and shows **once**. Put it in a password manager. Making a new
  one does not change older backups.
- The list of backups, to **download** or delete.

Backups kept on main are in `/data/workspace-backups/<workspace id>/`;
backups on a server are in its `/data/backups/<workspace id>/`.

From a shell inside main's container:

```sh
docker exec <main> ucch-workspace-export <slug|id> --passphrase-file /path/to/pass -o /data/acme.ucchws
```

This is not [`ucch-backup`](../deploy.md#backups), which backs up the whole
of main (database and secret key); keep using that too.

### Restoring

In the workspace switcher, choose **New workspace → Import from a backup
file instead**. Choose the `.ucchws`, check what it holds, pick the name and
the server to put it on, give the passphrase if it has secrets, and
**Import**. The workspace comes back with new ids. Then:

- projects clone their repositories again (link the git account again if
  the report says so);
- members with an account are added; others get an email invite;
- the report lists anything to do by hand.

Importing the same file twice asks whether to **replace** the earlier import
or **keep both**. A wrong passphrase stops the import before anything is
made.

From a shell:

```sh
docker exec -i <main> ucch-workspace-import - --node <server id> --passphrase-file /path/to/pass < acme.ucchws
```

`--as <email>` chooses the owner (default: the first server admin), `--name`
renames it, `--replace` or `--keep-both` answers a repeat import. The browser
and the commands read and write the same file.

To recover after losing a server: on main (or a new main), import the latest
backup onto another server.

## Sign-in once

You sign in to Claude and Codex once, on main. Main keeps the login folders
encrypted with its `SECRET_KEY` and sends a server only the logins a run
needs, sealed to that server's key. The server keeps them in memory-backed
storage (`/run/ucch`) while runs need them and writes refreshed tokens back
to main. When two servers would refresh the same login at once, main gives
one of them a lease and the other waits for the new token. If a login does
expire, it shows **Sign in again** on main, once for every server.

## Security

- A server never receives main's `SECRET_KEY` or database access.
- A server proves who it is with an Ed25519 key on every connection. Join
  tokens are single-use, stored hashed, and expire after 15 minutes.
- A server reaches main's development databases by engine name only, and only
  while something on it uses that engine. Those databases share one account, so
  treat a server as able to read all of them.
- **Revoke** and **Disable** stop everything running on the server at once
  when it is connected. A server that cannot be reached stops its agents when
  it learns of it, or 10 minutes after it lost main, whichever is first.
- Every request main makes of a server is on an allowlist and schema-checked;
  every path is confined to the server's data folder; git takes arguments,
  never a shell line.
- The console needs a server admin, the `exec` scope and a fresh password
  check, and is audited.
- Joining, updates, restarts, console sessions, placement, backups and
  imports are written to the audit log.

## Known limitations

- Replication is asynchronous and always passes through main; a failover can
  lose up to about a minute of edits. Server-to-server connections
  (`UCCH_DIRECT_URL`) are not used yet.
- App databases on a server are not replicated.
- Projects with a server of their own have no second copy.
- An intermittent server's workspaces are unavailable while that computer is
  off.
- Remote access (UCCH Connect) is hidden at the moment, so servers need main
  at an address they can reach.
- Workspace backups are limited to 4 GiB per file entry (no zip64 yet), and
  imports to `IMPORT_MAX_BYTES` (default 20 GiB).

## Troubleshooting

| Symptom | Check |
| --- | --- |
| The server never appears | `ucch-node doctor` on the machine names the step that fails; `ucch-node logs` has the details. *join token is unknown, already used or expired*: make a new token. A certificate error: main's HTTPS certificate must be valid. *UCCH_MAIN_URL must be https://*: main is `http://`; see above. *revoked*: `ucch-node restart` asks to join again, as a new server. |
| It shows as down | The container is stopped, the machine is off, or it cannot reach main. `docker compose ps` and the logs. |
| *Update available* won't go away | The server's image was not rebuilt: run the update command above, or redeploy on Dokploy. |
| **Update** only shows a command to run | The update sidecar is not installed: run that command on the machine, or re-run the installer with `--updater`. |
| It drops and comes back | Open the server in **Settings → Admin → Servers**: *Last disconnect* says whether the network was lost, it stopped answering, or it was replaced by another connection with the same key. A server notices a dead connection within 25 seconds and tries again at most 10 seconds apart for the first 5 minutes, then 30. |
| A workspace on a server is slow to open files | Every file passes through main: check the latency between them. |
| A scheduled backup failed | The owner's activity names why. A server target that is offline is retried at the next slot. |
| Import says the file is damaged | The download or copy was cut off; the checksums did not match. Download it again. |
| Import says the passphrase is wrong | Nothing was created. Try again, or import without one and add secrets by hand. |

## Personal devices

[UCCH Native](native.md) pairs a personal node with one account through a browser approval. Personal nodes are excluded from general workspace placement. Do not enroll a laptop as a shared server to work around a pairing failure. Check the account, server origin, device status and compatible protocol version first.

A personal device refuses everything a server accepts: main cannot start a process, open a terminal, read files or run git on it. It answers for its status, and for work its owner allowed in the desktop app: each request is checked there against that permission, whatever main says. See [Work from the cloud](native.md#work-from-the-cloud). `DELEGATION=false` on main, or on the computer, turns this off. It decides itself which folders sync, see [File sync](native.md).

Revoke a lost device through **Settings → Account → Desktop apps**. Revocation prevents future authenticated connections. It cannot remotely erase an offline filesystem.

Heartbeats can include an optional `gpus` array. Each entry reports the name, utilization in percent and used and total video memory in bytes. Missing tools, unsupported counters and the first sample can leave the field absent. The sampler uses NVIDIA and ROCm command-line tools when installed.

### Desktop releases

The Desktop workflow builds the shell and app layer after CI succeeds on main. Configure GitHub Actions before publishing.

- Optional: set `UCCH_DEFAULT_MAIN` to a server's HTTPS address to pre-fill the app's first question. Without it the person types their own.
- Run `pnpm exec tsx scripts/desktop/sign-manifest.ts --keygen` in a private terminal. Store the private key as the `DESKTOP_RELEASE_KEY` secret and the public key as the `DESKTOP_RELEASE_PUBLIC_KEY` variable. Keep the same key across releases.
- Linux is published without more setup. Windows is built only when the variable `AZURE_SIGNING_ACCOUNT` is set. After its first release, set `WINDOWS_PUBLISHED` in `apps/web/src/lib/desktop-release.ts` so `/download` offers it.
- For Windows, give the signing identity access to the Azure signing certificate profile. Configure secrets `AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and `AZURE_CLIENT_SECRET`. Set variables `AZURE_SIGNING_ENDPOINT`, `AZURE_SIGNING_ACCOUNT`, `AZURE_SIGNING_PROFILE` and `AZURE_SIGNING_PUBLISHER` to match the profile.
- Check each platform job before distributing installers. Windows requires valid Authenticode signatures on the installer and UCCH.exe. Each job runs the packaged app with `--smoke`. The publish job depends on every job that ran.

Use a separate test repository for release drills. Install the first build, run a session, publish a second build and confirm the swap waits until the session finishes. Test rollback with a deliberately unhealthy build and disposable data. Verify the previous version starts and the test thread is still readable. Never point production clients at the drill repository.
