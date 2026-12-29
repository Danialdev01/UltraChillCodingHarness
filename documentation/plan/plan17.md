# Plan 17 — Machines that work as one: connection and delegation at least as good as T3 Code

UCCH can already place work on other servers. The weak points are what happens when a link drops, and that personal computers cannot take part. This plan fixes both. It compares UCCH with T3 Code and T3 Connect, keeps what UCCH does better, and adds what is missing.

## Outcome

When this plan is done:

- A short network cut, or a laptop changing Wi-Fi, does not kill a running agent or its tests.
- An agent on a laptop can hand work to a server, and an agent on a server can hand work to a laptop whose owner allowed it. Uncommitted code travels both ways.
- "Run this somewhere" picks a machine with room. A person can still name one.
- A session can move to another server, or between a computer and the cloud, with its conversation and unfinished code.
- One command shows whether a machine is connected and, if not, why.
- All of it can be started and followed from a browser or phone, through main.

**The main decision: keep the hub.** Every machine dials main. T3's peer-to-peer links are not copied. The reasons are under [Design decisions](#design-decisions).

## Scope and non-goals

**In scope:** headless servers, UCCH Native on Linux and Windows, the link between them and main, `ucch_agent`, automatic placement, moving sessions, install and status commands, metrics.

**Not in scope:**

- Pooling CPU or memory of several machines into one. T3 does not do this either.
- Direct server-to-server or browser-to-server connections (see D1).
- A hosted relay or a UCCH cloud account.
- Driving a Native project in place from the web. Its owner-facing switch is off today; this plan does not turn it on.
- macOS, a native phone app, and servers without Docker.
- Continuing the same agent *process* across a restart of main. The session continues, as today; the step in progress is run again (see D3).
- Chains: a delegated agent cannot delegate further. This is already a rule ([subagents.ts](../../apps/server/src/subagents.ts), `#launch`).

**Related plans.** [Plan 14](plan14.md) built personal devices and lists peer-to-peer sync as "later". [Plan 15](plan15.md) L3a built the restart recovery that this plan extends, and its open Phase 4 (GPU work on personal devices) needs Phase 6 here. No existing plan covers the rest.

## How this was checked

- **Reviewed.** A second agent, acting as solutions architect, checked this plan against the code and approved it with changes. The changes are included; see [Architecture review](#architecture-review).
- UCCH claims come from reading the code on `main` at `f31bb10`. Line numbers are from that commit. Nothing was run on two real machines, except that the failure classifier and the frame size were run locally.
- T3 claims come from the public repository `pingdotgg/t3code` at commit `333a8db` (2026-12-28), read and not run. The latest release is v0.1.18. See [Sources](#sources) for what could not be verified.

## Current state of UCCH

### What works


| Area                  | State                                                                                                            | Where                                                                                                               |
| --------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Link                  | The node dials out on one WebSocket. Calls and streams share it, with flow control.                              | [link.ts:70](../../apps/headless/src/link.ts), [channel.ts:21](../../packages/node-link/src/channel.ts)             |
| Identity              | Ed25519 signature over a fresh 32-byte challenge.                                                                | [registry.ts:179](../../apps/server/src/nodes/registry.ts)                                                          |
| Liveness, main's side | Down after 3 missed heartbeats of 10 s.                                                                          | [node.ts:37](../../packages/protocol/src/node.ts), [registry.ts:247](../../apps/server/src/nodes/registry.ts)       |
| Reconnect             | Backoff from 1 s to 30 s with jitter.                                                                            | [link.ts:171](../../apps/headless/src/link.ts)                                                                      |
| Placement             | Workspace, project, session or one delegated task.                                                               | [index.ts:445](../../apps/server/src/index.ts)                                                                      |
| Delegation            | A snapshot commit holds uncommitted and untracked files. It travels as a git bundle. Results return as a branch. | [repo-transfer.ts:97](../../apps/server/src/nodes/repo-transfer.ts), [index.ts:481](../../apps/server/src/index.ts) |
| Waiting               | Turns for an offline server wait in the queue and do not time out.                                               | [fleet-scheduler.ts:143](../../apps/server/src/fleet-scheduler.ts)                                                  |
| Restart of main       | A background subagent continues on its own session, at most 3 times in 30 minutes.                               | [agent-messaging.ts:241](../../apps/server/src/agent-messaging.ts)                                                  |
| Duplicates            | A repeated call joins the subagent already doing that work.                                                      | [subagents.ts:351](../../apps/server/src/subagents.ts)                                                              |
| Sign-ins              | One vault on main. Logins are sealed to a server's key.                                                          | [credential-vault.ts](../../apps/server/src/nodes/credential-vault.ts)                                              |
| Failover              | A second copy takes over 30 s after the first server is seen to be down.                                         | [placement-control.ts:26](../../apps/server/src/nodes/placement-control.ts)                                         |


### What is missing or wrong

1. **A dropped link kills the agent.** When the socket closes, every running handler is aborted ([channel.ts:502](../../packages/node-link/src/channel.ts)). `proc.spawn` answers an abort with SIGTERM ([proc.ts:120](../../apps/headless/src/services/proc.ts)). A one-second cut can lose a 20-minute test run. Restarting main does the same to every agent on every server.
2. **The recovery is a retry, not a resume.** The turn fails with "claude exited with could not run claude on the server: link closed". The classifier reads that as `crash` (checked by running it), which allows two retries in a row ([turn-retry.ts:17](../../apps/server/src/turn-retry.ts)). A second path continues a cut-off turn when its server returns ([index.ts:5899](../../apps/server/src/index.ts)), but only from memory, so a restart of main forgets it. Terminals have no recovery: a cut kills the shell ([pty.ts:76](../../apps/headless/src/services/pty.ts)).
3. **The node cannot see a dead link.** It sends heartbeats but expects no answer, and sends no WebSocket ping ([link.ts:129](../../apps/headless/src/link.ts)). After sleep or a network change it can hold a dead socket until the operating system gives up. On Linux that can take many minutes (from TCP defaults, not measured here).
4. **Two agents can overlap after failover.** Main fails over after 30 s, while the old server, unaware the link is dead, still runs its agent. The generation fence stops writes that come through main. It does not stop a local process, and it covers only file writes and the journal: `git.exec` and `proc.spawn` are not fenced ([node.ts:565](../../packages/protocol/src/node.ts)). Even a stopped agent can leave work behind, because Claude Code runs each shell command in a session of its own ([process.ts:117](../../packages/providers/src/process.ts)).
5. **The desktop lets main run anything.** A personal device serves the same handlers as a server, including `proc.spawn`, `pty.open` and `git.exec` ([node.ts:166](../../apps/headless/src/node.ts)). Only main's placement rules hold it back ([placement.ts:75](../../apps/server/src/nodes/placement.ts)). The device itself does not refuse. File sync is a second way in. For a project linked the older way, the device uses the folder path main sends without checking it, and syncs `.git` with its config and hooks ([sync-loop.ts:240](../../apps/headless/src/services/sync-loop.ts), [ignore.ts](../../packages/sync/src/ignore.ts)). Folders opened in UCCH Native are safe from this: their path comes from a local file and `.git` is left out.
6. **Remote control has only one half.** Main sends `native.remote` ([remote-control.ts:128](../../apps/server/src/nodes/remote-control.ts)), but no code outside tests handles it on a device. The consent setting always saves "off" ([remote-project.ts:59](../../apps/server/src/nodes/remote-project.ts)).
7. **"Run here" looks incomplete.** The device posts `sync-messages` and `sync-cancel-turn` to the desktop shell ([node.ts:102](../../apps/headless/src/node.ts)). Nothing there consumes them, and the shell passes only `usage-days` from the local server on to the headless process ([runtime.ts:143](../../apps/desktop/src/runtime.ts)). From the code, a session taken by a device would not run its queued messages. **Confirm on a real device.**
8. **Subagents ignore the parent's permission mode.** Every child that is not read-only is set to allow everything ([subagents.ts:635](../../apps/server/src/subagents.ts)). That is defensible in a container. It is not acceptable on a laptop.
9. **The ranking ignores useful figures.** It uses the 1-minute load, not `cpuPercent`. It ignores free run slots. It scores ratios, so 2 idle cores equal 64 idle cores ([placement.ts:85](../../apps/server/src/nodes/placement.ts)). Main always reports `runs: 0` ([index.ts:415](../../apps/server/src/index.ts)). An agent can only use a server that a person names.
10. **A session never moves.** This is built in: a fixed generation of 1 ([store.ts:234](../../apps/server/src/nodes/store.ts)) and a cache that is never cleared ([storage.ts:48](../../apps/server/src/nodes/storage.ts)).
11. **Main does not prove who it is.** The node trusts TLS alone. `ready` is not signed. That is safe on one `https://` address and unsafe with several routes.
12. **Transfers are bigger than needed.** Streams are base64 inside JSON: one 256 KiB piece becomes 349,585 bytes, a factor of 1.33 (measured). Every new clone on a server also receives the project's whole history, because `createClone` names no known commits ([repo-transfer.ts:134](../../apps/server/src/nodes/repo-transfer.ts)).
13. **Text can break at a piece boundary.** Output is decoded piece by piece ([remote-process-host.ts:186](../../apps/server/src/nodes/remote-process-host.ts)), and a piece can end inside a multi-byte character. Read from the code, not reproduced.
14. **`UCCH_DIRECT_URL` does nothing.** It is read and never used. UCCH Connect is switched off in code ([index.ts:752](../../apps/server/src/index.ts)).
15. **A sign-in refreshed while offline is lost on a server.** `writeBack` throws when there is no link, and `release` then deletes the folder ([creds.ts:219](../../apps/headless/src/services/creds.ts)). Personal devices already keep a pending copy. Servers do not. This matters more once agents outlive the link.

## Comparison with T3 Code

"Verified" means read in T3's public documentation or source, not seen working.


| Capability                                 | T3 Code (verified)                                                                                          | UCCH today                                        | Gap                               | Target                                                      |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | --------------------------------- | ----------------------------------------------------------- |
| Shape                                      | Each machine is its own server and database. Clients connect to many.                                       | One hub, one database, one address.               | None. **UCCH is simpler to use.** | Keep.                                                       |
| Reaching a host with no open port          | T3 Connect: a relay brokers sign-in, traffic goes through a Cloudflare tunnel.                              | The node dials out. Main itself needs an address. | Main behind NAT.                  | Document Tailscale. Connect is a decision for the owner.    |
| Several routes per machine                 | LAN, Tailscale, SSH, Connect. The last good one first, then a better one beside it.                         | One address.                                      | Yes.                              | Several addresses of main for nodes and desktops (Phase 9). |
| Dead link detection                        | Probes on wake and network change.                                                                          | Main only.                                        | Yes.                              | Both ends (Phase 1).                                        |
| Work survives a client's disconnect        | Yes. The thread belongs to its host.                                                                        | Browser: yes. Server link: **no**.                | **Largest gap.**                  | Yes, for a set time (Phase 2).                              |
| Agent delegates to another machine         | `delegate_task` over a peer link.                                                                           | `ucch_agent` with `server`.                       | Personal devices.                 | Both directions (Phases 5 and 6).                           |
| What travels                               | Text only. A worktree starts from the remote's default branch.                                              | Uncommitted and untracked files.                  | **UCCH is ahead.**                | Keep, and send only what is new.                            |
| How results return                         | The result text. Code returns through Git.                                                                  | Text, a branch, a file list and the command.      | **UCCH is ahead.**                | Keep.                                                       |
| Follow after restart or loss               | Yes. Waits grow to 5 minutes and it keeps trying.                                                           | Restart: yes. Loss: a retry.                      | Partly.                           | Durable record and cursor (Phase 5).                        |
| Questions from the child                   | Passed to the parent.                                                                                       | Limit choices only. `ucch_message` works.         | Partly.                           | Passed back (Phase 5).                                      |
| Live view                                  | Read-only, relayed.                                                                                         | The child is an ordinary session.                 | **UCCH is ahead** for servers.    | The same for devices.                                       |
| Access levels                              | Five, plus the parent's mode as a ceiling.                                                                  | Children allow everything.                        | Yes.                              | The ceiling in Phase 5, four levels in Phase 6.             |
| Unused links expire                        | 30 days.                                                                                                    | Never.                                            | Yes, for devices.                 | 30 days for grants.                                         |
| Load balancing                             | CPU count, idle CPU, free memory, preference. Skips at 95 % CPU, at 5 % memory, and readings over 15 s old. | A suggestion in the picker.                       | Yes.                              | Automatic, with run slots (Phase 3).                        |
| Machines that are often off                | Learned from uptime, used last.                                                                             | Set by hand (`intermittent`).                     | Small.                            | Keep by hand, used last.                                    |
| Move a thread                              | Conversation, unpushed commits, edits. 50 MB. `.env` stays.                                                 | Whole project or workspace only.                  | Yes.                              | Sessions, without a 50 MB limit (Phases 7 and 8).           |
| Terminal survives a cut                    | Yes. It belongs to its host.                                                                                | No.                                               | Yes.                              | Yes (Phase 2).                                              |
| Delegate while the central service is down | Yes, over Tailscale or LAN: two machines need only each other.                                              | No. Main must be reachable.                       | Accepted.                         | The request is kept and sent when main returns.             |
| Workflow steps on another machine          | Labs feature, a TypeScript script.                                                                          | Not checked against UCCH's runs.                  | Accepted for now.                 | Out of scope. `server: "auto"` covers the common case.      |
| Sign-ins                                   | Separate on each machine.                                                                                   | Once, on main.                                    | **UCCH is ahead.**                | Keep.                                                       |
| Failover                                   | None documented.                                                                                            | Replica and automatic failover.                   | **UCCH is ahead.**                | Keep. Fix the overlap (item 4).                             |
| Command line                               | `t3 up`, `status`, `pair`, `service`, `doctor`.                                                             | An installer script.                              | Yes.                              | `ucch-node` (Phase 4).                                      |
| New-device approval                        | Optional.                                                                                                   | Always, for desktops.                             | None.                             | Keep.                                                       |
| Host limit                                 | 3 free, 10 or 100 when paid.                                                                                | None.                                             | **UCCH is ahead.**                | Keep.                                                       |


**Do not copy from T3:** full access as the default for new work, plain HTTP links on a LAN, sign-ins per machine, separate histories per machine, a hosted identity provider in the path, or paid host limits.

**Corrections to the owner's guide:** T3's desktop and mobile apps now also use LAN and Tailscale on their own when T3 Connect is on. Load balancing also skips stale readings and avoids machines that are often offline.

## Design decisions

### D1. Keep the hub; add addresses, not peers

**Decision.** Files, agents and messages keep flowing through main. A node or desktop may know several addresses *of main* (public, Tailscale, LAN). Servers never connect to each other.

**Why.** Main holds the database, permissions, vault and audit log. A peer link would need a second copy of each. The hub is also why a phone sees everything at one address.

**Cost.** Main carries every byte, which Phase 1 measures. Work on servers stops when main is down, and Phase 2 softens short outages. A laptop cannot start work on a server while main is unreachable, even if the two could reach each other. T3 can. We accept this: a task asked for during the outage is stored and sent later.

**Rejected:**

- *Peer links like T3's.* They add a credential per pair of machines and a separate thread store.
- *Use `UCCH_DIRECT_URL` now.* No measurement shows that main is the bottleneck. Reconsider if Phase 1 shows a bundle or replication transfer limited by main's bandwidth rather than by the slower end.
- *Several routes for the browser.* Cookies belong to one address, so a switch would need a new sign-in. T3's clients avoid this because they hold tokens for each machine.

### D2. Route selection

A node holds an ordered list. The rules:

1. Try the address that worked last. If it is not ready in 3 s, start the next beside it. The first to finish the handshake wins.
2. Look for a better address on wake, on a network change, and every 5 minutes.
3. Switch only when no call is running on the link. Main closes the older connection when a second one arrives ([registry.ts:200](../../apps/server/src/nodes/registry.ts)), so an early switch would interrupt work.
4. An extra address is used only after main proves its identity with a pinned key. Without that, another machine on the LAN could answer as main and run commands.
5. Plain `http://` stays limited to `UCCH_ALLOW_INSECURE_MAIN`. It never replaces a working `https://` route.

This comes last. Tailscale already works as main's single address, and a second address only saves latency.

### D3. Agents outlive the link

**Decision.** A process started by main keeps running for a set time after the link drops. Main attaches to it again and reads on from the exact byte where it stopped.

- `proc.spawn` gains an optional `detach`. On a lost link the node keeps the process. An explicit cancel still stops it at once.
- **Output.** The node keeps the last 1 MiB of each stream, which is the most that can be in flight ([node.ts:34](../../packages/protocol/src/node.ts)), plus everything written while detached, up to 64 MiB on disk. At the cap it stops reading, so the process waits on its pipe. This needs a new pause and resume in `HostProcessHost`. Today it reads as fast as it can into a queue with no limit ([process.ts:159](../../packages/providers/src/process.ts)).
- **Input.** Main numbers the input bytes and keeps them until the node confirms them. Today it keeps nothing after sending ([channel.ts:210](../../packages/node-link/src/channel.ts)). `proc.attach` says which output bytes main has; the reply says which input bytes the node has. If the two do not fit together, the process is stopped and today's retry is used.
- **How long.** 10 minutes. For a workspace with a second copy, 25 s, counted on the node's own clock from when it *sent* the last ping that main answered. Everything must be dead, including the 2 s stop grace, before the 30 s failover.
- **Dead means the whole run.** A signal to the process group is not enough (item 4). Put each run in its own cgroup where the container allows it. Otherwise mark each run with an id in its environment, find every process that carries it in `/proc`, and repeat until none is left. If the node cannot confirm this, it says so on reconnect and main keeps the old copy's changes as a conflict, as failover does today. Processes that a program starts with a cleaned environment escape the second method, so prefer the first.
- **Fence processes too.** `git.exec`, `proc.spawn` and `pty.open` carry the generation and are refused when it is old.
- **Revoked or disabled.** On close codes 4401 and 4403 the node kills every run at once. Today `onRevoked` only deletes sign-ins ([node.ts:256](../../apps/headless/src/node.ts)); the dropped link did the killing.
- **Sign-ins.** Servers seal and keep a refreshed login that could not be sent, and send it on reconnect, as personal devices do. Without this, D3 would lose more logins than today (item 15).
- **Terminals.** The same, with a fixed buffer of the last 256 KiB that drops the oldest output. A shell must never block because nobody is watching.
- **After a restart of main.** Main asks each node for its running processes before it sends new work there, and stops those it does not know. Until then the scheduler treats the server as offline. The turn then continues on its session, as today. Terminals are attached again if main still lists them.
- **Agent tools during a cut.** New tool calls wait up to 60 s. A call cut off mid-way is sent again with the same request id, and main answers it once. A foreground subagent is not cancelled by a cut.

**Rejected:**

- *Only retry faster.* It still loses the running command.
- *Move the whole turn engine to the node*, as T3 does. That would split the event log and the scheduler.
- *Reattach after main restarts.* The parser's state is in main's memory. Replaying from the start risks duplicate events. Consider it later if metrics show many steps lost to deploys.

### D4. A device runs delegated work as its own session

There are two ways to run work on a laptop:


|                         | A. Main drives it like a server            | B. The desktop's own server runs an ordinary session |
| ----------------------- | ------------------------------------------ | ---------------------------------------------------- |
| Reuse                   | Placement, live view                       | The same server code on both ends                    |
| Link drops              | Depends on D3                              | The device carries on                                |
| Windows and agent paths | Main's paths and `PATH` must be translated | Already solved locally                               |
| Who enforces limits     | Main                                       | **The device**                                       |
| Sign-ins                | Sent from the vault                        | The device's own                                     |


**Decision: B.** The deciding point is enforcement. A computer's owner should not have to trust main to keep a promise. The desktop already runs the `apps/server` bundle, so one new `delegation` module serves both directions: a server hosting work for a laptop, and a laptop hosting work for a server.

Servers keep today's method, where main drives the session directly. It is simpler, and D3 covers its weakness.

**A mirror session on the asking side.** `agent_runs.child_thread_id` must point at a local thread ([schema.ts:2110](../../packages/db/src/schema.ts)). So the asking side creates a normal child thread and copies the remote events into it. The transcript, live view, `ucch_agent_status` and `ucch_session_read` then work unchanged.

### D5. Consent and access levels for devices

Off by default. The owner turns it on **in the desktop app only**, never from the web. The device keeps the setting and main holds a copy for display.


| Level     | UCCH mode it maps to | Meaning                                          |
| --------- | -------------------- | ------------------------------------------------ |
| Read only | `readOnly`           | Reads and searches. No edits.                    |
| Ask       | `strict`             | Every edit and command asks. **Default.**        |
| Edit      | `normal`             | Edits and ordinary commands run. Risky ones ask. |
| Full      | `allow_all`          | Nothing asks. Shows a warning when chosen.       |


- **The lower one wins:** the grant's level or the parent's mode.
- Each grant has a scope (one project or all), a limit on tasks at once (default 1), and ends after 30 unused days.
- Each task asks first, unless the owner chose "Allow without asking". An unanswered request ends after 10 minutes, and the agent is told.
- Work runs in a separate clone in UCCH's data folder, never in the owner's own folder.
- Only the device's owner can send work to it. Workspace members cannot, in this plan.

**Be honest in the interface.** Below Full, the limit depends on the agent program's own permission system. It is not a sandbox. Commands run as the owner's user and can read that user's files. The consent screen says so.

**Rejected:** approval from a phone by default. Someone who stole the web session could then approve their own request. The owner can turn it on per grant.

### D6. One durable delegation record

```
requested → waiting_consent → sending → running ⇄ waiting_answer → returning → done
```


| Event                                                  | From                           | To                                                         |
| ------------------------------------------------------ | ------------------------------ | ---------------------------------------------------------- |
| Owner says no, or no grant                             | `requested`, `waiting_consent` | `refused`                                                  |
| No answer to consent in 10 minutes, or deadline passed | any open state                 | `expired`                                                  |
| Stop pressed                                           | any open state                 | `cancelling`, then `cancelled` once the host confirms      |
| Task finishes before the stop arrives                  | `cancelling`                   | `done`, and the result is kept                             |
| Host offline                                           | any open state                 | No change. The card shows "waiting for *machine*".         |
| Host revoked or removed                                | any open state                 | `failed`, reason `revoked`. The host kills the run itself. |
| Host lost its data                                     | any open state                 | `failed`, reason `not_found`                               |
| Parent archived                                        | any open state                 | No change. The result waits in the session.                |
| Parent deleted                                         | any open state                 | `cancelling`, and no wake                                  |


`done`, `refused`, `expired`, `cancelled` and `failed` are final.

- **It outlives the chat.** `agent_runs` is deleted with its thread ([schema.ts:2109](../../packages/db/src/schema.ts)). `delegations` must not be: its thread columns become empty instead, so a cancel can still reach the host.
- **One id, made by the asking side.** Every step can be repeated with it. A repeated start returns the session that already exists.
- **Cursor.** The host numbers its events. The asking side stores each event and the new cursor in one transaction, so nothing is lost or doubled.
- **Retry.** Waits grow from 2 s to 5 minutes and do not run out. The task ends only on a real answer: revoked, not found, cancelled, or a deadline (default 24 hours).
- **Questions.** A question about the task goes to the parent agent. A permission request goes to a person, never to an agent.
- **Results are data.** A result or question from another machine is marked as untrusted text when it enters the parent. It can never answer a permission request, change an access level or grant anything.
- **The parent's mode is the ceiling, from the first release.** The asking side sends its mode, and the *host* applies it and records the level it used. A laptop session in Ask mode must not get an agent on a server that allows everything.
- **Cancel while offline** is stored and sent on reconnect. The card says "Stopping when *laptop* is back".
- **Wake.** The existing completion message starts the parent's next turn ([subagents.ts:429](../../apps/server/src/subagents.ts)).
- **Result.** A bundle of the commits, on a branch. Nothing is merged. The host keeps its clone until the asking side confirms, plus one day.

For laptop to server, the cloud project is found in this order: the sync link, the same repository address, the same first commit. None or several gives an error that lists the choices and offers **Import to cloud**. It never guesses.

### D7. Automatic placement

`server: "auto"` for agents, and **Automatic** in the session picker.

- **Leave out:** everything `rank()` already blocks, personal devices, readings older than 30 s, CPU at 95 % or more, memory free at 5 % or less, and servers with no free run slot.
- **Score:** `preference × idle cores × free memory share × free slot share`. Preference is Prefer 2, Normal 1, Less often 0.5, or Manual only 0.
- **Stay home unless it helps.** The session's own server counts 1.5 times, because a move costs a clone.
- **Reserve.** Each choice counts as a run at once. Without this, five subagents started together would all pick the same server before its next heartbeat.
- `always_on` servers come first. Intermittent ones are used only when no other can take the work.
- The answer says which server was chosen and why, in the card and to the agent.

Leaving `server` out still means "where I am". T3 also requires a choice.

**Rejected:** changing today's default to automatic. Ignored files such as `.env` are not in a clone, so some tasks would start failing without warning.

### D8. Moving a session

**Between servers.** Wait for the turn to end, hold new ones, send commits and a snapshot, check them, then switch in one transaction and raise the generation. A failure before the switch changes nothing. The old copy goes a day later through `placement_cleanups`. This follows `ProjectMover` ([project-move.ts](../../apps/server/src/nodes/project-move.ts)).

- Uncommitted work is uncommitted on arrival. What was staged and what was not is merged into one set of changes, and the dialog says so.
- The agent program's own transcript is copied when possible. Otherwise the session starts again from UCCH's handoff brief, as when switching harness.
- Refused while subagents run, or when other sessions share its folder. The reason is shown.
- The source keeps a marker with the new generation until its copy is deleted. Otherwise it would forget the session at the next connect and accept old calls again: with no entry, any generation passes ([state.ts:58](../../apps/headless/src/state.ts)).

**Between a computer and the cloud.** The same record as D6, with `kind = move` and the conversation included. Two databases cannot switch in one transaction, so the order matters:


| Step               | Source                         | Target                    | If it stops here                                          |
| ------------------ | ------------------------------ | ------------------------- | --------------------------------------------------------- |
| 1. `prepared`      | Writable                       | Complete copy, cannot run | Drop the target copy. Nothing changed.                    |
| 2. `source_sealed` | Read-only                      | Cannot run                | **Continue here** unseals the source                      |
| 3. `committing`    | Read-only                      | May be active             | Ask again until the target answers. No **Continue here**. |
| 4. `active`        | Read-only, links to the target | Writable                  | Finished                                                  |


From step 3 the source can become writable only if the target has stored and confirmed an abort. If the target is lost for good, a person can choose **Make a copy here**, which starts a *new* session from the source and says that the other may still exist.

**`.env` and other ignored files stay behind.** The dialog lists their names only. The person may tick files to copy. There is no fixed size limit. A move over 500 MB asks first, and one that would break the target's disk reserve is refused.

### D9. Commands and first-time setup

A small `ucch-node` command, installed by the script that main already serves. It calls Docker Compose and reads a status file that the node writes.


| T3             | UCCH                                                                                                         |
| -------------- | ------------------------------------------------------------------------------------------------------------ |
| `t3 up`        | `ucch-node up --main https://…`: installs, prints a short code and link, and connects once an admin approves |
| `t3 status`    | `ucch-node status [--json]`                                                                                  |
| `t3 pair`      | Not needed for servers. Phones already use **Pair a device**.                                                |
| `t3 service …` | `ucch-node restart`, `logs`, `uninstall`                                                                     |
| `t3 doctor`    | `ucch-node doctor`: DNS, TLS, clock, WebSocket, version, disk, Docker                                        |


The code uses the device sign-in flow that exists ([device-routes.ts](../../apps/server/src/nodes/device-routes.ts)) with a new `server-node` scope that only a server admin can approve. Today's one-line token install stays.

## Protocol, database and API

### Protocol

**Keep `NODE_PROTOCOL` at 1.** Main refuses any other number ([registry.ts:168](../../apps/server/src/nodes/registry.ts)), so raising it would disconnect every older server at once. New features use names in `hello.capabilities` and a new optional `ready.features`. Both sides already ignore unknown fields and drop unknown frames.


| Addition                                                                                       | Direction                | Feature name    |
| ---------------------------------------------------------------------------------------------- | ------------------------ | --------------- |
| WebSocket ping by the node; `heartbeat_ack` frame                                              | node → main; main → node | none; `ack`     |
| `proc.spawn.detach`, `proc.attach`, `proc.list`                                                | main → node              | `proc-attach`   |
| `delegate.offer`, `.put`, `.start`, `.follow`, `.send`, `.answer`, `.cancel`, `.fetch`, `.ack` | both                     | `delegate`      |
| `transcript.get`, `transcript.put`                                                             | main → node              | `transcript`    |
| `hello.mainNonce`, `challenge.mainKey`, `challenge.mainSig`, `ready.routes`                    | handshake                | `main-identity` |
| Binary stream frames                                                                           | both                     | `binary`        |


`MAIN_TO_NODE` is computed as "everything a node may not call" ([node.ts:560](../../packages/protocol/src/node.ts)). Methods that work both ways need an explicit third set.

### Database

All changes only add. Take the next free migration number when each phase lands (0102 today). They run on PostgreSQL and on PGlite.

- `delegations`: `id`, `role` (`origin` or `host`), `kind` (`task` or `move`), `agent_run_id`, `thread_id` (both are set to null on delete), `peer_node_id`, `remote_thread_id`, `state`, `access`, `base_sha`, `result_sha`, `cursor`, `attempts`, `next_attempt_at`, `deadline_at`, `error`, timestamps. The key is (`id`, `role`).
- `delegation_grants`: `id`, `node_id`, `owner_user_id`, `project_id` (null for all), `access`, `ask_each_time`, `remote_approval`, `max_concurrent`, `last_used_at`, `expires_at`, `revoked_at`. The device's row decides. Main's is a copy.
- `threads.placement_generation`, default 1.
- `nodes.placement_weight`, default `normal`.
- `server_settings.node_identity`, encrypted with `SECRET_KEY`, and extra addresses in the existing `address` column.

### API

- `ucch_agent.server` accepts `auto`, or one of your own devices by name. The result includes the machine and the reason.
- `POST /api/sessions/:hash/move`, and `GET` for its progress.
- `GET` and `POST /api/account/device-nodes/:id/grants`. The web may read and revoke. It cannot create.
- `POST /api/nodes/server/start`, `/poll` and `/approve` for `ucch-node up`.

### Older and newer versions together


| Main | Node or device | Result                                                                                                                                       |
| ---- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| New  | Old            | No `proc-attach`: a cut ends the process and the turn is retried, as today. Not offered for moves or delegation. Shows **Update available**. |
| Old  | New            | Pings are answered by the WebSocket library. The node sees no features and behaves as today.                                                 |
| New  | New            | Everything.                                                                                                                                  |


**Rollback.** Each phase has a server setting that turns it off, and no migration removes anything. Turning a feature off stops new use. Work under way finishes or is cancelled with a clear reason. Old code ignores the new tables and columns. It still finds a moved session, because it reads `threads.node_id`. It then uses generation 1 again: a node takes main's numbers on every connect ([state.ts](../../apps/headless/src/state.ts), `replaceAll`). So finish or cancel every move before rolling back past Phase 7. Test this rollback.

## Security


| Threat                                                  | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Main is taken over and used to reach laptops            | The device refuses `proc.*`, `pty.*`, `fs.*`, `git.*` and `tcp.*` from main, syncs only folders approved on the device, and never takes `.git/config` or `.git/hooks` from main (Phase 1). Later, `delegate.*` starts work under a grant that lives on the device. What stays possible: main can change files in a synced folder, and the owner may then run them. App updates are signed separately. A grant set to Full without asking is still full access. |
| A stolen web session sends work to a laptop             | Grants are made only on the device, and each task asks there by default.                                                                                                                                                                                                                                                                                                                                                                                       |
| A false main on the LAN or behind a changed address     | A main key, pinned on first join. An existing node pins it only over its present `https://` address. No proof, no extra route.                                                                                                                                                                                                                                                                                                                                 |
| A stolen laptop                                         | Sign out the device: its key is refused, grants end and cached sign-ins are wiped at the next contact. What is on its disk stays there.                                                                                                                                                                                                                                                                                                                        |
| A malicious repository or task text                     | The task is data in a separate clone. Git hooks are off in transfers, as today. The access level limits commands.                                                                                                                                                                                                                                                                                                                                              |
| A server hands back harmful code                        | It arrives as a branch and is never merged by itself. Bundles are checked and may write only the expected ref.                                                                                                                                                                                                                                                                                                                                                 |
| A result tells the parent agent to do something harmful | It is marked as untrusted data and cannot approve anything. The parent's own mode still limits what it does. This lowers the risk and does not remove it.                                                                                                                                                                                                                                                                                                      |
| A low-access session gains more by delegating           | The host applies the parent's mode as the ceiling (Phase 5).                                                                                                                                                                                                                                                                                                                                                                                                   |
| One user reaching another's device                      | The owner is checked on main **and** on the device.                                                                                                                                                                                                                                                                                                                                                                                                            |


- **Credentials.** No new long-lived tokens. Machines keep their Ed25519 key, and a grant is a row rather than a secret. A device uses its own sign-ins for work it hosts.
- **Revoked while offline.** A detached agent on a server that cannot be reached can run until its time ends: 10 minutes at most. When the server does reach main and is refused, it kills its runs at once. A delegated session on a device can run until it reconnects. Both are written in the documentation.
- **Secrets.** Ignored files never travel by default. Before a laptop sends code, files that look like secrets but are *not* ignored are listed and need agreement, as Import to cloud does. Task text and file names are never logged.
- **Audit.** Grant made, changed or revoked; task offered, accepted, refused, finished or cancelled; session moved; secret file copied (name only); route added. Kept on main, and on the device for what it hosted.
- **What main sees.** A mirrored session stores the conversation on main, including any code quoted in it. The consent screen says so.
- **Shared servers.** [Plan 8](plan8.md)'s P0 finding still holds: users on one server share an operating-system identity. This plan does not fix it. It is one reason that members cannot target each other's devices.

## Observability

Add to the existing `/metrics` registry ([metrics.ts](../../apps/server/src/metrics.ts)). Labels are the node's id and small fixed sets, never project names.

- `ucch_node_link_up`, `ucch_node_link_rtt_seconds`, `ucch_node_link_down_total{reason}`, `ucch_node_link_outage_seconds`
- `ucch_node_link_bytes_total{direction,kind}`, for payload and for wire bytes
- `ucch_node_runs_detached`, `ucch_node_run_attach_total{result}`
- `ucch_placement_choices_total{choice,reason}`
- `ucch_delegations{state}`, `ucch_delegation_seconds{phase}`, `ucch_session_move_seconds{phase}`

**For people:** the Servers page shows latency, the last disconnect and its reason. A session shows "Reconnecting to *worker-2*. The agent is still running." A delegation card shows its state, machine and waiting time.

## Performance targets

If a target proves wrong, change it here with the reason.

Measured on 29 December 2026 with `UCCH_MEASURE=1 pnpm exec vitest run tests/nodes/link-figures.test.ts`, everything on one busy 6-core machine through the fault proxy:

- Dead link noticed: 23.4 s for all of 20 nodes. **Met.**
- After a 5 s cut, 100 links: 95 % back in 1.7 s. **Met.**
- After a 2-minute cut, 100 links: 95 % back in 8.3 s, all in 9.8 s. **Met.**
- One output line: about 5 ms on top of the network at the median. At 95 % it was 19 to 66 ms, against 8 to 18 ms with no link at all. **Not confirmed**: main, node, proxy and process shared one loaded machine. Measure again between two real ones.


| Measure                                                 | Today                   | Target                                                                                     | How it is measured                                            |
| ------------------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| Node notices a dead link                                | No limit of its own     | 25 s or less                                                                               | Drop packets without closing the socket. Time to `onDown`.    |
| Reconnect after a 5 s cut                               | Not measured            | 95 % within 3 s of the network's return                                                    | 100 cuts through a test proxy                                 |
| Reconnect after a 2-minute cut                          | Up to 30 s of backoff   | 95 % within 10 s                                                                           | The same                                                      |
| Runs that survive a cut of 60 s or less, no second copy | 0 %                     | 100 %, same process, output identical byte for byte                                        | A script prints numbered lines. Compare hashes over 200 runs. |
| The same, workspace with a second copy                  | 0 %                     | 100 % for cuts of 20 s or less. After 25 s, no process of the run is left before failover. | The same, with a background shell command in each run         |
| Added delay of one output line                          | Not measured            | 95 % within half the round trip + 20 ms                                                    | Time stamps in the harness, with 0, 50 and 150 ms added       |
| Wire bytes per payload byte, bulk                       | 1.33                    | 1.02 or less                                                                               | Byte counters on a 100 MB transfer                            |
| Second delegation of one project to one machine         | The whole history again | New objects + 5 % at most                                                                  | Bundle size against `git count-objects`                       |
| Choosing a server                                       | Not measured            | 95 % within 50 ms, 20 servers                                                              | Unit benchmark                                                |
| Result reaches the parent after reconnect               | Not applicable          | 95 % within 5 s                                                                            | Harness, with the link cut at the finish                      |
| Session paused during a move                            | Not applicable          | 95 % within 15 s for changes under 10 MB                                                   | Move metrics                                                  |


## Phases

Each phase ships by itself. Update [nodes.md](../nodes.md), [native.md](../native.md) and the spec in the same change.

### Phase 1 — A link that knows it is dead, and a device that says no

Small, safe, and needed by everything else.

- [x] Node: ping every 10 s and close after 25 s without an answer. Use `heartbeat_ack` when main offers it, because a proxy may answer pings by itself. [link.ts](../../apps/headless/src/link.ts), [node.ts](../../packages/protocol/src/node.ts), [registry.ts](../../apps/server/src/nodes/registry.ts).
- [x] Node: cap the backoff at 10 s for the first 5 minutes, then 30 s.
- [x] Desktop: on wake and network change, tell the headless process to check the link at once. [main.ts:158](../../apps/desktop/src/main.ts), [runtime.ts](../../apps/desktop/src/runtime.ts), [shell-port.ts](../../apps/headless/src/shell-port.ts).
- [x] Device: serve only an allowlist when `kind` is `personal`: `creds.*`, `node.info` and `native.remote`. First list every call main makes to a personal node, so sync and sign-in keep working. [node.ts:166](../../apps/headless/src/node.ts).
- [x] Device: sync only folders approved in the desktop app and stored on the device, for every kind of link. Never pull `.git/config` or `.git/hooks`. Existing links ask once. [sync-loop.ts:240](../../apps/headless/src/services/sync-loop.ts), [ignore.ts](../../packages/sync/src/ignore.ts).
- [x] Decode output with `StringDecoder`. [remote-process-host.ts](../../apps/server/src/nodes/remote-process-host.ts).
- [x] Link metrics, and latency and last disconnect on the Servers page.
- [x] A fault proxy for tests: cut, freeze, delay. `tests/nodes/fault-link.ts`. Record the starting values in this plan.
- [x] Correct [agent-coordination.md](../agent-coordination.md): it says a restart always fails child runs. Check item 7 on a real device and file what is found.

**Tests:** `link.test.ts` (frozen socket, wake, backoff), a personal node refusing each blocked method, main sending a folder nobody approved, a changed git hook on main, an old node with a new main and the reverse, a multi-byte character split across pieces.
**Accept when:** pulling a server's network cable makes both ends report it within 35 s; a laptop is online within 10 s of waking; calling `proc.spawn` on a personal device returns `EUNSUPPORTED` and starts nothing; a sync path the owner did not approve is neither read nor written.

**As built.**

- The answer to a check is a frame pair of its own, `probe` and `probe_ack`, in both directions, instead of `heartbeat_ack`. It gives the round trip as well. An older main is watched by WebSocket pongs.
- A personal device serves only `node.info` and `native.remote`. Main makes no `creds.*` calls to a personal device; sign-in goes the other way.
- Not done: item 7 ("Run here" on a real device) and pulling a real cable or closing a real lid. They need a device. The tests freeze and cut a real socket instead.

### Phase 2 — Agents survive a dropped link

- [x] `services/run-spool.ts` on the node: kept bytes per stream, disk spool, 64 MiB cap, exit status kept until read.
- [x] `detach`, `proc.attach`, `proc.list`. Tell a lost link from a cancel in [proc.ts](../../apps/headless/src/services/proc.ts).
- [x] Main: `remoteChild` waits for the server and attaches again. A stop pressed during the cut is sent first. [remote-process-host.ts:166](../../apps/server/src/nodes/remote-process-host.ts). The native loop's commands in [remote-executor.ts](../../apps/server/src/nodes/remote-executor.ts) do the same.
- [x] On connect, main compares running processes and stops unknown ones before the scheduler counts the server as online. [index.ts:1055](../../apps/server/src/index.ts), [fleet-scheduler.ts](../../apps/server/src/fleet-scheduler.ts).
- [x] Pause and resume in [process.ts](../../packages/providers/src/process.ts), and an input buffer on main that is trimmed as the node confirms.
- [x] Kill a whole run, not only its process group. Check first whether the node's container can create cgroups.
- [x] The 25 s limit for replicated workspaces, sent with each spawn. The generation on `git.exec`, `proc.spawn` and `pty.open`.
- [x] Kill all runs on close codes 4401 and 4403. [node.ts:256](../../apps/headless/src/node.ts).
- [x] Keep and resend refreshed sign-ins on servers. [creds.ts](../../apps/headless/src/services/creds.ts).
- [x] Terminals attach again. [pty.ts](../../apps/headless/src/services/pty.ts), [remote-terminal.ts](../../apps/server/src/nodes/remote-terminal.ts). This can ship after the agent part.
- [x] Bridge: hold new tool calls for up to 60 s, add request ids, answer repeats once, and keep a foreground subagent alive. [bridge-relay.ts](../../apps/headless/src/bridge-relay.ts), [bridge-leases.ts:304](../../apps/server/src/bridge-leases.ts), `packages/omp-bridge`.
- [x] Remove the overlap with `waitingForServer` ([index.ts:5899](../../apps/server/src/index.ts)): one recovery per turn, and it survives a restart.
- [x] Session status "Reconnecting to …" in the chat and sidebar.

**Tests:** 200 random cuts with matching hashes; a cut during input, during a permission question and during a tool call; the spool cap; stop during a cut; main restarted mid-run leaves no orphan; failover leaves no process of the old run, background shell commands included; a sign-in refreshed during a cut reaches main; a server revoked during a run stops it at once.
**Accept when:** a 5-minute test run on a server finishes with one process id after a 60 s network cut, and its chat shows no failed turn. Restarting main leaves no agent process unknown to it.

**As built.**

- The limit for replicated workspaces is sent as a list (`proc.fence`) when a server connects and when a placement changes, not with each spawn. A workspace that gets a second copy while an agent runs is then covered too.
- A run is marked in its environment and found in `/proc`. A node's container cannot create cgroups. A process that empties its environment after its parent has died escapes, as D3 says.
- `waitingForServer` is gone. A turn whose run could not be resumed is tried again by `turn-retry.ts`, which is stored and survives a restart.
- `NODE_DETACH=false` on main turns the phase off.
- Found and fixed on the way: output went out as one frame per line, so reconnecting with 40 busy agents took 7 to 9 s. It is sent in blocks now and takes about 1.4 s.

### Phase 3 — Automatic choice of server

- [x] `chooseServer()` beside `rank()`, as a pure function with D7's rules. [placement.ts](../../apps/server/src/nodes/placement.ts).
- [x] Real figures for main: its running turns, CPU percent, and the container's memory limit. [index.ts:404](../../apps/server/src/index.ts).
- [x] Reservations in `FleetScheduler`, released when the turn starts or fails.
- [x] `auto` in `ucch_agent` for the bridge, OMP and the native loop: [coordination.ts](../../packages/agent/src/tools/coordination.ts), [agent.ts](../../packages/omp-bridge/src/tools/agent.ts), [model-routing.ts:274](../../packages/protocol/src/model-routing.ts), [index.ts:464](../../apps/server/src/index.ts).
- [x] **Automatic** in the session picker, and a preference per server on the Servers page.
- [x] Tell the agent which ignored files, by name, are not in the clone.
- [x] Keep one bare copy of a project's commits on each server that ran it, so a later clone receives only new commits. Clean it up with the project. [repo-transfer.ts:122](../../apps/server/src/nodes/repo-transfer.ts), `placement_cleanups`.

**Tests:** a table of cases for the choice; five starts at once spread over two equal servers; stale readings; a second clone whose bundle holds only new commits; the home bonus; no server free gives a clear error or waits at home.
**Accept when:** with main at 95 % CPU and one idle server, a task sent with `auto` runs on the idle server and its card says why.

**As built.** The kept copy is at `.repos/<server>/<project>.git` and remembers the last commit of up to 20 base branches. A damaged one is thrown away and the clone gets everything. Free places are what main's own scheduler counts, not the number in the heartbeat, which also includes commands. A place is held until the subagent's turn asks for its slot, at most 10 minutes. When no server has room, the work waits at home; it is not an error.

### Phase 4 — Install, status and doctor

- [x] The node writes `run/status.json`: state, address, latency, last error, version, runs.
- [x] `ucch-node` with `up`, `status`, `doctor`, `logs`, `update`, `restart`, `uninstall`. Served and installed by [install.ts](../../apps/server/src/nodes/install.ts). The Windows script gets the same commands.
- [x] `server-node` sign-in scope and an approval page that shows name, system, address and code. Admins only.
- [x] Desktop: the same checks under **Settings → This computer**, with **Copy report**. No names of projects or paths in it.
- [ ] A page on using Tailscale Serve as main's address. Test it before writing it as fact.

**Tests:** each doctor failure with a fake; a code that expired, was used, or was approved by a non-admin; `status --json` against a schema.
**Accept when:** a clean Linux VPS joins with one command and one approval, with no token copied. With DNS broken, `doctor` names DNS.

**As built.** The command is a thin script over Docker Compose ([node-command.ts](../../apps/server/src/nodes/node-command.ts)); `status`, `doctor` and the wait for approval run in the node's own build ([cli.ts](../../apps/headless/src/cli.ts), [doctor.ts](../../apps/headless/src/doctor.ts)), so the desktop uses the same checks. The script looks for the commands in a build before it calls them, because an older build ignores its arguments and would start a second node. Approving a server needs the admin's password again, as a join token does. A server that main removed makes new keys and joins as a new one. `up` on a machine that has nothing is the installer's one line; there is no separate download.

**Checked:** the join end to end with main's real routes and a real node; the approval against a real database; both installers and `ucch-node.ps1` run with a pretend Docker (PowerShell 7 on Linux). **Not checked:** a real VPS, a real Docker build, Windows PowerShell 5.1 on Windows, the packaged desktop app, and the two pages by eye. The Tailscale page is not written: there is no tailnet here to test it on.

### Phase 5 — Durable delegation, and laptop to server

Needs Phase 1. It uses Phase 3's bare copy to send less. Without it, it sends the full history, so Phase 3 is not a hard requirement.

- [x] `packages/protocol/src/delegation.ts`: states, access levels, methods, limits. A set of two-way methods in [node.ts](../../packages/protocol/src/node.ts).
- [x] `apps/server/src/delegation/`: `host.ts`, `client.ts`, `store.ts`, `mirror.ts`. The migration for `delegations`.
- [x] Desktop relay between the local server and the headless process, as [router-relay.ts](../../apps/desktop/src/router-relay.ts) does for model requests. Fixed message types and no address from the page.
- [x] Send only missing commits, using Phase 3's bare copy: `delegate.offer` lists what each side has. Reuse `snapshotCommit` and `sendCommit`.
- [x] Find the cloud project as in D6, and check for secret-looking files before the first send.
- [x] `ucch_agent` on a laptop lists and accepts cloud servers and `auto`.
- [x] The parent's mode as the ceiling, applied and recorded by the host. Replace the fixed allow-all for this path. [subagents.ts:635](../../apps/server/src/subagents.ts).
- [x] Mark results and questions from another machine as untrusted. [subagents.ts:429](../../apps/server/src/subagents.ts).
- [x] Questions to the parent, permission requests to the person, cancel while offline.
- [x] Card states in [subagent-card.tsx](../../apps/web/src/components/subagent-card.tsx).

**Tests:** every row of D6's table; each parent mode against the level the host used; a result that tries to approve a permission request; a parent deleted while the host is offline; kill either side at every state and continue; repeat every call; 1,000 events with cuts give the same transcript; two repositories that match; a finished task while the laptop sleeps.
**Accept when:** a laptop session with uncommitted edits sends "run the tests on worker-1", the laptop sleeps during the run, and after waking the parent continues by itself with the result and a branch.

**As built.** One row per side and one loop on the asking side, which repeats calls until each is answered ([client.ts](../../apps/server/src/delegation/client.ts), [host.ts](../../apps/server/src/delegation/host.ts)). The host's session is an ordinary one in a clone of its own. Its events are copied through an allow-list, and copied turns carry no usage, so nothing is counted twice. `DELEGATION=false` turns it off.

**Checked:** every step cut, repeated and restarted between two servers with separate databases in one process, over a link that can be cut. **Not checked:** a real laptop that sleeps, and the packaged desktop app against a real cloud server.

### Phase 6 — Server to laptop, with consent

Needs Phases 1 and 5.

- [x] `delegation_grants` and the settings page in the desktop app, behind the launch secret as in [remote-project.ts](../../apps/server/src/nodes/remote-project.ts).
- [x] The device checks owner, grant, scope, level and limit for every `delegate.*` call.
- [x] Consent notice in the app and as a system notification: who, which project, level, size, and what main will store.
- [x] Add the grant's level to Phase 5's ceiling: the lower one wins.
- [x] **Run on → My computer** for a new session from the browser or phone. Messages go through `delegate.send`. Settle "Run here" (item 7) here: remove it or put `sync.queue` under the same grant.
- [x] A tray entry while others' work runs, with **Stop all**.
- [x] List a device's abilities (GPU, Windows) to the agent, so plan 15 Phase 4 can use them.

**Tests:** every level against every parent mode; revoked, expired and out-of-scope grants; a request from another user; main sending `delegate.start` without a grant; Windows paths; consent that times out.
**Accept when:** from a phone, the owner starts a session on their laptop, approves it on the laptop and watches it live. With no grant the same request starts nothing and says what to turn on.

**As built.** Grants live on the computer and are checked there on every call; main has a copy only to show them ([grants.ts](../../apps/server/src/delegation/grants.ts)). The unused remote-control route is removed. **Run here** (item 7) is removed too: nothing on the computer took the messages it was handed, so the session stood still. The route now refuses it, and **Run on server** still brings back a session handed over before.

**Not checked:** a real phone and laptop, system notifications, and Windows.

### Phase 7 — Move a session between servers

- [x] `threads.placement_generation` in place of the constant, and `forgetSession` in [storage.ts](../../apps/server/src/nodes/storage.ts).
- [x] `session-move.ts`, following [project-move.ts](../../apps/server/src/nodes/project-move.ts): worktree to clone, clone to clone, and clone back to worktree.
- [x] `transcript.get` and `transcript.put`, with the handoff brief as the fallback.
- [x] **Move to another server** in the session menu, "after this turn" when it is running, and progress on the session.
- [x] The marker on the source from D8.

**Tests:** a failure injected at each step changes nothing; an old call to the source after it reconnects is refused; staged, unstaged, deleted, renamed and untracked files; submodules and Git LFS are moved correctly or refused with a reason; terminals and previews afterwards.
**Accept when:** a session with uncommitted work moves from main to a server and back, `git status` lists the same files, and the agent's next answer knows the earlier conversation.

**As built.** [session-move.ts](../../apps/server/src/nodes/session-move.ts) and [session-transfer.ts](../../apps/server/src/nodes/session-transfer.ts). The switch is the event `thread.moved`. The marker is sent by main with each server's placements while the old copy waits to be deleted, so the node's own state file did not change. The menu entry is **Move…**, which lists servers and, since Phase 8, the person's computers. `SESSION_MOVE=false` turns it off.

**Not checked:** two real machines.

### Phase 8 — Move a session between a computer and the cloud

Needs Phases 5, 6 and 7.

- [x] `kind = move`: conversation, commits and edits in one durable delegation.
- [x] Import events with new numbers given by the target. Reuse the checks in [sync/routes.ts](../../apps/server/src/sync/routes.ts).
- [x] The old copy is read-only, with **Open there** and **Continue here** only in the steps where D8 allows it.
- [x] Ignored files listed by name, and copied only when ticked.
- [x] **Move to cloud** on the tray and session menu, for closing the laptop.

**Tests:** a cut at each step leaves at most one writable copy, also when only the target's reply is lost; long conversations; a branch that already exists on the target; a full disk.
**Accept when:** a laptop session moves to the cloud, the laptop is shut down, and the work goes on from a phone. At no point can both copies run.

**As built.** A move is a delegation with `kind = move` ([leave.ts](../../apps/server/src/delegation/leave.ts), [move.ts](../../apps/server/src/delegation/move.ts), [arrive.ts](../../apps/server/src/delegation/arrive.ts)). What differs from the plan or adds to it:

- The session gets a new id, address and branch on the target, so a branch that exists there is never touched. Turn ids stay, unless one is taken there already, as when a session comes back.
- Events are imported by the delegation's own code, not the sync route: they keep their times, start nothing and are not announced.
- **Make a copy here** is also offered while the target does not answer, not only when it is lost. The first copy stays closed either way.
- A move to a computer always asks there, whatever the grant says, because the session is its owner's own afterwards and not held to the grant's level.
- Pictures in earlier messages do not go along. The agent starts from a summary.
- The old copy's files are not locked. Only agents are kept out.
- The tray opens the session's move dialog. It never sends by itself.

**Checked:** each of the five calls lost on the way and with only its answer lost, and either side restarted at each; the two copies are never both writable. Also a 1,500-step conversation there and back, a full disk, a link among the files, changed files during the move, and the copy after a loss. The dialog and the banner were seen in a browser with sample data. **Not checked:** two real machines, the tray and **Open there** in the desktop app.

### Phase 9 — More routes and fewer bytes (only if measured)

Start each half only if Phase 1's figures support it.

**Decided on 29 December 2026: neither half for now.** The figures so far show no transfer limited by main, and reconnecting already meets its targets on one address. They come from one machine: bytes on the wire for a large transfer and delays between two real machines were not measured. Decide again once they are.

- [ ] Main's identity key: made once, pinned by nodes, shown on the Servers page and by `ucch-node status`.
- [ ] Extra addresses in server settings, sent to nodes in `ready.routes`, with D2's rules.
- [ ] Binary stream frames behind `binary`. Not needed to match T3; cut this first.

**Tests:** a false main on the LAN is refused; a better route is taken only when idle; a mix of old and new ends; random frames against the parser.
**Accept when:** a desktop at home uses the LAN address and moves to the public one when it leaves, with no failed turn; a 100 MB transfer uses at most 102 MB on the wire.

## Verification

- **Unit and integration:** the harness in `tests/nodes/harness.ts` already runs main and real nodes in one process. Extend it with the fault proxy and a second main-like server for the desktop.
- **Browser tests:** delegation card states, the server picker, the consent page and the move dialog, on desktop and phone widths.
- **Real machines, before each release of Phases 2, 5, 6 and 8:** one VPS, one Linux laptop, one Windows PC and one phone. Cut Wi-Fi, sleep, change network, restart main, and revoke a device.
- **Version mix:** run the previous node release against the new main in CI, and the reverse.

## Risks

- **Duplicate work.** A bug in attach or fencing could run two agents in one folder. The random-cut test and the single-writer check gate Phases 2 and 8.
- **Input sent twice after a cut.** Byte offsets prevent it. If the offsets do not match, stop the process and use today's retry.
- **Consent fatigue.** Asking each time may lead people to choose Full. Offer "Allow this project for today" before that.
- **Two copies of a transcript.** Mirror events can lag behind the host. The host's log decides, and the card shows when it was last updated.
- **PGlite under load.** [Plan 14](plan14.md) measured its replay as slower than PostgreSQL. Host one task at a time by default.
- **Main as the bottleneck.** More transfers go through main. Watch byte counters and event-loop delay, and reopen D1 if they rise.

## Questions for the owner

1. **Should UCCH Connect come back?** It was hidden, and plan 8's shared-identity finding is still open. *Recommended: keep it off, and document Tailscale for a main without a public address.*
2. **May a workspace member ever send work to another member's computer?** Plan 14 allows this for Sync projects. *Recommended: no, until each user has a separate system identity.*
3. **Should subagents on servers also follow the parent's permission mode?** This closes item 8, but background children would then stop and ask. *Recommended: laptop to server and server to laptop always follow it (Phases 5 and 6). For subagents that start and stay on servers, an opt-in workspace setting.*
4. **How long should an agent keep running without main?** Longer survives bigger outages. Shorter limits work nobody can stop. *Recommended: 10 minutes, adjustable per server.*
5. **What should happen to the unfinished remote control (item 6)?** *Recommended: remove the unused route once Phase 6 ships, because "Run on my computer" replaces its main purpose.*

## Architecture review

Verdict: approve with changes. The hub, consent on the device and the order of phases were judged sound. The review was a reading of the code, not a test.


| Finding                                                                                     | Severity | Changed in this plan         |
| ------------------------------------------------------------------------------------------- | -------- | ---------------------------- |
| Blocking calls does not contain a compromised main, because sync takes its folder from main | Critical | Item 5, Security, Phase 1    |
| Agents can outlive the 25 s limit through background commands                               | High     | Item 4, D3, Phase 2          |
| The process host cannot pause, and main keeps no sent input                                 | High     | D3, Phase 2                  |
| Detached runs can lose sign-ins and outlive revocation                                      | High     | Item 15, D3, Phase 2         |
| Laptop to server would raise access until Phase 6                                           | High     | D6, ceiling moved to Phase 5 |
| A move to the cloud could leave two writable copies                                         | High     | D8, Phase 8                  |
| The generation does not fence the old server after a move                                   | Medium   | D8, Phase 7                  |
| The survival target contradicted the failover limit                                         | Medium   | Performance targets          |
| Delegation states were incomplete                                                           | Medium   | D6                           |
| Results can carry instructions to the parent agent                                          | Medium   | D6, Security, Phase 5        |
| Two gaps against T3 were not stated                                                         | Medium   | Comparison, D1               |
| Phase 5's link to Phase 3 was not stated                                                    | Low      | Phase 5                      |


Cut as not needed for parity: the agent's own "ask for a move" tool. Binary frames stay in Phase 9 as the first thing to drop.

## Sources

**T3 Code**, public repository [pingdotgg/t3code](https://github.com/pingdotgg/t3code) at `333a8db`:


| Claim                                                                                                      | Where it was verified                                                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Routes, reconnect order, pairing, approval, SSH runtime, host limits, moving a thread                      | [docs/user/remote-access.md](https://github.com/pingdotgg/t3code/blob/333a8db24aba20f81d0c2dc60eb5188496b35970/docs/user/remote-access.md)                                                                                                                                 |
| The relay is not in the data path; Cloudflare tunnel; trust in the signing key                             | [docs/internals/06\_t3-connect.md](https://github.com/pingdotgg/t3code/blob/333a8db24aba20f81d0c2dc60eb5188496b35970/docs/internals/06_t3-connect.md)                                                                                                                      |
| One-way links, narrowing modes, read-only relay                                                            | [docs/internals/05\_remote.md](https://github.com/pingdotgg/t3code/blob/333a8db24aba20f81d0c2dc60eb5188496b35970/docs/internals/05_remote.md)                                                                                                                              |
| Load score, 95 % and 5 % limits, 15 s freshness                                                            | `packages/client-runtime/src/load-balancing.ts`                                                                                                                                                                                                                            |
| Project matching, text-only task, default branch, following after a restart, 2 s to 5 min waits, questions | `apps/server/src/peer/RemoteDelegation.ts`                                                                                                                                                                                                                                 |
| Default access `approval-required`                                                                         | `apps/server/src/cli/environment.ts:246`                                                                                                                                                                                                                                   |
| 30-day expiry                                                                                              | `apps/server/src/auth/EnvironmentAuth.ts:95`                                                                                                                                                                                                                               |
| 50 MB move limit                                                                                           | `apps/server/src/peer/handoff/HandoffGit.ts:23`                                                                                                                                                                                                                            |
| Commands, service, lingering                                                                               | [docs/user/cli.md](https://github.com/pingdotgg/t3code/blob/333a8db24aba20f81d0c2dc60eb5188496b35970/docs/user/cli.md), [background-service.md](https://github.com/pingdotgg/t3code/blob/333a8db24aba20f81d0c2dc60eb5188496b35970/docs/user/background-service.md)         |
| Full access as the default; workflow steps on linked machines                                              | [docs/user/permission-modes.md](https://github.com/pingdotgg/t3code/blob/333a8db24aba20f81d0c2dc60eb5188496b35970/docs/user/permission-modes.md), [workflows.md](https://github.com/pingdotgg/t3code/blob/333a8db24aba20f81d0c2dc60eb5188496b35970/docs/user/workflows.md) |


**Not verified for T3:** anything on live machines; how fast it reconnects; the hosted relay's behaviour in production; whether host limits are enforced as documented; that no failover exists (none was found in the documents read). SSH setup was checked in the documentation only.

**Not verified for UCCH:** items 3, 7 and 13 in use; Tailscale Serve in front of main; how proxies treat WebSocket pings; whether Claude Code and Codex resume from a transcript copied to another machine.
