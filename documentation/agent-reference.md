# Subsystem notes for agents

Details of one subsystem at a time, moved out of `.agent/index.md` so that they are not loaded on every turn.
Search this file for the area you are changing; the code is the truth where they differ.

## Subsystems

- The sidebar icon column shows the usage quota gauge. Server resource readings are available in the session context card.

- Appearance → Composer glass controls the input and the planning, pause, progress and decision cards above it through the shared composer column.

- Composer writing help: `components/composer/use-writing-assist.ts` (timers, requests, keys) and `writing-layer.tsx` (drawn behind the textarea, which must keep the same text classes, `COMPOSER_TEXT`). Pure parts are in `lib/writing-ranges.ts` and `lib/next-word.ts`; `lib/grammar-checker.ts` runs Harper (`harper.js`, pinned, a 20 MB WebAssembly file, about 7.5 MB compressed, fetched on first focus) in a worker. Server: `writing-assist-routes.ts` over `AgentTurnReactor.askCheap`. Browser test: `e2e/writing-assist.spec.ts`.

- Work between a desktop and main, and session moves between them, is `apps/server/src/delegation/` (plan17 D4 to D8). Rules that must hold: the origin stores `committing` before it sends `delegate.commit`, and from then on only the host's stored answer may reopen the origin's copy (`#commitMove`, `#endMove` in `client.ts`); every host call can be repeated; `active` host rows are never cleaned up, as they say where the session's folder is. A new event type that should go along with a move must pass `isCopied` in `mirror.ts`. Tests use `delegation/test-support.ts` (two real sides over a link that can be cut); `move.pg.test.ts` takes about 7 minutes, so run it in parts with `-t`. The web side is `lib/session-leave.ts`, `lib/move-places.ts` and `components/session-leave-banner.tsx`.

- Page motion is in `apps/web/src/lib/motion.ts`: pages fade in over 150 ms, the right sidebar takes its width at once and slides in while the page's column glides (180 ms in, 140 ms out), all off under reduced motion. No browser view transitions.

- The last 3 sessions (1 on mobile) stay mounted and hidden in `components/workspace-page.tsx`, each with its own open files and tree (`lib/panel-state.ts`); the rules are in `apps/web/CLAUDE.md`.

- A long session opens on its newest 3 turns (`REPLAY_TAIL_TURNS`); the server answers the subscription, then sends the older ones newest first as `older` replay frames (`#replayOlder` in `ws.ts`, `ThreadStore.backfill`). Messages are keyed by position, not index (`lib/message-window.ts`), so arriving history never remounts or moves what is on screen.

- In development, :4001 forwards Next's `/_next/hmr` socket to the web upstream. Older replay frames target 48 KiB or eight turns, whichever comes first at a prompt boundary.

- Page switches use TransitionLink and useTransitionRouter, which show a kept or cached session before its route answers. Session and workspace rows warm routes after 100 ms of intent. Project session history starts on click and transfers to the matching chat on the same connection.

- [Plan 12](plan/plan12.md) tracks tool-output capture and usage measurements. With TOOL_OUTPUT_CAPTURE enabled, native turns store large results in Postgres. Claude uses a verified hook or the ucch-capture wrapper. Codex uses the wrapper. Retrieve hidden lines with output_search and output_read. EFFORT_BY_INTENT stays off pending replay results.

- Claude Code is started while its message is typed (`apps/server/src/warm-runs.ts`, `#prepareWarm` in `agent.ts`; documentation/architecture.md). Anything new that changes how the CLI is launched must go through `ProviderRunInput` or the bridge's config, so a waiting process that lacks it is not used. `AGENT_WARM_START=false` turns it off. The composer's draft must name what the send will (harness, model, effort, plan mode: `runsOn` in `project-chat.tsx`), or every waiting process is a `mismatch`. An agent should start within 2 s of a message: check a change to the send path with `.optimization/bench/agent-start.sh`.
- A turn's "before" tree (`turn-snapshot.ts`) is read ahead: when a session's folder is ready, and while a message is typed. A project's sessions share one object store, `.snapshots/<project>/base-*`, through git alternates. Anything that copies or moves a shadow alone breaks that link, and the shadow then starts again.

- The done gate runs a project's checks on a turn that edited code, with up to 2 repair rounds (`apps/server/src/done-gate.ts`, `turn-checks.ts`; off per project in Manage → Preferences). In a person's session, and a queue's, the turn ends first (`checksPending` on `agent.turn_completed`) and the checks run on without a slot (`endThenCheck` in `agent.ts`): the stop hook gets an empty answer, `agent.checks_finished` brings the result, and a failure starts a follow-up turn (`SessionQueue.followUp`, which also holds the queue's next task). A new message, settling, archiving, deleting or moving the session stops them (`stopChecks`); the next turn's checks then start from the same tree, unless the server restarted in between. `turns.gate_after` is `pending` meanwhile, and a restart closes it as cancelled (`closePendingChecks`). A subagent, a run's session, the task pipeline and work for another machine are still checked before their turn ends (`checksFirst`). Mark a command with `"check": true` in `.agent/commands.json` (optional `scope`, `timeoutSeconds`) to choose the checks; otherwise pnpm projects get typecheck, lint and changed Vitest tests. It also reports open `- [ ]` items in the session's progress file. All of a turn's checks share one time limit, queue and repair rounds included (`GATE_MAX_SECONDS`, 300 by default, at most 1,750), tests run last, and a tree that passed or ran out of time is not checked again until it changes. What did not finish is named under the turn (`checksUnfinished`), never shown as passed. The turn supervisor does not follow up an agent that is waiting for its checks, and messages read with `ucch_inbox` count as delivered, so they do not start another turn. Native turns start with deferred tool groups (`packages/agent/src/registry.ts`).

- This checkout keeps typecheck and lint enabled and gives changed Vitest tests 900 seconds in a clean environment. The Test changed files button compares against HEAD when run manually.

- Claude Code and Codex usage readings live in `SubscriptionQuotaService` (`apps/server/src/quotas.ts`), keyed by provider and account; `profileKey` alone is the same for both providers' Default accounts. Turns feed it through `agent.rate_limit`, and the web meters settle and re-poll at each reset (`apps/web/src/lib/quotas.ts`).

- At a usage limit a session or subagent moves to the person's other account of that provider by itself, then the workspace fallback, then one card asks (`#handOffOnLimit` in `agent.ts`, `subagents.ts`, `handoff-subagents.ts`; documentation/spec.md §8).
- A turn that fails on a short provider error is tried again by itself (`turn-retry.ts`, `#retryEvent` in `agent.ts`). Anything that waits for a turn's end must not take `agent.turn_failed` with `willRetry` as the end; `thread.resume_cancelled` is. Tests: `provider-retry.test.ts` runs the real engine with a fake CLI.

- In this container run tests with a clean environment: `env -i PATH="$PATH" HOME="$HOME" LANG=C.UTF-8 pnpm exec vitest run <files>`. The inherited host settings (`OMP_BIN`, `ALLOW_FILE_REPOS`, `CLAUDE_CONFIG_DIR`) cause false failures.

- [Plan 13](plan/plan13.md) ranks tools and skills for code quality, tokens and agent performance: done gate, post-edit diagnostics, Knip/dependency-cruiser/jscpd/ast-grep/Stryker, starter skills.

- [Plan 14](plan/plan14.md) plans UCCH Native: an Electron desktop app (Windows, Arch AppImage). Its separate Native mode is gone (see below). It has personal-device nodes, and silent self-updates from GitHub Releases on every push to main.

- UCCH Native (plan 14) so far: desktop sign-in at `/pair?device=` (`apps/server/src/nodes/device-routes.ts`), Settings → Account → Desktop apps, `/download`, `.github/workflows/desktop.yml` (needs secret `DESKTOP_RELEASE_KEY` and variable `DESKTOP_RELEASE_PUBLIC_KEY`, made with `pnpm exec tsx scripts/desktop/sign-manifest.ts --keygen`). Progress and open items: `.agent/progress/75db0d9b.md`.

- UCCH Native shows cloud and local projects in one window: the cloud's site (`account-preload.ts`). There is no separate local view. The local server runs in the background and serves one page, `/computer` (`computer-page.tsx`, 404 elsewhere), which the shell draws over the cloud's `/setting/this-device` as a view of its own, with the full preload (`apps/desktop/src/device-area.ts`, `apps/web/src/lib/device-area.ts`; whole window if the cloud page does not report its room). Permissions, consent, folders and CLI sign-ins are decided only there or in system dialogs: never give the cloud page a call that changes them. Allowing work also needs the `x-ucch-picker` header, which only the shell has. `computer.ts` matches local folders with cloud projects by repository address or sync link. A grant counts only with `remoteApproval`.
- A project on a computer has `projects.location = 'native'` and `home_node_id` on the lead server. `apps/desktop/src/local-project.ts` makes one (cloud entry, link file in `node/state/sync/links/`, grant). Its sessions are delegations of kind `place` (`delegation/client.ts` on the lead server, `host.ts` on the computer), which work in the folder and stay open until settled. `place-read.ts` carries file and Git reads to the computer: `409 on_computer` for what cannot be done from here, `503 computer_offline`. Only text is carried in a message: `redirect` refuses plan mode, other modes and pictures. On the web, `project-server.ts` (`workPlace`, `computerOf`) says where something runs, `place-badge.tsx` draws it, and `project.onComputer` turns off what the session page cannot do. UI test: `apps/web/e2e/native-cloud-only.spec.ts`.
- Native updates: `UpdateScheduler.checkNow` (`apps/desktop/src/update/scheduler.ts`) is the person's check; every step is an `UpdateStatus` (`update/status.ts`), sent to both pages as `ucch:update-status` and read with `useAppUpdates` (`native-client.ts`) in `sidebar-user-footer.tsx`. Background checks stay silent unless something downloads. A check the person asked for ends in a restart by itself (`restart`, `working` in `UpdateSchedulerOptions`), and `takeServerBuild` loads the server's newer page. UI test: `apps/web/e2e/native-updates.spec.ts` (against `pnpm dev:nested`, use `localhost:4001`, not `127.0.0.1`: the page does not hydrate there). A copy without a release key uses `SourceUpdater` (`update/source.ts`) instead: it runs the bundled `scripts/arch.sh`, only when asked. Arch install and removal: `scripts/arch.sh`.
- Import to cloud: `apps/desktop/src/cloud-import.ts` runs the steps, `apps/server/src/native-import.ts` commits and bundles on the computer, `apps/server/src/project-import-routes.ts` pushes and clones on the cloud. Git tokens stay on the cloud. All three are tested together in `import-to-cloud.test.ts`.
- "New branch for every session" is a person's setting (`users.session_branches`, off by default), read in `engine.ts` on `thread.create`. `projects.session_branches` only says whether a Native folder has a commit to branch from. `ownFolder` on `thread.create` gives one session a folder of its own whatever the setting; the New session window sends it when the branch picked is not the one the project's folder is on.
- `ucch/*` branches are UCCH's own. Show `shownBranch(branch, base)` (`apps/web/src/lib/session-branch.ts`) in the app; `git.ts`, the pull request route and the project import refuse or leave them out. `SessionLanding` (`apps/server/src/session-landing.ts`) merges them when the changes are opened; what waits and how the last merge went is kept in memory, and worked out again from git after a restart.

- See [desktop setup](native.md) and [personal devices](nodes.md#personal-devices) for release signing, GPU metrics and recovery. Continued implementation and verification are tracked in .agent/progress/1e3faff0.md.

- Sync mode turns (plan 14 §3): for a `sync` project, `agent.ts` asks `AgentOptions.sync` (the SyncService) at turn start. When a device holds the session, the message is not run on main; it appends `turn.dequeued` with reason `device`, and the device collects the message through `sync.queue`. Main's own turns record their start and end in the lease. The device side is `apps/headless/src/services/sync-loop.ts` (`sync.projects`, file rounds every 2 s or 15 s, lease renewal every 10 s, and an outbox plus queue cursors under `<stateDir>/sync/`).

- The desktop packer creates a fresh PGlite template from the staged migrations. The shell copies it only when the local database is absent. See Plan 14 Phase 0 for measured Linux startup and the outstanding D5 performance gate.

- `pnpm exec tsx scripts/repo-map-trial.ts` measures pinned replay prompt coverage offline. Pass a saved code_architecture output for comparison or --pairs for replay inputs.

- [Plan 15](plan/plan15.md) addresses slow subagents and commands. The fixes are CPU-side, since a GPU does not help agent speed: measure turn time, a shared queue and lower priority for done-gate checks, CPU-aware admission, shared comparison results on disk, gating subagent edits in the parent, and checks scoped to changed files. Its second half designs runs that last for hours: a Run above turns (`runs` table, RunDriver), a feature list only the harness or evaluator marks passing, subagents and limits that resume instead of failing, and a separate read-only evaluator.

- Plan 15 implemented (Phases 0–2, 5–7): runs live in `apps/server/src/runs/` (driver, features, checkpoints under `refs/ucch/runs/`, evaluator, verdict), migrations 0092–0094, protocol `packages/protocol/src/runs.ts`. Start one with `run.start`, the composer's "Keep going until done" toggle or `/run <goal>` (`apps/web/src/components/run-card.tsx`, `lib/run-state.ts`). Mark a smoke command with `"smoke": true` in `.agent/commands.json`. `runs/chaos.test.ts` kills the server mid-run (`UCCH_CHAOS_SEEDS`). Done-gate checks share a server queue (`GATE_MAX_PARALLEL`) and cache comparisons in `.agent/cache/done-gate/results/`.

- Tasks a week in Done are archived (`apps/server/src/task-archive.ts`, hourly): appended to `logs/completed-tasks.log` beside `WORKSPACE_ROOT` (`TASK_LOG_FILE`), recorded in Activity as `task.archive`, and hidden from the board and `todo.md` (`archived_at`).

- Settings → Skills offers four optional starter skills from `apps/server/src/starter-skills/` through the existing SKILL.md import.

- Skills are folders: a hidden workspace (kind `skills`, one per account) with one project, `<name>/SKILL.md` plus reference files (`skill-folders.ts` syncs folder to database after file changes and turns; the folder wins for content, trigger and usage mode live in the database; nothing is deleted while the project is missing or before `.agent/skills-ready` exists). `skill-audit.ts` (rules, then the summary agent with no tools) must pass or the person approves that content hash before `skills.ts` serves it. `skill-use.ts` is the one path for `use_skill` (Permission mode card, grants bound to the hash) and for `/word` and trigger words; `skill-chat.ts` is the Skills project's instructions.

## Orchestrator

- `threads.role = 'orchestrator'` is a project's one Orchestrator (partial unique index); `orchestrator_thread_id` marks its staff. Only the server creates either (`decide.ts`, `ctx.internal`). Code that lists a person's sessions must leave both out, as `session-routes.ts` does.
- `OrchestratorService` (`apps/server/src/orchestrator/service.ts`) holds the tools, reports and merging. `staff_state` and `staff_report` are written to the row, not as events; a step is saved before it is taken, so `sweep` can resume it after a restart.
- `GET`/`POST …/git/landing` carry `landing.staff` (`held` or `blocked`, from `standing`). The Changes view posts when it opens, and for staff that must merge nothing: only `byPerson`, sent by the button, does (`mergeByPerson`, which claims `blocked` → `merging` in one update). Never send staff work through `SessionLanding.land`: it pushes where the project does.
- Its turns are read-only on every harness: the `readonly` preset natively, `noShell` for Claude Code (`CLAUDE_SHELL_TOOLS`), the read-only sandbox for Codex. Antigravity is refused.
- Its tools are appended last in the registry and the bridge; `OMP_BRIDGE_READ_TOOLS` must name a new one, or Claude Code asks for permission each time.
- A person's answer carries `answersTurnId`. `decide.ts` refuses it when the session has a newer turn or is at work: that is what makes the first answer win. Do not answer an enquiry with a plain `thread.send`.
- Messages to a session with an open ask are held (`agent-messaging.ts`) and delivered after the answer.
- Tests: `orchestrator/service.pg.test.ts` (database and Git), `apps/web/e2e/orchestrator.spec.ts` (two places, one answer). The browser test sends real turns: run `scripts/load/mock-openrouter.mjs` and set `OPENROUTER_BASE_URL`.

## Terminal agent

The agent beside the Terminal section's shells works on one SSH host, not a project.

- Conversations are per person and per host, kept until deleted: `remote_chats` and `remote_chat_events` (migration 0096), `apps/server/src/remote-chat-store.ts`. Memory (`RemoteChatReactor`, `remote-chat.ts`) holds only the live turn, open approvals, "allow for this conversation" and the queue (5 at most; drains after a finished or failed turn, not after Stop). Realtime: `remote_chat.event`, `remote_chat.queue`.
- Harnesses: `native` runs `runRemoteTurn` with `REMOTE_TOOLSET` on an `SshExecutor` / `TerminalExecutor`. Claude Code, Codex, OMP and Antigravity run `runRemoteCliTurn` (`agent.ts`, helpers in `remote-cli-turn.ts`) in an empty scratch folder `<CREDS_ROOT>/<user>/remote-chats/<chatId>`, signed in with the person's Default account. They act on the host only through the bridge's `ssh_*` tools (`packages/omp-bridge/src/tools/ssh.ts`, `UCCH_BRIDGE_SSH=1` lists nothing else), which reach the server through `collaboration()` → `options.remoteTools` → `runRemoteSshTool`, behind the same approval card. Claude Code has `--tools ""`; OMP the `remote` overlay preset (its own tools denied). Codex (read-only sandbox) and Antigravity keep their own tools on the UCCH machine: only the scratch folder and the prompt keep them to `ssh_*`.
- Attachments: staged under `WORKSPACE_ROOT/.remote-uploads/<userId>/` (24 h, `remote-chat-uploads.ts`); images go to the model, other files are copied to `~/.ucch/uploads/<chatId>/` on the host and their paths added to the message.
- Web: `components/terminal/remote-chat-panel.tsx` on the shared `components/composer/*` and `components/chat-message.tsx` (also used by `project-chat.tsx`); history in `remote-chat-history.tsx`. Voice there uses only the browser's recognition (no project to transcribe for).

## Project previews

On Linux each project has a stable loopback address (`apps/server/src/preview-bindings.ts`). HTTP, WebSocket, preview status and agent browser routing use the project and port together. The share URL and app origin already include the unique project hash. Projects can use the same port by binding to `$UCCH_PREVIEW_HOST` in their own terminals, for example `php artisan serve --host="$UCCH_PREVIEW_HOST" --port=8000`. Restart old wildcard servers in fresh terminals. See [the preview spec](spec.md#14-live-preview).

## Office files

The file editor previews and edits workspace `.docx` and `.xlsx` files. Word saves rebuild the document with basic formatting. Excel saves retain formulas and request recalculation when opened in Excel. Office files save explicitly and reject writes if the workspace file changed since it was opened.

With a Collabora Online server (`COLLABORA_URL` env, or Admin → Integrations), Word, Excel, PowerPoint,
OpenDocument and PDF files open in Collabora instead, through the server's WOPI host (`apps/server/src/wopi.ts`,
`/api/wopi/files/:id`). Collabora's `aliasgroup1` must allow `WOPI_HOST_ORIGIN` (default `PUBLIC_WEB_ORIGIN`).

Markdown files open as a document in the notes' Tiptap editor (`components/markdown-file.tsx`) and save as you
write; the pen in the path bar switches to the source. YAML frontmatter is kept aside and put back unchanged.

## Text editor speed

- The file view keeps the last 8 text editors mounted and hidden (`KEPT_EDITORS` in `components/code-editor.tsx`), so effects in `VimEditor` stay alive while a tab is in the background. An effect that must run on coming back keys on the `active` prop.
- `VimEditor` is built once per file. The shared copy arrives as a change of the `collab` prop and is swapped in through the `binding` compartment. Don't key it on the collab generation again.
- All collab documents share one socket (`lib/collab.ts`). Providers are `sessionAwareness: true` and must call `attach()`.
- Timing: `lib/editor-timing.ts` and `scripts/bench-editor.mjs`. Results and method are in `documentation/plan/editor-performance.md`. Judge on a production build.

## Linting and packaging

`pnpm lint` runs Oxlint with `@cloudflare/oxlint-config`, type-aware via tsrs ([oxlint.config.ts](../oxlint.config.ts)); CI runs it.
The rules that failed on adoption are temporarily off in `failingOnAdoption`; take them on one rule at a time.
`SMOKE_DATABASE_URL=<empty scratch database> pnpm smoke:server` packages the server as the Dockerfile does and starts it; run it after changing dependencies, build scripts or migrations, as tests and types resolve packages the image does not have. A package imported anywhere in the server's bundle must be in `apps/server/package.json` (`scripts/bundle-node.mjs` fails the build otherwise), even when Knip calls it unused.
`pnpm lint:ast` checks project conventions. Run `pnpm deps:check` for import boundaries, `pnpm clones` for new duplication, `pnpm knip` for unused code (CI fails on it; an export used in its own file is not counted) and `pnpm lint:debt` for disabled rules by cost.
Type-aware rules need workspace packages linked: run `pnpm install` first, or imports read as `any`.

## Live metrics

The person may give you a live-metrics URL, `https://<host>/<43-char secret>/metric`
(made in Settings → Admin → Servers). It returns JSON: HTTP route latencies,
slowest SQL statements, real-user Web Vitals and runtime gauges for 5m/1h/24h/boot
(`?window=`, `?since=&until=`, `?format=prom`). With *Logs and production data* on, `/errors`, `/logs`, `/data[/table]` and
`/system` under it read the production logs and database (start with `/errors`; `more` in the JSON explains the queries). Use it to find what to fix or speed up;
see [documentation/metrics.md](metrics.md). Never commit or repeat
the URL: the secret is the credential.

## Development inside a UCCH container

`pnpm dev:nested` ([scripts/dev-nested.sh](../scripts/dev-nested.sh)), also the "Run dev" button.
`pnpm dev:up` does not work here: it needs Docker and ports 3000/3001, and the host UCCH
already owns 3000, 3002 and 3100. The shell also inherits the host's own config
(NODE_ENV=production, WORKSPACE_ROOT=/data/workspaces, MIGRATIONS_DIR, ...), so a bare
`pnpm dev` would touch the host's data. The script unsets those, loads `.env`, and runs:

- server :4001: API, /ws, and the UI streamed from next dev (`WEB_UPSTREAM`). **Preview this port.**
- web :4000: next dev (Turbopack; production builds use webpack). collab :4002.
- data in `.dev-data/` (gitignored).

Stop it when you are done: started in the background it outlives the turn and keeps gigabytes. Never use a
broad `pkill next-server` or `pkill node`: the host's own web app and server run as the same user. Signal the
process group you started, or use Stop in Settings → Admin → Usage (`background-processes.ts`), which lists
what was left running in projects. It is found through s6, so only in the container image.

Docker (Admin → Servers → Docker containers, and the session sidebar) is off in `dev:nested`: there is no
Docker here, so both show "not connected". The gateway is tested in `apps/server/src/docker/*.test.ts`.

Sign in with `DEFAULT_USER_EMAIL` / `DEFAULT_USER_PASSWORD` from `.env` (DEV_AUTH_BYPASS is also on).
Set `PUBLIC_WEB_ORIGIN` in `.env` to the preview's origin (`https://p4001-<hash>.<domain>`),
or the API rejects POSTs (sign-in included) from it with 403.

## Environment variables in the agent's hands

- The flow: `env_*` tool, `AgentTurnReactor.#useEnv`, `EnvUseService.call` (`apps/server/src/env-use.ts`), card, `POST /api/projects/:hash/env/requests/:id/approve`. The card reads `GET .../env/requests`, not the log, since it outlives its turn; `agent.permission_requested` is recorded only so the session shows as waiting.
- Never add a way to answer through `thread.permission_reply`: the project key would travel in a command.
- A value is compared by its ciphertext (`Held.cipher`), so any change to the variable or project key ends approvals.
- Anything new that returns output from a use goes through `EnvMasker` before it is cut or stored. `env-use.pg.test.ts` searches the whole database for a planted value.
- Known limits: an approved command can leak on purpose; processes of the same user can read a running command's environment; an agent that edits `env.val` could swap two variables' ciphertexts under their names.

## Session queues and background commands

- A Claude turn whose `result` came while only background shell commands ran is ended by `ClaudeNormaliser.#release`: `stop_task` for each, stdin closed, SIGTERM after 10 s. Checked with Claude Code 2.1.355: after `stop_task` it prints no second `result` and exits 0, so the turn ends in `finish`. Without `stop_task` it waits for the command.
- `SessionQueue` reads how a task went with `TaskWatch`, both live and from the log after a restart. A new way for a turn to go on by itself must be known there, or a queue takes the pause for an end.
- `sent_after` is saved before a task's message goes; a `user.message` after it means the message was sent. `freeze()` is the first shutdown step, so turns the shutdown kills are not saved as cancelled.

## Live updates and stale pages

- The socket client (`apps/web/src/lib/client.ts`) keeps every subscription alive: one the server answers `internal` is asked for again, waiting longer each time, and a refusal is not. After a retry that worked, or a reconnect, `onReconnect` has every query read again. A connection silent for 30 s on a visible page gets a `ping`; without an answer in 10 s it is replaced.
- The gateway (`ws.ts`) answers every frame, also when handling it threw (`#failed`). A frame left unanswered would make a tab believe it is subscribed.
- `freshLive` (`session-sidebar.ts`) weighs what the socket said against when the list was read. Both times are the browser's (`heardTurn`); never compare an event's own time, the server's, with one of them.
- The session list gives up on a request after 20 s, because the poll waits for the one under way.
- The chat's own events win over the sidebar for a turn that ended (`lastTurnOver`).

## Commit messages by AI

`GitService.commitPreview` reads the list of changed files first, then the patch of the smaller text files only, since `runGit` takes at most 8 MB of output. `truncated` tells the prompt that the diff is partial. Reading all of a large patch and cutting it afterwards fails for a commit of a few hundred files.
