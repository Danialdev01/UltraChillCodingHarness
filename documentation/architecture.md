# UCCH architecture

**UCCH (Ultra Chill Coding Harness)** is a self-hosted, browser-based coding workspace. You clone a repository from GitHub, GitLab or Gitea (or start an empty one) and talk to an AI agent that edits it. You watch the files, terminal and git change live, and preview the running dev server on its own subdomain. Notes, tasks, a shared browser, database tools, a workspace knowledge section and SSH terminals on your own servers sit next to the code.

This document covers the tech stack, how the pieces fit together inside the one container, the data model, and every external system UCCH talks to.

Companion documents:

- [`guide/`](./guide/README.md): the developer guide. Start there if you are new to the code.
- [`spec.md`](./spec.md): what each feature does and how it works end to end.
- [`solutions.md`](./solutions.md): the problems that shaped the design, and the solution built for each.
- [`reference.md`](./reference.md): routes, WebSocket frames, commands, events, modules and scripts.
- Subsystem documents: [`agent-browser.md`](./agent-browser.md) (the shared browser), [`agent-coordination.md`](./agent-coordination.md) (cross-harness agents, messages, `@reviewer` / `@council`), [`agent-storage.md`](./agent-storage.md) (the `.agent/` files), [`workspace-knowledge.md`](./workspace-knowledge.md) (Knowledge and Resources), [`type-checking.md`](./type-checking.md) (tsc-rs and tsc).

---

## 1. The system at a glance

```mermaid
flowchart TB
  browser["Browser<br/>Next.js UI · xterm.js · CodeMirror · Tiptap"]
  subgraph container["One container (s6-overlay), port 3000, volume /data"]
    server["server (Fastify, :3000)<br/>API · /ws gateway · engine · reactors<br/>terminals · agents · preview proxy"]
    web["web (Next.js standalone, 127.0.0.1:3100)"]
    collab["collab (Hocuspocus, 127.0.0.1:3002)"]
    pg[("PostgreSQL 16<br/>ucch + dev databases")]
    my[("MariaDB<br/>only with ENABLE_MYSQL")]
    procs["child processes<br/>bash/pty · git · rg · claude · codex · omp<br/>codebase-memory-mcp · headless Chromium<br/>users' dev servers · doc toolchain"]
    fs[("/data/workspaces · /data/code-index<br/>/data/creds · /data/secrets")]
  end
  ext["External services<br/>OpenRouter · AnonRouter · Anthropic · OpenAI<br/>GitHub · GitLab · Gitea · S3 stores · SSH hosts<br/>Crawl4AI · Browser Use · alert webhook"]

  browser -- "HTTPS /api, WSS /ws, WSS /collab" --> server
  browser -- "p{port}-{hash}.ROOT_DOMAIN" --> server
  server -- "everything else, streamed" --> web
  server -- "/collab upgrade, byte for byte" --> collab
  collab -- "loopback: authorize / saved / file read-write" --> server
  web -- "server renders call /api/bootstrap" --> server
  server --> pg
  server --> my
  server --> procs
  procs --> fs
  server --> fs
  server --> ext
  procs --> ext
```

**The server is the execution boundary.** Every terminal, git command, file read or write, agent turn and dev-server proxy runs in the API server process or a child of it. The browser renders events and diffs. It never executes anything and has no independent model of the world.

**One public port.** The server owns `:3000`. It serves `/api/*`, `/ws`, `/browser-ws` (the Browser view's live tabs), `/health` and `/metrics`, passes `/collab` upgrades to the collab service, serves `/_next/static/*` (as the `.br`/`.gz` copies `apps/web/scripts/precompress.mjs` made at build time, by `Accept-Encoding`) and `/sw.js` from disk, and streams every other request to Next.js on loopback (`apps/server/src/web-proxy.ts`). Requests for `p{port}-{hash}.<ROOT_DOMAIN>` are intercepted before Fastify sees them and reverse-proxied to that project's dev server (`apps/server/src/preview.ts`).

---

## 2. Tech stack

| Layer | Technology | Version (from `package.json`) | Used for |
| --- | --- | --- | --- |
| Runtime | Node.js | ≥ 22 (`node:22-bookworm-slim` image) | server, web, collab, scripts |
| Package manager | pnpm workspaces | 10.33 | monorepo |
| Language | TypeScript 7, type-checked with tsc-rs ([`type-checking.md`](./type-checking.md)) | 7.0 (tsc-rs 0.8) | everything except the doc kit's Python |
| API server | Fastify | 5.12 | HTTP routes, hooks, cookies, rate limits, compression |
| WebSocket | `ws` | 8.18 | the `/ws` gateway and `/browser-ws` |
| Validation | zod | 3.24 | protocol schemas, config, route bodies |
| Database | PostgreSQL 16 + Drizzle ORM (`postgres` driver) | drizzle-orm 0.45, drizzle-kit 0.31 | event log, projections, organisation tables |
| Terminals | `@lydell/node-pty`; `ssh2` for remote shells and SFTP | node-pty 1.2.0-beta.15, ssh2 1.17 | local pseudo-terminals, the Terminal section's SSH hosts |
| File watching | `@parcel/watcher` | 2.6 | `file.changed` for open trees (inotify on Linux) |
| Shared browser | `playwright-core` driving the image's Chromium | 1.64 | the agents' browser tools and the Browser view |
| Object storage | `@aws-sdk/client-s3` | 3.x | S3-compatible Resources stores |
| Code index | codebase-memory-mcp (CBM) | 0.12.1, SHA-256 pinned in the image | the `code_*` tools on every harness |
| Co-editing | Yjs + Hocuspocus | yjs 13.6.33, `@hocuspocus/server`/`provider` 4.7.1 | notes, files and diagrams edited by several people at once |
| Web framework | Next.js (App Router) + React | Next 16.4 (webpack), React 19.3 | the UI |
| Styling | Tailwind CSS v4, shadcn/ui on `@base-ui/react` | Tailwind 4.3, base-ui 1.7 | components and theming |
| Data fetching | TanStack Query | 5.104 | client cache, persisted for recent projects |
| Code editor | CodeMirror 6 + `@replit/codemirror-vim` + `y-codemirror.next` | view 6.43 | file editor, SQL console, diagram source |
| Rich text | Tiptap 3 + `@tiptap/y-tiptap` + `@tiptap/markdown`; `marked` on the server | 3.31.3, marked 17 | the notes editor, and notes ↔ Markdown for `.agent/notes/` |
| Whiteboard | tldraw | 5.4 | whiteboard blocks inside notes |
| Terminal UI | xterm.js | 6.0 | terminal panes |
| Diagrams | Mermaid | 12 | diagram previews (browser) and `mermaid-cli` (server, doc kit) |
| Command palette | cmdk | 1.1 | quick menu, switchers |
| PWA | Serwist (`@serwist/next`) | 9.5.15 | service worker and offline page, behind `NEXT_PUBLIC_PWA=1` |
| MCP | `@modelcontextprotocol/sdk` | 1.32.1 | `omp-bridge`, the CBM client |
| Bundling | esbuild | 0.28 | server, collab and bridge bundles |
| Tests | vitest 4.1, Playwright 1.64 |  | unit tests next to the code, e2e in `apps/web/e2e` |
| Process supervision | s6-overlay | 3.2.3.2 | the single container's services |
| Agent CLIs | Claude Code (`claude` 2.1.318), Codex (`codex` 0.166.0), OMP (`omp` 18.14.1) | OMP pinned with SHA-256; the other two pinned npm installs in the image, found on `PATH` | agent providers |
| Document toolchain | pandoc 3.6, Typst 0.13.1, LibreOffice Writer, poppler, tesseract OCR, graphviz, Chromium + mermaid-cli, Python (python-docx, pypdf, pdfplumber, vl-convert) |  | Documentation mode, attachment and knowledge text extraction |
| Search | ripgrep | (Debian package) | project search, the agent's `grep` |

---

## 3. Monorepo layout

```
apps/server         Fastify API, /ws gateway, engine, reactors, terminals, preview proxy,
                    collab service (second entry point: dist/collab.mjs)
apps/web            Next.js UI
packages/protocol   zod schemas shared by both sides: commands, events, RPC frames, hostnames,
                    roles, permissions; `@ucch/protocol/plain` is the zod-free subset for the browser
packages/db         Drizzle schema, SQL migrations, bootstrap (migrate on boot)
packages/agent      the native agent loop, tool registry, tools, executor, doc kit (doc-kit/)
packages/providers  the provider boundary: Claude Code, Codex and OMP adapters, process host
packages/omp-bridge MCP server that lends OMP's tools (and the code_* and browser_* tools)
                    to Claude Code and Codex
packages/browser    BrowserManager: one headless Chromium, per-session contexts, tab locks,
                    live view; the browser_* tool specs (`@ucch/browser/tools`)
deploy/             s6 services, init scripts, backup/restore, DB init SQL
scripts/            dev.sh, typecheck.sh / compare-typecheckers.sh, load-test kit (scripts/load),
                    OMP spike tooling (scripts/omp), code-index A/B harness (code-index-ab),
                    pg-top.sh, smoke-container.sh
tests/              cross-package regression tests and captured CLI fixtures
```

Dependency direction: `protocol` ← `db` ← `agent` / `providers` ← `server`; `protocol` ← `web`; `browser` ← `agent` / `omp-bridge` / `server`; `providers` ← `omp-bridge`. `packages/agent` must not import the database, the event store or Fastify. That boundary is a package edge rather than a convention.

---

## 4. Server internals

### 4.1 Commands, decisions, events

Nothing in the browser writes state. It sends a **command** over the WebSocket; the server decides what happened and appends **events**.

```
client ── dispatch{command} ──▶ WebSocketGateway (scope check: REQUIRED_SCOPE)
                                  │  key = engine.keyOf(command)  (its project, or its own queue)
                                  ▼
                       OrchestrationEngine (KeyedWorker, ENGINE_MAX_PARALLEL lanes)
                                  │  state = #loadState(command)   (thread, project, workspace, membership, turn)
                                  │  events = decide(state, command, ctx)   ← pure function
                                  │  ONE transaction: applyProjection(...) + EventStore.append(...)
                                  ▼
                              EventBus.publish(topic, event)  ──▶ subscribed sockets
                                  │
                                  ▼
                       Reactors (agent turns, worktrees, terminals, audit, reviews…)
                                  └── dispatch more commands / append more events
```

- **`decide()`** (`apps/server/src/decide.ts`) is pure: no database, clock or randomness. Ids, hashes and time come in through `DecisionContext`. Every rule about what the system will and won't do lives there and is tested as a table of (state, command) → events.
- **The engine** (`engine.ts`) runs commands for one project in order and commands for different projects in parallel. `EventStore.append` takes a per-stream lock and assigns project-scoped sequence numbers (`eventstore.ts`).
- **Projections** (`applyProjection`) update the read-model tables (`threads`, `turns`, `project_stats`, `subagents`, …) in the same transaction as the append, so they can never disagree with the log for good.
- **Reactors** do the side effects after the commit and record what actually happened as new events. A decision records intent (`thread.handoff_requested`); the reactor records the outcome (`thread.handed_off` or `thread.handoff_failed`).
- **The bus** (`bus.ts`) is in-process fan-out by topic. A single instance owns the processes, so no broker is needed. Going to several replicas would mean swapping this class for LISTEN/NOTIFY or Redis behind the same interface.

Not everything is event-sourced. Organisation data (workspaces, members, invites, database connections, SSH hosts, Resources stores, knowledge bases, keys and git accounts, notes, tasks, settings) is plain REST over tables. Each successful write is described for the activity log by `route-audit.ts` and announced to other tabs as a `resource.changed` / `*.changed` event, so their caches refetch.

### 4.2 Realtime: the `/ws` gateway

`ws.ts` (`WebSocketGateway`):

1. The browser exchanges its session cookie for a **single-use, short-lived ticket** (`POST /api/ws-ticket`) and opens `/ws?ticket=…&client=<tabId>&caps=…`. A browser can't set headers on a WebSocket handshake, and a long-lived token in a URL would leak into logs.
2. **One socket per tab** carries everything: commands (`dispatch`), subscriptions (`subscribe` to `user`, `workspace`, `project`, `thread`, `terminal`), the shared composer, presence, terminal input and resize, and `ping`.
3. Subscribing to a thread replays its recent events in one batched `replay` frame (with the `replay-batch` capability), then live `push` frames follow.
4. Token deltas are coalesced (`delta-coalescer.ts`, `STREAM_FLUSH_MS` = 40 ms) and only go to the thread topic. A `project` subscription can leave streams out, so a notes page isn't sent every token.
5. Hot frames (deltas, terminal bytes) skip zod on the way in (`terminalFrame`).
6. `revalidate()` re-checks open subscriptions when a membership changes or a session is revoked; a revoked session gets a `revoked` frame.

### 4.3 Agent turns

`AgentTurnReactor` (`agent.ts`) reacts to `user.message` and similar events:

1. **`TurnScheduler`** (`turn-scheduler.ts`) admits the turn or queues it (`agent.queued` tells the thread how many are ahead). Limits: CLI turns per account (`AGENT_MAX_CONCURRENT_PER_USER` = 2), CLI turns in total (`AGENT_MAX_CONCURRENT_TOTAL` = 5), native turns (`AGENT_MAX_NATIVE_TOTAL` = 32) and OMP processes (`OMP_TURN_TOTAL` = 6).
2. It resolves the provider (`resolveProvider`), the model, the permission mode and whose credentials pay (`effectiveCredentialSource`).
3. It runs the turn:
   - **native**: an in-process call to `@ucch/agent`'s `runTurn` over OpenRouter, with the tool registry, context pruning and compaction (`packages/agent/src/loop.ts`, `context.ts`);
   - **claude / codex / omp**: a child process through `ProcessHost`. Its JSONL stream is normalised into the same events (`agent.text_delta`, `agent.tool_use`, `agent.tool_result`, `agent.message`, `agent.turn_completed`, …).
4. Optional phases: research before a CLI turn (`#researchPhase`), retaining facts into OMP memory after one (`#retainAnswer`), automatic handoff when a usage limit is hit (`#handOffOnLimit`), stack re-detection every 5 turns.
5. Around the turn: `turn-snapshot.ts` writes the tree into a private git directory before and after it, so changes made by `sed`, a formatter or a generator are recorded like the agent's own edits. Reading a new folder for the first time can take seconds, so it is done ahead: when the session's folder is ready, and while a message is typed. A turn waits at most 5 s for its own snapshot, and the sessions of a project share one store of file contents (`.snapshots/<project>/base-*`). `restart-recovery.ts` continues turns that a server restart cut off, with a cap so a crash loop can't keep spending tokens. `ResourceGovernor` can freeze or checkpoint-stop a running turn (see §4.4).

Attachments are turned into text once, when they're staged (`extract.ts`: documents, PDFs with OCR fallback, spreadsheets). A link pasted in the chat is fetched by the server (`link-fetch.ts`), a video link gives its details and captions (`packages/browser/src/video.ts`), and a picture is described in words for a model that can't see (`describe-image.ts`). Voice input goes to an audio-capable OpenRouter model (`transcribe-routes.ts`, `TRANSCRIBE_MODEL`).

Pictures and documents the person asks for are drawn in the chat as cards, not folded into the turn's work (`generation-card.tsx`): a placeholder with a percentage while the call runs, then the picture or the file. Every harness but Codex gets `image_generate`: the native loop and OMP (as a host tool) through the registry, Claude Code through the bridge's collaboration request. All three reach one server path (`image-generation.ts`): an OpenRouter chat completion with image output (`IMAGE_MODEL`, billed to the session owner's OpenRouter key), saved under `.ucch/generated-images/<turn>/` in the session's worktree, the folder Codex's own subscription image generation already uses. Codex keeps its built-in generator; its stream's image items become the same card while they run. `agent.tool_progress` (transient) carries the server's stages. The card eases towards 95% over the usual duration and never shows less than the last reading, because neither an image model nor a renderer reports how far it has got. Documentation mode's `doc_render` gets the same card, ending with Open and Download.

### 4.4 Other server subsystems

| Subsystem              | Module(s)                                                                                                                     | What it does                                                                                                                    |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Auth                   | `auth.ts`, `password.ts`, `github-admission.ts`                                                                         | Postgres sessions (cookie), scrypt passwords, GitHub OAuth, WS tickets in memory                                                |
| Access                 | `access.ts`, `workspace-members.ts`                                                                                       | any member of a project's workspace may open it; role permissions decide each action                                            |
| Files                  | `files.ts`, `trees.ts`, `confine.ts`                                                                                    | the project's checkout or a session's worktree, path-confined, no symlinks out, no `.git` writes                              |
| File watching | `file-watcher.ts` | `@parcel/watcher` per open tree (and a minute after), coalesced into `file.changed`; the server's own writes aren't echoed |
| Git | `git.ts`, `git-exec.ts`, `git-cache.ts`, `git-routes.ts`, `clone.ts`, `project-git.ts` | status/diff/log/branches/commit/push/pull/merge, clone with progress, cached reads, merging a session's hidden branch into its base: fast-forward when it can, else a merge worked out away from the folder; `session-landing.ts` does it when its changes are opened |
| Git accounts | `git-accounts.ts`, `git-hosts/{github,gitlab,gitea}.ts`, `git-auth.ts`, `git-base-url.ts`, `github.ts` | several named GitHub, GitLab and Gitea accounts per person; list and create repositories; the token goes only to the account's own origin (plain http only for private addresses), through an env-based credential helper |
| Sessions and worktrees | `worktrees.ts`, `session-lifecycle.ts`, `session-settle.ts`, `session-revive.ts`, `session-titles.ts`, `cli-session-files.ts` | each session is a git worktree on branch `ucch/{hash}` under `WORKSPACE_ROOT/.worktrees/{projectId}/{hash}`; settling, reviving an archived or settled session, titling, removing the CLIs' own transcripts when a session is deleted |
| Terminals | `terminals.ts`, `terminal-bridge.ts`, `terminal-executor.ts`, `shell/` | PTY per tab, caps, idle close, shell rc files that wire the OMP bridge into hand-run CLIs; `TerminalExecutor` types an agent's command into an open pane and reads output and exit status back between invisible OSC marks |
| SSH hosts | `ssh-hosts.ts`, `ssh-routes.ts`, `ssh-terminal.ts`, `ssh-executor.ts`, `sftp-files.ts`, `remote-chat.ts` | the Terminal section's servers: saved per workspace (secret encrypted, host key trusted on first use), interactive shells shaped like a local pty, files over SFTP, and an agent beside the terminals (see below) |
| Search and replace     | `search.ts`, `replace.ts`                                                                                                 | ripgrep with structured matches; replace only the ticked ranges that still match                                                |
| Uploads | `uploads.ts`, `extract.ts`, `link-fetch.ts`, `describe-image.ts`, `transcribe-routes.ts` | attachments staged at `WORKSPACE_ROOT/.uploads/{projectId}`, outside every tree, with their text extracted once |
| Preview                | `preview.ts`, `port-watcher.ts`                                                                                           | reverse proxy for `p{port}-{hash}` hosts, preview cookie, static-folder previews, `port.opened/closed`                      |
| Collab                 | `collab.ts`, `collab/*`, `collab-link.ts`                                                                               | Hocuspocus process for notes and files; Yjs ↔ ProseMirror; disk merges                                                         |
| Notes, diagrams | `notes.ts`, `notes-routes.ts`, `note-markdown.ts`, `note-files.ts`, `diagrams.ts`, `mermaid-repair.ts` | project documentation pages (with `[[wiki links]]` and `#tags`), Mermaid diagrams generated from the codebase |
| Knowledge and Resources | `workspace-notes-routes.ts`, `knowledge.ts`, `knowledge-graph.ts`, `knowledge-routes.ts`, `knowledge-catalog.ts`, `knowledge-summaries.ts`, `agent-knowledge.ts`, `resource-stores.ts`, `resource-index.ts`, `resource-routes.ts` | the workspace's shared notes, knowledge bases (documents with an entity graph) and Resources (built-in disk or S3 stores); every agent is handed a one-line-per-item catalogue and reads with `knowledge_list` / `knowledge_read` / `knowledge_search` ([`workspace-knowledge.md`](./workspace-knowledge.md)) |
| `.agent/` files | `agent-sync.ts`, `agent-notes.ts`, `agent-todo.ts`, `agent-shared-files.ts`, `project-commands.ts`, `env-vault.ts`, `env-vars.ts`, `env-routes.ts`, `commands-routes.ts` | what the harness writes for agents: notes as Markdown (both ways), the Tasks board as `todo.md` (one way), command buttons and the encrypted `env.val`, kept live in every worktree ([`agent-storage.md`](./agent-storage.md)) |
| Tasks                  | `tasks.ts`, `tasks-routes.ts`, `task-pipeline.ts`, `task-scheduler.ts`                                                | Kanban board whose cards an agent carries through research → work → verification                                              |
| Databases              | `database-connections.ts`, `database-routes.ts`, `db-manager/*`, `dev-database.ts`                                    | saved MySQL/Postgres servers, a phpMyAdmin-style manager, per-project dev databases                                             |
| Agents' use of variables | `env-use.ts`, `env-request.ts`, `env-run.ts`, `env-mask.ts` | `EnvUseService` stores each request (`env_use_requests`, references only), waits for a person, opens the named values with the project key from the approve route, and uses them. Values are held in memory only, for an unused or a session's approval; the project key is never kept. `env-mask.ts` takes values back out before anything is cut, stored or returned |
| Keys | `keys.ts`, `keys-routes.ts` | per-project secrets, encrypted at rest |
| Account keys and subscriptions | `account-keys.ts`, `model-keys.ts`, `key-credits.ts`, `agent-profiles.ts`, `profile-ref.ts`, `session-warmup.ts`, `step-up.ts` | the account's OpenRouter/Resend keys (masked without decrypting; revealing one needs a password step-up in the last 5 minutes), named OpenRouter and AnonRouter model keys, credits left, and named Claude Code / Codex logins ("Work", "Personal") with their limit state, and each login's session timer: a cron schedule (in the account's timezone, at most hourly) at which one small no-tools prompt runs on it so the plan's 5-hour window starts then |
| Public sites           | `public-routes.ts`                                                                                                          | read-only notes, files and history at `/shared/{slug}`                                                                        |
| Providers | `providers.ts`, `quotas.ts`, `openrouter.ts`, `host-path.ts` | credential directories, environments, probes, quota meters, model catalogue; PATH refreshed without a restart after a CLI install |
| Agent coordination | `subagents.ts`, `agent-messaging.ts`, `choices.ts`, `bridge-leases.ts`, `peer-review.ts`, `council.ts`, `deliberations.ts` | `ucch_agent` child sessions (`agent_runs`, foreground or background), the project-local mailbox (`agent_messages`), choice cards a waiting subagent holds open, `@reviewer` / `@council` ([`agent-coordination.md`](./agent-coordination.md)) |
| Orchestrator | `orchestrator/{service,routes,guide}.ts`, `enquiries.ts` | a project's read-only manager session and its staff: tools by role (checked again on the server), routing, reports, and check → merge one at a time through `SessionLanding.landStaff` (never pushes). `threads.staff_state` is the durable step; a sweep every minute resumes it. `EnquiryService` reads what waits from `threads.open_asks` |
| Projects page | `project-board-routes.ts` | a project's stage, place and card details |
| Shared browser | `packages/browser`, `browser.ts` | one headless Chromium; a context per (project, session name), tab locks, private-network policy, state saved under `CREDS_ROOT/browser`; REST under `/api/projects/:hash/browser`, live view on `/browser-ws` ([`agent-browser.md`](./agent-browser.md)) |
| Code index | `code-index/*` | codebase-memory-mcp behind the `code_*` tools (see §7) |
| OMP                    | `omp-overlay.ts`, `omp-handoff.ts`, `omp-memory*.ts`, `omp-review.ts`, `omp-bridge-config.ts`, `bridge-leases.ts` | the OMP provider's server half                                                                                                  |
| Runtimes               | `runtimes/manager.ts`, `runtimes/{php,composer,node,bun,dotnet,rust}.ts`, `runtimes-routes.ts`                                | per-project toolchain versions, see below                                                                                       |
| Framework profiles     | `framework-profile.ts`, `packages/protocol/src/frameworks.ts`                                                                 | what choosing Laravel, Next.js, React, ASP.NET or Rust sets up, see below                                                       |
| Observability | `metrics.ts`, `metrics-history.ts`, `metrics-url-routes.ts`, `resource-sampler.ts`, `resource-history.ts`, `resource-consumers.ts`, `watchdog.ts`, `audit.ts`, `usage-report.ts`, `storage.ts`, `chat-export.ts` | `/metrics`, per-service memory/CPU and the last hour of samples, alerts, the activity log, Settings → Admin → Usage (cost and turn health per workspace), disk and table sizes, `/export-chat` |
| Resource governor | `resource-governor.ts`, `server-settings-routes.ts` | keeps the server under the CPU and memory limits set in Settings (see below) |
| Process hygiene | `child-priority.ts`, `worker.ts`, `project-files.ts` | OOM score and nice for children; observable queues; removing a deleted project's processes and folders |
| Request safety | `http-guards.ts`, `login-throttle.ts`, `log-redact.ts`, `crypto.ts`, `field-guard.ts` | API-wide request checks, the per-account sign-in brake, keys and passwords censored before a log line is written, AES-256-GCM, per-field write conflicts |

**Runtimes.** Each provider downloads a version into `RUNTIMES_ROOT/{runtime}/{version}` and the manager links the project's choice into `RUNTIMES_ROOT/projects/{projectId}/bin`, which is first on PATH for terminals, command buttons, the preview's dev server and every agent turn. The choice is `.agent/runtimes.json` (committed): `latest`, `system`, a major, `x.y`, `x.y.z`, `lts` (Node, .NET: the index's own tag, kept beside the install in `.ucch-tags.json`) or, for Rust, `stable | beta | nightly`. Downloads are checksum-checked against the publisher's list: nodejs.org `SHASUMS256.txt`, bun's release `SHASUMS256.txt`, getcomposer.org `.sha256sum`, the .NET release metadata's sha512, and a pinned `rustup-init` hash. Rust toolchains share one `RUSTUP_HOME` (`rust/.rustup`); a version's `bin/` links into its toolchain. Only PHP is linked and installed for a project that does not name it; every other runtime is "system" until `runtimes.json` names it, so a project never downloads what it does not use. `envFor(cwd)` adds the per-process variables next to PATH: package caches per workspace under `RUNTIMES_ROOT/cache/w-{workspaceId}` (`CARGO_HOME`, `NUGET_PACKAGES`, `COMPOSER_HOME`, `npm_config_cache`, the pnpm store, `BUN_INSTALL_CACHE_DIR`, …), with `CARGO_INSTALL_ROOT` set to the project's `bin` so `cargo install`ed tools land on its PATH, plus `DOTNET_ROOT` and `RUSTUP_HOME` / `RUSTUP_TOOLCHAIN`.

**Framework profiles.** A profile is a data record in `packages/protocol/src/frameworks.ts` (browser-safe): options with defaults, and pure functions from the chosen options to runtime selections, command buttons, `.env` defaults, per-process env, preview port, a starter command and an agent hint. `planFramework` is the one derive function the dialog's summary and the server both use. The choice is `.agent/framework.json`, committed. `applyProfile` (`framework-profile.ts`) is additive: it adds runtime selections the repo does not already state (the repository's `composer.json`, `engines`, `.nvmrc`, `global.json` and `rust-toolchain` win), command buttons whose ids are free, `.env` keys that are absent and small files that do not exist. It records a hash of each command it wrote, so a later change replaces only the ones nobody edited. For an Empty or New Repo project the starter (`composer create-project`, `create-next-app`, `create-vite`/`create-rsbuild`, `dotnet new`, `cargo init`) runs in the clone reactor's `settle` step before the first commit: in a `{name}-starter` folder inside the project (argv only, 5-minute limit, after the profile's toolchains are installed), then moved up without overwriting anything but the README; `.gitignore` and `.env` are merged. The result goes into `.agent/index.md` as a `## Framework` section between markers (counted in `agent-context-budget.json`), and the preview port is set when none is. `project.framework_set` → `project.framework_changed` re-applies a profile later, or with `null` dismisses the "looks like Laravel" offer the project page shows for a matching detected stack. Set `FRAMEWORK_SCAFFOLD=off` on a server without registry access.

**SSH hosts and the terminal agent.** The workspace's Terminal section (`/{ws}/terminal`) lists `ssh_hosts`. The password or private key is encrypted under `SECRET_KEY` and decrypted only when a connection opens. The host key is pinned on first use, and a different key is refused until a manager re-trusts the host (`/api/ssh-hosts/:id/retrust`). `ssh-terminal.ts` wraps an `ssh2` shell so the terminal reactor runs it like a local PTY: it connects in the background and holds input and resizes until the shell is up. Files go over SFTP (`sftp-files.ts`). The agent column beside the terminals (`/api/ssh-hosts/:id/chat`, `remote-chat.ts`) gets `bash` and the file tools and nothing that assumes a project. It uses the composer's model picker. With a pane open on that host, its commands are typed into that pane through `TerminalExecutor`, so the person watches them run and `cd`/`export` carry over. With no pane open, they run in a background shell through `SshExecutor`.

**Agents started while you type.** Claude Code takes one to two seconds to load a session and connect its tools. So the first draft of a message (`onDraft` in `ws.ts`) starts it in `WarmRuns` (`warm-runs.ts`), with nothing on stdin. `#prepareWarm` runs the same setup as a turn (`#runCli` with `prepare`). The turn still sets itself up in full, and takes the waiting process only when `launchKey` and the bridge's config are identical; otherwise it ends that one and starts its own. Until then the bridge token is refused (`BridgeLeases.reserve`). A waiting process is ended with SIGKILL, since on SIGTERM Claude Code adds to the transcript. It is also ended the moment it prints `init`: a resumed session may answer a stopped background task by itself, which would use the person's plan. The draft names the harness, model, effort and plan mode the message will have; one that left any out would start a process no turn can use. A change of these is sent only when made in that window, so two windows on different models do not answer each other. Only ordinary Claude Code turns on the main server are prepared. Codex is ready in about 0.3 s, so it is not.

**Resource governor.** The turn scheduler only decides who may start. `ResourceGovernor` decides who must pause, against the CPU and memory limits in `server_settings` (Settings → Admin, held in memory and written through). When CPU stays over its limit, the newest running turn is frozen: its process group is SIGSTOPped, or the native loop is held at its next step. Frozen turns thaw oldest first once CPU drops, and one turn is always left running. Memory counts as over when its share is at the limit or when memory pressure (PSI `some avg10` from the cgroup's `memory.pressure`, else `/proc/pressure/memory`) reaches `memoryPressurePercent`. Then it acts in steps: new turns are held back and idle, unwatched browser sessions are closed (`BrowserManager.reclaim`); if it stays over, the newest turn is frozen, one per step, leaving one running. Only at `memoryHardLimitPercent` (default 95), or after a turn has been frozen for 10 minutes, is a turn stopped the way the Stop button does it, and continued on its session once there's room. The stop picks a turn with no tool call open, and waits up to 60 s for one when every turn has a call open. Memory-frozen turns thaw oldest first once memory is under the resume line and pressure under half its threshold. When no agent is running, waiting would free nothing, so one may start, continue or thaw while memory is under `idleMemoryLine`: the hard limit less the resume margin, never below the limit itself. A handover's brief waits at most 60 s for a slot, then the conversation goes over as it was said. The policy is pure, with readings, clock and turns injected. Per-kind memory estimates (`AGENT_*_MEMORY_MB`) and an optional shared `AGENT_MEMORY_BUDGET_MB` gate admission.

**Per-turn memory caps (not built).** Freezing stops a turn's growth but frees nothing; the kernel's throttle would. It needs a writable, delegated cgroup v2 subtree, which the container does not have today (`/sys/fs/cgroup` is mounted read-only and the server runs unprivileged). To add it: run the container with its own cgroup namespace and a writable cgroup mount (`cgroupns: private` in compose, and either the server as root in the container or the subtree `chown`ed to its user at boot); enable the `memory` controller in the parent's `cgroup.subtree_control` after moving the server's own processes into a leaf (`/sys/fs/cgroup/server`); give each turn a child cgroup (`/sys/fs/cgroup/turns/<threadId>`) with `memory.high` (reclaim and throttle, no kill) at the turn's share and `memory.max` above it as a backstop; and write the turn's process-group leader into its `cgroup.procs` right after spawn, so its children inherit it. Removing the directory once the turn ends cleans it up.

---

## 5. Web internals

- **Routes** (`apps/web/src/app`): `(app)` holds the signed-in app: `/{workspaceHash}` dashboard, `/code`, `/p/{projectHash}` (chat, `/{sessionHash}`, `documentation`, `tasks`, `keys`, `activity`, `manage`), `/s/{sessionHash}` (a session workspace's chat), `/knowledge` (notes, `notes/{noteId}`, `graph`, `search`, `bases`, `{baseId}`), `/terminal` (SSH hosts and their agent), `/database/...`, `/publish`, `/todo`, `/workspace-settings/...`, `/setting/...`, `/invite/{token}`, and a `[...legacy]` catch-all that redirects old addresses. Outside it: `/login`, `/shared/{slug}/...` (public sites: notes, documents, timeline), `/offline`, `/healthz`, `/file-icons/*`, `/dev/themes`.
- **Workspace kinds**: `workspaces.kind` is `project` (named codebases) or `session` (each project row is a lightweight chat with its own files and terminal). Only the UI treats them differently.
- **The project header** switches between view modes (Chat, Terminal, Changes; `view-mode-toggle.tsx`). Toggles for the Browser view, the documentation, the file explorer and file search sit beside them (`file-explorer-toggle.tsx`). The documentation, the file explorer and the search share one column at the right (`right-sidebar.tsx`), and the first two share their rows' look (`tree-parts.tsx`). The Browser view streams a session's tabs live from `/browser-ws`, where a person can take a tab over from the agent.
- **The shell is a layout** (`app-shell.tsx`): the icon rail, the section panel, the header and the session/workspace resolution render once and stay mounted across navigations.
- **Instant navigation** (`apps/web/CLAUDE.md`): every route has a `loading.tsx` skeleton; layouts await nothing; navigation only goes through `TransitionLink` / `useTransitionRouter`; data changes invalidate queries rather than calling `router.refresh()`. `navigation.test.ts` enforces the mechanical parts.
- **Data**: TanStack Query, with a persisted cache for recent projects. `lib/warmup.ts` and `lib/preload.ts` load a small, fixed set of data once the shell is idle (`route-warmup.tsx`). Pages are never pre-rendered in the background.
- **Realtime** (`lib/realtime.tsx`, `lib/realtime-cache.ts`, `lib/thread-store.ts`): one socket per tab. A cache bridge maps each incoming event to the query keys it invalidates. A client thread store holds durable messages apart from the live streaming tail, so a token re-renders only the tail.
- **Heavy editors are code-split**: CodeMirror plus vim, Tiptap, tldraw, Mermaid and xterm load the first time they're needed (`components/on-demand.tsx`, `CHUNKS`).
- **Browser imports**: client code takes values from `@ucch/protocol/plain` and types from the barrel, so zod isn't shipped to every page.
- **PWA**: manifest and icons always; Serwist service worker and offline page with `NEXT_PUBLIC_PWA=1`; an update toast when `BUILD_ID` changes.
- **Web vitals**: `vitals-reporter.tsx` posts LCP, INP, CLS, TTFB and custom timings to `/api/metrics/vitals`, sampled by `NEXT_PUBLIC_VITALS_SAMPLE_RATE`.

---

## 6. Data model

`events` is the source of truth for project activity. The other project-activity tables are projections maintained in the same transaction (`packages/db/src/schema.ts`). The rest are plain tables.

| Table                    | Kind          | Holds                                                                                                                                                                            |
| ------------------------ | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `users`                | table         | accounts: email, name, avatar (URL or `data:`), password hash, GitHub id, encrypted OpenRouter/GitHub/Resend/Claude credentials, default model/provider, agent permission mode |
| `server_settings` | table | one row for the whole server: resource limits (the governor) and code-index limits |
| `sessions`             | table         | sign-in sessions (cookie → user), expiry                                                                                                                                        |
| `workspaces`           | table         | name, hash, kind, logo, archived, `credential_policy`, `agent_settings` (jsonb), dedicated credentials                                                                       |
| `ssh_hosts` | table | a workspace's SSH servers: address, user, auth method, encrypted password or key (and passphrase), host-key fingerprint pinned on first use |
| `resource_stores` | table | a workspace's S3-compatible Resources stores (endpoint, bucket, prefix, encrypted secret); the built-in disk store has no row |
| `resource_index` | table | what agents know about each Resources file: status, text size, start of the text for search, a one-line summary; rebuilt when the etag or mtime moves |
| `knowledge_bases` | table | a workspace's named folders of documents a chat can be answered from |
| `knowledge_documents` | table | one document in a base: text read out of it, its slice of the entity graph (`model` or `heuristic`), status |
| `workspace_members`    | table         | role (`owner`/`admin`/`member`/`viewer`), `can_create_project`, `can_create_session` overrides                                                                       |
| `workspace_invites`    | table         | invite token hash, role, expiry, revocation                                                                                                                                      |
| `projects`             | projection    | workspace, hash, name, repo URL/branch, detected stack, container state, preview port/folder, public slug, `omp_trusted`, task settings, card (`stage`, `stage_position`, `project_type`, `description`, `goal`, `link_*`)                                        |
| `threads`              | projection    | sessions/conversations: hash, title, provider, model, status, session token, worktree state, base branch, `tree_hash`, `handoff_from_thread_id`, credential source, `role`, `orchestrator_thread_id`, `staff_state`, `staff_report`           |
| `events`               | **log** | `(stream, seq)` per thread/project, type, JSON payload, timestamp                                                                                                              |
| `turns`                | projection    | one agent turn: provider, model, usage and cost, stop reason, checkpoint shas, whether it had the `code_*` tools (`code_index`) and its Read/Grep/Glob calls (`lookup_calls`)        |
| `project_stats`        | projection    | per-project counters for the dashboard and sidebars (turns, failures, tokens, cost, last activity)                                                                               |
| `subagents`            | projection    | subagents a turn spawned and their results                                                                                                                                       |
| `previews`             | projection    | published commit previews (defined; nothing builds one yet)                                                                                                                      |
| `reviews`              | table         | OMP code reviews: scope, status, verdict, findings                                                                                                                               |
| `secrets`              | table         | encrypted per-project environment values                                                                                                                                         |
| `database_connections` | table         | a workspace's saved MySQL/Postgres servers (password encrypted)                                                                                                                  |
| `notes`                | table         | documentation pages: tree position, title, icon, cover, ProseMirror body, plain text for search                                                                                  |
| `note_ydocs`           | table         | each note's Yjs state, projected back to `notes`                                                                                                                               |
| `note_links` | table | links out of a page (`[[wiki]]` and page-link blocks), rewritten on every save; unresolved links wait by title |
| `note_tags` | table | a page's `#tags`, lower-cased |
| `timeline_tasks`       | table         | Unused: the removed Gantt page's rows                                                                                                                                                   |
| `project_tasks`        | table         | Tasks-board cards: stage, status, research, verification, feedback                                                                                                               |
| `session_queues` | table | a session's task queue: items and their states, the messages still to send, failures in a row; carried on after a restart |
| `project_keys`         | table         | the project's saved keys (encrypted)                                                                                                                                             |
| `account_keys` | table | display metadata for the account's OpenRouter and Resend keys (prefix, last four, used, revealed); the ciphertext stays on `users` |
| `model_keys` | table | named model keys (OpenRouter, AnonRouter), encrypted; one OpenRouter key is the account default; optional AnonRouter management key for the balance |
| `git_accounts` | table | named GitHub/GitLab/Gitea accounts: fixed `base_url`, login, encrypted token, scopes |
| `agent_profiles` | table | named Claude Code / Codex logins per subject: folder under `CREDS_ROOT`, sign-in status, when a plan limit lifts, the session timer (`warmup_cron`, `warmup_timezone`, last run and result) |
| `project_profile_defaults` | table | which profile a person's new sessions in a project use, per provider |
| `audit_log`            | table         | the activity log: who, what, target, summary, details                                                                                                                            |
| `agent_messages` | projection | the project-local agent mailbox between sessions (sender, reply-to, depth, delivered) |
| `agent_runs` | table | `ucch_agent` child runs: parent and child thread, background or not, provider, model, routing, result |
| `agent_deliberations`  | table         | `@reviewer` and `@council` runs: kind, the turn reviewed or held, status, members, verdicts or positions by round and the conclusion, cost (projected from `agent.peer_review_*` / `agent.council_*`) |
| `code_index_projects`  | table         | one project's code index (plan7): CBM name `ucch_<projectId>`, checkout path, state (`none`/`queued`/`indexing`/`ready`/`stale`/`error`/`disabled`), indexed commit and time, node/edge counts, size, CBM's last error as it came |
| `code_index_workspaces` | table        | a workspace's cross-project linking run: state, when it ran, how many links, outcome |

Migrations live in `packages/db/migrations` (109 of them, up to `0108_session_queues.sql`) and run on every server boot (`packages/db/src/bootstrap.ts`).

**Disk layout** (in production everything is under `/data`):

| Path                                                  | Holds                                                                                                                  |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `WORKSPACE_ROOT/{projectId}/`                       | the project's own checkout                                                                                             |
| `WORKSPACE_ROOT/.worktrees/{projectId}/{treeHash}/` | one session's git worktree                                                                                             |
| `WORKSPACE_ROOT/.uploads/{projectId}/`              | staged attachments (`{id}` + metadata), swept after `UPLOAD_TTL_HOURS`                                             |
| `{project}/.agent/` | what agents read: `index.md`, `diagrams/*.mmd`, `notes/` (documentation as Markdown), `todo.md` and `references/todo/` (the Tasks board), `commands.json` (command buttons), `env.val` (encrypted environment variables), `runtimes.json`, `framework.json` |
| `WORKSPACE_ROOT/.knowledge/` | knowledge-base originals and their extracted text, per base |
| `WORKSPACE_ROOT/.resources/{workspaceId}/` | the built-in Resources disk store (`WORKSPACE_ROOT/.resources-index/` caches the text read out of Resources files) |
| `RUNTIMES_ROOT/` (default `runtimes` beside `CREDS_ROOT`) | toolchain versions, per-project `bin/` links, per-workspace package caches |
| `CODE_INDEX_ROOT/` (`/data/code-index`)            | the code index, `0700`: `cache/` (CBM's indexes, `ucch_<projectId>.db`, and `_config.db`), `run/` (the daemon's rendezvous), `home/` (the HOME CBM runs with), `bin/` (the `curl` stub) |
| `CREDS_ROOT/{subject}/claude`, `/codex`, `/omp` | CLI logins (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, OMP's agent dir), `0700`, per user or `ws-<workspaceId>`; a named profile gets its own folder beside the default one |
| `CREDS_ROOT/browser/` | saved state of the shared browser's sessions |
| `/data/postgres`, `/data/mysql`                   | embedded database data                                                                                                 |
| `/data/secrets`                                     | generated `secret_key`, database passwords, default user password                                                    |
| `/data/backups/<timestamp>/`                        | `ucch-backup` output                                                                                                 |

---

## 7. Agent providers

```mermaid
flowchart LR
  reactor["AgentTurnReactor"] --> native["native<br/>@ucch/agent runTurn<br/>(in process, OpenRouter)"]
  reactor --> host["ProcessHost<br/>argv arrays, prompt on stdin,<br/>child-priority prefix"]
  host --> claude["claude -p<br/>stream-json"]
  host --> codex["codex exec --json"]
  host --> omp["omp --mode rpc-ui<br/>JSONL RPC"]
  claude -. MCP stdio .-> bridge["omp-bridge"]
  codex -. MCP stdio .-> bridge
  bridge --> omp2["omp --mode rpc --no-session<br/>(one per tool call)"]
  bridge -. "Unix socket lease" .-> reactor
```

| Provider id | UI name         | Runs                                      | Billing                                           | Session continuity                                |
| ----------- | --------------- | ----------------------------------------- | ------------------------------------------------- | ------------------------------------------------- |
| `native`  | Custom (legacy) | `packages/agent` loop in-process        | the account's OpenRouter key                      | the event log is replayed into context            |
| `claude`  | Claude Code     | `claude -p --output-format stream-json` | the person's (or workspace's) Claude subscription | `--resume <session>`                            |
| `codex`   | Codex           | `codex exec --json`                     | the ChatGPT subscription                          | `exec resume` (never `--ephemeral`)           |
| `omp`     | Custom          | `omp --mode rpc-ui`                     | the OpenRouter key                                | `--resume` with a per-project `--session-dir` |

- **The interface** (`packages/providers/src/types.ts`): every provider normalises into the same event vocabulary, so the UI, revert logic and audit never fork per provider.
- **ProcessHost** (`process.ts`): commands are argv arrays, never shell strings, and the prompt goes on stdin so it never appears in `ps`. Today the processes run on the host, in the workspace directory. A `docker exec` host would implement the same two methods.
- **Billing safety**: `FORBIDDEN_ENV` keeps `ANTHROPIC_API_KEY` and similar out of CLI environments, so a subscription turn can never fall back to a pay-per-token key. OMP gets an explicit allowlist (`OPENROUTER_API_KEY` only), and any other `*_API_KEY` / `*_OAUTH_TOKEN` stops the run from starting (`omp-credentials.ts`).
- **Untrusted repositories don't configure the agents**: `claude --setting-sources user`, `codex --ignore-rules`, and OMP `--no-extensions --no-rules` plus a guard hook and a per-turn overlay. `--no-lsp` and debugging stay off unless the project is marked trusted.
- **OMP** is pinned (18.14.1, `/opt/omp`, SHA-256 checked at build) with its ~120 MB of native modules unpacked once at build time into `PI_NATIVES_DIR`. New "Custom" threads use it only with `OMP_ENABLED=true`. `NATIVE_LOOP_FALLBACK` keeps threads already on the native loop running there.
- **omp-bridge** (`packages/omp-bridge`): an MCP stdio server that gives Claude Code and Codex the tools `omp_task`, `omp_review`, `omp_symbols`, `omp_rename`, `omp_codemod`, `omp_debug`, `omp_recall`, `omp_retain` and `omp_handoff_brief`. Each call is one `omp` process billed to OpenRouter. It takes a slot from the server's scheduler over `UCCH_SCHEDULER_SOCK`, and the call's own guard overlay denies subagents every tool the call didn't ask for.
- **Shared browser**: the `browser_*` tools (`browser_open`, `browser_navigate`, `browser_act`, `browser_snapshot`, `browser_screenshot`, `browser_extract`, `browser_design`, `browser_compare`, …) reach every harness the same way: the native registry when `RegistryOptions.browser` is set, MCP tools on the bridge for Claude Code and Codex (`UCCH_BROWSER=1`, over the scheduler socket), and host tools for OMP (whose own `browser` tool stays off). All of them go to the one `BrowserManager` in the server ([`agent-browser.md`](./agent-browser.md)).
- **Code index** (plan7, `apps/server/src/code-index/`): every harness gets the same seven read-only tools, `code_search`, `code_symbol`, `code_outline`, `code_trace`, `code_architecture`, `code_impact` and `code_links` (`CODE_INDEX_TOOL_NAMES`, `packages/protocol/src/code-index.ts`).
  - **Behind them** is codebase-memory-mcp (CBM, pinned `CBM_VERSION`/`CBM_SHA256` in the image, `/opt/cbm/bin`). The server is its only client: one MCP session over stdio (`cbm-client.ts`) and one daemon, run with an explicit environment under `CODE_INDEX_ROOT`. That environment has no credentials and no real home, and a `curl` stub first on `PATH` keeps the update check CBM runs after each `initialize` on the machine. The client starts lazily and runs under `child-priority` niceness. After a crash it restarts with backoff from 1 s to 60 s. `dispose()` runs at shutdown.
  - **Reaching them:** native through the registry (`RegistryOptions.codeIndex`, appended at the end of `ALL`, never on the `minimal` preset); Claude Code and Codex through the OMP bridge (`UCCH_BRIDGE_CODE_INDEX=1`, pre-approved in `OMP_BRIDGE_READ_TOOLS`); OMP as host tools (`HOST_TOOLS`). Every call arrives at `AgentTurns.collaboration()` and goes to `CodeIndexTools.call(threadId, …)` (`tools.ts`), the security boundary. The session decides the workspace and project, and `project` is a name looked up among that workspace's projects. CBM's arguments are built on the server. Paths outside the project's checkout and cross-project edges leaving the workspace are dropped.
  - **Drift layer:** the session's changed files since the indexed commit (plus untracked files) are marked in the answers, and `code_search` greps them too.
  - **Lifecycle** (`service.ts`): its own queue, `concurrency` jobs at once, admitting nothing while the resource governor holds. `index` indexes a project's main checkout asynchronously and polls it. `delete` drops an index. `cross` links a workspace's projects, each project as the source with the others as targets, debounced 60 s after an index. Indexing is triggered by a clone, by a moved default-branch HEAD (checked every 5 min and on `thread.settled`), by switching the workspace on, and by Reindex. Boot reconciles the rows with CBM's projects. A failed reindex leaves the old index serving (`stale` plus `last_error`).
  - **When a turn has them:** the admin setting is on for that provider, the binary probed OK, the workspace's `codeIndex.enabled` is on, the session isn't sealed, and the project's index serves. A resumed CLI session keeps the tool list it started with (`SessionPrefix.tools.codeIndex`, the `c` flag in `sessionTools`).
  - **Prompt:** `CODE_INDEX_RULES`, plus a `<workspace_projects>` map in a linked project workspace.

### Recovering from failures

- **Provider failures.** `classifyFailure` (`packages/protocol/src/failure.ts`) names what ended a turn. The native loop sends a model request again after 1, 4 and 15 s while nothing of the reply has arrived (`completeWithRetry` in `loop.ts`). A turn that still fails goes through `decideRetry` (`turn-retry.ts`), which counts the tries from the thread's own log, before its end is stored: `agent.turn_failed` carries `category` and `willRetry`, and in the same transaction a `thread.resume_scheduled` with the reason `provider`, so a crash cannot lose the try. Whatever waits on a turn (subagents, the task pipeline, the session queue, message delivery, the run driver) must treat `willRetry` as not over. `#retriesExhausted` moves a run or shows the `provider_down` card.
- **Database outages.** `EventStore.append` tries again for 60 s on a lost connection, in order per stream, and looks for its own rows first so a lost answer is not a second write. How a turn, compaction or switch ended is stored for as long as it takes (`#untilSaved` in `agent.ts`).
- **Uncaught errors.** `process-guard.ts`: an unhandled rejection is logged and survived (more than 20 in a minute restarts the server); an uncaught exception shuts down in order and exits 1. The shutdown runs every step whichever fails, and ends by force after 60 s. `boot-record.ts` keeps why the last process ended and the history of starts.
- **Measuring it.** `reliability.ts` reads the figures for `GET /api/admin/reliability` from the event log, and sends `needsPerson` events to the watchdog's `notify`.

### Agent instructions

Every harness keeps its own system prompt. UCCH only appends to it: one shared rule set in `packages/protocol/src/harness-instructions.ts` (`UCCH_WORKING_RULES`, `DEFAULT_MODE_RULES`, `buildRuntimeInfo`) and the guides in `model-routing.ts` (`UCCH_AGENT_GUIDE`, `UCCH_SUBAGENT_RULES`). `apps/server/src/cli-instructions.ts` (`assembleCliInstructions`) assembles what a CLI turn gets. The thread's log records each part as a `context.injected` row.

`PLAIN_LANGUAGE_RULE` (same file) says how chat replies are written: plain language, main point first. It is a line of `UCCH_WORKING_RULES`, and is also in `HARNESS_RULES` and the `/btw` prompt.

| Harness     | Channel                                                                                                                                                    | What it gets, in order                                                                                                                                                                                                                                                                                                                                   |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| native      | the loop's system prompt (`packages/agent/src/prompt.ts`)                                                                                                | `HARNESS_RULES` (which covers the same ground in the native loop's own words: citations, honest failures), mode rules, `WIDGET_PROMPT` with the CLI's path (when the turn has `bash`), stack, `.agent/` knowledge, AGENTS.md, file tree; then the server's extras: collaboration and `ucch_agent` guides, `UCCH_SUBAGENT_RULES` for a child session, plan-mode rules, knowledge-base passages |
| Claude Code | `--append-system-prompt`, every turn                                                                                                                     | `<project-knowledge>` (capped at 24 KB), `UCCH_WORKING_RULES`, `DEFAULT_MODE_RULES` (not on a plan draft), `UCCH_SUBAGENT_RULES` (child session), the guides for the tools the turn really has, `WIDGET_PROMPT`, `<runtime_info>`                                                                                                            |
| Codex       | in the message (`codexPrompt`): `<ucch_instructions>…</ucch_instructions>` then `<user_request>…</user_request>`; a `/command` is sent unchanged | a new session: the image rules, then the same list as Claude Code. A resumed session: the image rules, plus the collaboration and `ucch_agent` guides when messaging is on, because its history holds the rest                                                                                                                                         |
| OMP         | `--append-system-prompt`, every turn                                                                                                                     | knowledge, `UCCH_WORKING_RULES`, `DEFAULT_MODE_RULES` (not on a draft), the research or documentation rules, `UCCH_SUBAGENT_RULES`, guides, `WIDGET_PROMPT`, `<runtime_info>`                                                                                                                                                                  |

The rules behind it, taken from t3code:

1. **Append, never replace.** The CLI's own prompt stays.
2. **Fixed text first, interpolation last.** The shared blocks contain no values, so the cached prefix holds. The harness, model, effort and working directory go in `<runtime_info>` at the end, sanitised so they can't close the block.
3. **Only describe tools that exist on this turn.** A guide for a missing tool steers the model wrong. `cli-instructions.test.ts` checks every provider × tool combination.
4. **Short, imperative, specific.**
5. **Fence untrusted or contextual text.** That covers `<user_request>`, `<project-knowledge>`, `<document>` in the graph call, knowledge-base passages labelled reference data, and the handover transcript labelled historical data.
6. **Budget every block.** `agent-context-budget.test.ts` fails when a fixture turn grows more than 5% past `agent-context-budget.json`. The snapshots in `__snapshots__/cli-instructions.test.ts.snap` show every wording change in review.

Three things were left out on purpose:

- No "put it all in your final reply" note for Claude Code. UCCH streams the text Claude writes before a tool call in full (`--include-partial-messages`).
- No re-send of the rules to a resumed Codex session. `codex exec --json` reports no auto-compaction, and the ways UCCH empties a session itself (clear, handover) start a new one, which gets everything.
- No model evals yet (plan1 §5.3, "optional, later").

The chat opens a `[name:line](relative/path:line)` citation in the file viewer at that line (`apps/web/src/lib/file-href.ts`, `markdown.tsx`).

### Designer mode

`/design`, or the composer's Design chip, turns Designer mode on for a session. It stays on until it is turned off. It is a `thread.update { design }` stored in `threads.design` and served with the thread, so it survives reloads and every window on the thread agrees. While it is on, each message is sent with `mode: "design"`. A message that asks for plan, research or documentation is that mode instead, for that one message only.

**The design file.** A design is a file in the session's worktree, `designs/<name>.design.json`. It uses a small format of UCCH's own (`packages/protocol/src/design.ts`):
- A `frame` is an artboard, with optional auto-layout.
- `rect`, `ellipse`, `text`, `image` and `line` nodes take any CSS colour.
- An `html` node is a standalone HTML file rendered at the node's size.

Positions are absolute, so a model can write them without arithmetic. The file is read leniently (`parseDesign`): a slip by the model drops one node, never the board. Because designs are files, they are versioned with the branch and show up in Changes.

**What the AI is told.** `DESIGN_RULES` describes the format and the frame sizes. The CLIs get it after the message (`apps/server/src/design.ts`, `designPrompt`), logged as `context.injected { source: "design" }`. The native loop gets it in its system prompt. Both get it with the list of designs already in the worktree. No tools are added: harnesses edit the file with their own file tools.

**The board.** The session's Design view (`apps/web/src/components/design/`) is a tldraw editor with tldraw's own UI hidden. It holds custom shapes only (`design-shapes.tsx`), because tldraw's built-in shapes take a fixed palette.
- `lib/design-doc.ts` maps the file to board shapes and back. It also holds the auto-layout maths.
- The toolbar adds frames, shapes, text, images (uploaded to `designs/assets/`) and template layouts (`lib/design-templates.ts`).
- The inspector edits the selection.
- Edits are saved into the same file with `ifVersion`. A conflict takes the newer file.

**HTML parts.** These are shown in a `sandbox="allow-scripts"` `srcdoc` frame, which has an opaque origin. The page fetches their relative images and inlines them as data URLs, and puts a CSP first (`lib/design-html.ts`).

**Export.** The toolbar exports the selection, or every frame, as PNG, JPG or PDF. PNG and JPG are one picture. A PDF has one page per frame, or one page for a selection, written by `lib/design-pdf.ts` (JPEGs embedded as-is, no library). Pictures are drawn at 2× through tldraw's `toImage`. Each shape's `toSvg` embeds its content: images are fetched as data URLs, and HTML parts are drawn by the server's Chromium. That route is `POST /api/projects/:hash/design/snapshot`, using `BrowserManager.renderHtml`. Pages there may fetch only https and inline data, through the browser's usual refusal rules. `toSvg` reaches the worktree through `DESIGN_EXPORTS`, which is set for the length of an export. Without a browser (`BROWSER_ENABLED=false`), a part exports as a placeholder and the toast says why.

**tldraw licence.** A production build served over https from a host other than localhost needs `NEXT_PUBLIC_TLDRAW_LICENSE_KEY`. Without it tldraw hides the board (here and in notes) five seconds after it opens. `TldrawLicenseNotice` says so on the board.

**Seeing the AI's edits.** The board reloads on `file.changed`. The server's watcher drops changes to a path for 2 s after writing that path itself (`ECHO_MS`). So after its own save the board re-reads the file once that window has passed.

### Native Codex sub-agent visibility

Codex workers normalize into the same `agent.subagent_started`, progress,
output, and finish events as Claude Code and OMP. Their tools and output belong
to the worker details, while the parent chat uses the shared sub-agent group.
Start, output, and finish events are durable; progress remains transient.
Independent `ucch_agent` child sessions keep their separate lifecycle and may
continue after their parent's turn completes.

Verified against Codex CLI 0.167.0: `exec --json` emits wait items but omits
native v2 spawn, follow-up, status snapshots, and attributed worker replies.
The provider therefore tails the exact parent rollout and locates worker
rollouts using matching parent-session and agent-path metadata under that
account's `CODEX_HOME`. It retains exec collaboration-item and older rollout
support. This narrowly scoped fallback depends on private rollout formats;
unknown records and unavailable files are tolerated. If observation ends
without a terminal outcome, the card says interrupted, rather than success.

Successful spawn results establish a worker identity; wait completion only
establishes mailbox activity. Canonical agent paths, spawn call IDs, and child
session aliases correlate later updates. Child task boundaries exclude inherited
parent history, which includes copied assistant messages and synthetic aborts.
Task completion leaves the worker session reusable. Follow-up work reopens the
same card, including after parent-session resume; historical mappings are
restored without replaying old work into the new turn. Worker model metadata
comes from its attributed turn context and is retained with the durable finish
event. Encrypted task messages
are unavailable to this integration, so cards show supplied task labels and
omit unavailable descriptions/models/usage.

The native Codex detail page is also a task conversation. `thread.send` can
carry a validated `subagentId`, persisted with `user.message`. The parent
session is resumed and instructed to use native `followup_task` on that exact
existing worker. Codex 0.167.0 rejects direct `exec resume` of unloaded v2
children, so this keeps execution on the supported parent-owned path. Normal
busy guards prevent concurrent parent execution. The detail view has an
isolated draft and reconstructs the selected worker's questions, tools, and
answers from durable events; sibling output and parent commentary stay out.
When an encrypted original task brief is unavailable, the page labels the
actual parent request as context instead of inventing delegation text.

Sanitized captures and regression tests are in `tests/fixtures/codex-0.167.0`
and `tests/codex-native-v2.test.ts`. The native browser case in
`apps/web/e2e/subagent.spec.ts` streams normalized fixture events through the
normal WebSocket client and verifies live cards, reload, and reconnect.

### Reviewer and Council (deliberations)

`@reviewer` and `@council` in a message are parsed once by
`parseDirectives` and stored as `user.message.directives`. Everything after
that is the server's, bounded by code rather than left to a model
(`documentation/agent-coordination.md` has the syntax and limits).

- `peer-review.ts` (`PeerReviewer`) and `council.ts` (`CouncilRunner`) share
  `deliberations.ts`: the deps, the settings (`projects.deliberation`), the
  running-run registry for Stop, and `recoverDeliberations` on startup.
- Members are hidden, read-only child threads started with
  `SubagentRunner.startManaged`. It skips the tool-call claim that
  `ucch_agent` needs and places `agent.subagent_started { deliberationId }`
  on the triggering turn. The chat draws such children on the
  deliberation's card, not as subagent cards of their own.
- **The held turn.** A council's message claims the thread (`queued`) but
  `#deliberate` runs the council before `#turn` opens. The moderator's turn
  then carries `COUNCIL_MODERATOR_BRIEF` in its message, so the fixed prefix
  is never touched.
- Events: `agent.peer_review_{requested,started,completed,failed,ended}`,
  `agent.council_{started,position,dropped,concluded,failed}` and
  `agent.deliberation_cancelled`, projected into `agent_deliberations`
  (migration `0051`). Commands: `thread.peer_review` (Review again /
  Review with…), `thread.peer_review_fix`, `thread.deliberation_cancel`.
- **Not the code review.** `review.*`, the `reviews` table and
  `omp-review.ts` are OMP's branch review in the Git view. Deliberations
  review one answer in the chat, and nothing in them shares a name with it.

---

## 8. Deployment

### 8.1 The single container (production)

Built from the `Dockerfile` (stages `base → deps → web-build / server-build / headless-build → agent-base → toolchain → app`; the last stage, `app`, is the default, and `headless` is the server image of §8.4). s6-overlay supervises:

| Service          | Listens            | Notes                                                                                                                                                            |
| ---------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `init-secrets` |                    | creates any missing `secret_key`, `postgres_password`, `dev_db_password`, `default_user_password` in `/data/secrets`; an env var of the same name wins |
| `init-dirs`    |                    | creates `/data/*` and hands workspaces and creds to `node`                                                                                                   |
| `postgres`     | `127.0.0.1:5432` | PostgreSQL 16, tuned by `PG_*` vars, `pg_stat_statements` on; skipped when `DATABASE_URL` is set                                                           |
| `mysql`        | `127.0.0.1:3306` | MariaDB, only with `ENABLE_MYSQL=true`                                                                                                                         |
| `server`       | `0.0.0.0:3000`   | the API; reads secrets as root, then drops to `node`; heap `SERVER_HEAP_MB` (1536)                                                                           |
| `web`          | `127.0.0.1:3100` | Next.js standalone; heap `WEB_HEAP_MB` (1024)                                                                                                                  |
| `collab`       | `127.0.0.1:3002` | Hocuspocus; heap `COLLAB_HEAP_MB` (512), `COLLAB_MAX_DOCS` (200)                                                                                             |

- **Dokploy**: an Application built from the Dockerfile (or pulled from GHCR, which `.github/workflows/image.yml` pushes after `ci.yml` passes). Domain `ROOT_DOMAIN` → port 3000, a volume at `/data`, and update order **stop-first**. A start-first rollout would run two Postgres servers on one data directory.
- **Live previews** need a `*.<ROOT_DOMAIN>` DNS record and a wildcard certificate (Traefik DNS-01). See `README.md`.
- **Scaling** is vertical only: one container, one replica. Live terminals, the bus and the processes are in-memory state.
- **Backups**: `ucch-backup` runs `pg_dump` and copies `secret_key` to `/data/backups/<ts>/`, keeping `BACKUP_KEEP` (7). A backup is written under a hidden name and renamed once whole, so a failed run leaves none. `ucch-restore` restores one.
- **Security model**: everyone who can sign in gets a shell as the container's unprivileged `node` user, so they can read other users' workspaces and CLI logins. Only give accounts to trusted people. Keep `GITHUB_ALLOWED_USERS` / `GITHUB_ALLOWED_ORGS` tight. The Docker socket is not mounted.
- **Ending access**: `AuthService` announces every session that ends (signed out, password changed elsewhere, expired -- swept each minute). Its tickets stop working and its gateway, browser, collab and preview sockets close. When a person loses a project or workspace, their sockets, editors, preview grants and terminals there end too; a preview cookie is checked against the live session and membership (5 s cache).
- **Client addresses**: `TRUSTED_PROXIES` says whose `X-Forwarded-For` counts. Sign-in is limited per address (20/min) and per account (30 failures in 15 minutes from addresses that have never signed in to it).
- **Remote access (UCCH Connect)**: the server can run a Cloudflare Tunnel (`cloudflared`, installed in the image) to its own loopback port. Admins turn it on in Settings → Admin → Remote access. It comes with QR pairing and an optional new-device approval gate. Code lives in `apps/server/src/connect/`; see [connect.md](connect.md) and [plan 9](plan/plan9.md).

### 8.2 Development

`pnpm dev:up` (`scripts/dev.sh`) creates `.env` from `.env.development.example` with a fresh `SECRET_KEY`, installs dependencies, and starts PostgreSQL on `:55432` and MySQL on `:53306` (`docker-compose.dev.yml`). It then runs the server on `:3001`, the web app on `:3000` and collab, with hot reload. `pnpm dev:down` stops the databases. `docker compose up -d --build` runs the production image locally, and `scripts/smoke-container.sh` checks it end to end.

### 8.3 CI

`.github/workflows/ci.yml` runs on every push and PR: `pnpm install --frozen-lockfile`, `pnpm typecheck` (tsc-rs), `pnpm typecheck:tsc` (the backup checker), `pnpm lint` (Oxlint with `@cloudflare/oxlint-config`, see `oxlint.config.ts`), `pnpm test`, the web build, and `apps/web/scripts/bundle-budget.mjs --check`. `image.yml` builds the `app` target on `main`, pushes `ghcr.io/<owner>/ucch:<sha>` and `:main`, and calls `DOKPLOY_DEPLOY_WEBHOOK` when that secret is set.

---


### 8.4 Servers (headless nodes)

Workspaces can live on other machines (plan 10; operator guide in [nodes.md](nodes.md)). A **node** is `apps/headless`, run from the Dockerfile's `headless` target (agent CLIs, OMP, codebase-memory-mcp, git; no web, databases or document tools) or from `apps/headless/Dockerfile.node`, which `install.sh` builds from files main serves. Main itself is the node `local`.

- **Joining**: with a one-time token (`POST /api/nodes/join`), or without one through the desktop's sign-in flow asked for with `kind: "server"` (`/api/nodes/device/*`), which only a server admin who just confirmed their password can approve. The node writes `run/status.json`; `ucch-node` (`apps/server/src/nodes/node-command.ts`) reads it and runs `doctor` through the node's own build (`apps/headless/src/cli.ts`), as the desktop does.
- **Link**: the node dials `wss://<main>/api/nodes/ws` and proves its Ed25519 key against a fresh challenge. One multiplexed channel (`packages/node-link`) carries requests with streamed `in`/`out`/`err` and credit-based backpressure. Every method is in `NODE_METHODS` (`packages/protocol/src/node.ts`), schema-checked both ways; writes carry the workspace's generation as a fence. Optional parts go by name (`NODE_FEATURES`, in `hello.capabilities` and `ready.features`), so the protocol number stays 1. Both ends watch the link: the node probes every 10 s and gives it up after 25 s without an answer.
- **A lost link** (`remote-runs.ts` on main; `services/proc.ts`, `run-spool.ts`, `run-tree.ts` on the node): a run spawned with `detachMs` goes on, its output kept in a byte-addressed spool (2 MiB in memory, 64 MiB on disk, then the process is held back). On reconnect, before the node counts as online, `RemoteRuns.reconcile` ends what this main does not know; then each run attaches from the byte it has, and input is sent on from the byte the node has. Tool calls resume the same way (`bridge.ts`, `bridge-relay.ts`). `proc.fence` names the placements that fail over: theirs are killed 25 s after the last proof of the link, by an environment mark that finds background commands too.
- **Main side** (`apps/server/src/nodes/`): `NodeRegistry` (live channels, heartbeats, metrics history), `routes.ts` (join tokens, admin API, installer scripts), `console.ts` (the admin's shell on a node), `remote-process-host.ts` / `remote-executor.ts` / `remote-terminal.ts` (agent CLIs, the native loop and terminals on the node), `bridge.ts` (OMP's scheduler socket relayed to main's `BridgeLeases`), `credential-vault.ts` (login folders sealed to the node, refresh lease), `placement.ts` (the ranking behind the server picker).
- **Files**: every path under `WORKSPACE_ROOT` goes through `@ucch/workspace-fs/fs`, which asks `StorageResolver` which workspace owns the path (project, `.resources/<ws>`, `.knowledge/<base>`) and sends it to that workspace's node, or to the local disk for `local`. Callers do not know where files are; a lint test keeps direct `fs` imports out.
- **Projects and sessions** (`storage.ts`, `project-move.ts`, `repo-transfer.ts`): `projects.node_id` and `threads.node_id`, null meaning "where the workspace / project is". `StorageResolver` routes a path by session, then project, then workspace; the wire's `workspaceId` is that placement's key (thread, project or workspace id), each with its own generation. A session elsewhere is a clone, not a worktree, made and brought back with git bundles. `FleetScheduler` keeps one `TurnScheduler` per server. `placement_cleanups` lists files left on a server until they can be deleted.
- **Moving a session** (`session-move.ts`, `session-transfer.ts`, `transcripts.ts`): commits and a snapshot go by git bundle, then the folder is compared, and the event `thread.moved` is the switch: it sets `threads.node_id` and raises `placement_generation`, so the old server refuses late calls.
- **Between two UCCHs** (`apps/server/src/delegation/`, table `delegations`): work sent from a desktop to main or back, and sessions that move between them. One row per side, `origin` and `host`, with the same id and one loop on the origin that repeats idempotent `delegate.*` calls until the host has answered. `client.ts` asks, `host.ts` runs, `mirror.ts` copies events through an allow-list, `git.ts` moves bundles, `grants.ts` holds what a computer's owner allowed. On a desktop the calls go through the shell to the headless link (`delegate-relay.ts` on both sides). A moved session (`leave.ts`, `move.ts`, `arrive.ts`) gets a new id and hash there. `threads.sealed_by` closes the copy that may not run: the origin sets it before it sends `delegate.commit`, the host clears its own when it takes over, and `decide.ts` refuses commands while it is set.
- **Tunnels**: `tcp.connect` (main → node, `preview-tunnel.ts`) for previews, `devdb.connect` (node → main, `dev-db.ts`) for the development databases.
- **Placement** (`replication.ts`, `placement-control.ts`, `run-gate.ts`): each copy of a workspace keeps a change journal (`@ucch/workspace-fs` `Journal`: scan, `since`, content-checked `apply`); `ReplicationRelay` pipes changes from the primary into the secondary every 15 s, through main. `PlacementControl` moves a workspace (backup, copy, hold runs, final copy, bump `generation`, swap), fails it over when its server is gone for 30 s, demotes the old primary on return (its unreplicated files to `.ucch-conflicts/`), and switches over when the primary stays full. The generation fence on every node write keeps an old primary from writing.
- **Backups** (`apps/server/src/backup/`): the `.ucchws` format (`ucchws.ts`), exporter and importer, `BackupService` (schedules, targets, retention; `workspace_backups`), and the `/api/cli` endpoint behind `ucch-workspace-export|import`.
- **Tests**: `tests/nodes/harness.ts` runs main's registry and real `HeadlessNode`s in one process over memory transports.

### 8.5 Docker gateway (containers for agents and terminals)

Agents and terminals can run `docker` and `docker compose` against the host's daemon, but never through a socket of their own. Every agent has a shell in the `ucch` container, so the daemon (root on the host) sits behind two more containers (`docker-compose.yml`):

- **`docker-proxy`** (`tecnativa/docker-socket-proxy`) holds `/var/run/docker.sock` and allows only the container, image, network, volume, build and exec endpoints. It is on the `docker-internal` network (`internal: true`), which only the gateway joins.
- **`docker-gateway`** is the same image started as `apps/server/src/docker-gateway-main.ts`. Every request needs an `X-UCCH-Token` signed with `DOCKER_GATEWAY_SECRET` (`docker/token.ts`). The server mints one per agent turn (project + session) and per terminal (project), and writes it as `HttpHeaders` into a `DOCKER_CONFIG` folder under `CREDS_ROOT/docker/` (`docker/env.ts`). `projectEnv` sets `DOCKER_HOST` and `DOCKER_CONFIG`, and `terminalEnv` drops any `DOCKER_*` the server itself inherited.
- **Policy** (`docker/policy.ts`) for an agent token:
  - **Refused:** privileged containers; host or `container:` pid/net/ipc/uts/userns/cgroupns modes; devices and GPUs; `volumes_from`; capabilities beyond Docker's defaults; `unconfined` and `label=disable`; volume driver `device`/`o=bind`; host-network builds; prunes.
  - **Bind mounts:** allowed only inside the caller's project (`WORKSPACE_ROOT/<id>` and `.worktrees/<id>`), with symlinks resolved, and rewritten from `/data/...` to the data volume's path on the host.
  - **Labels:** created containers, networks and volumes get `ucch.managed`, `ucch.project`, `ucch.thread` and `ucch.user`, replacing any `ucch.*` the caller set.
  - **Default caps:** a container that sets no limit gets `dockerMemoryMb`/`dockerCpus` (server resource settings, default 2 GB / 2 CPUs). They travel in the token, so a change applies from the next turn or terminal.
  - **Scope:** an agent sees and acts only on its own project's containers. Others' are 404.
- **UCCH's own containers are locked.** Any container that mounts UCCH's data volume at `/data` (the app, the gateway), plus every container in the gateway's compose project, is refused any change, even with the admin token.
- **The server's view** (`docker/monitor.ts`, admin token):
  - **Reads:** lists every container with one-shot `stats`, cached 10 s, and attributes each one from its labels, or from a compose `working_dir` under a project. Each container is shown as `session`, `project`, `ucch` or `host`.
  - **Routes** (`docker-routes.ts`): Admin → Usage → Docker containers (all; start, stop, restart, remove, logs), and the session sidebar under the harness limit (the project's own, read-only unless admin).
  - **Session cleanup:** archiving or deleting a session stops what it started.
- **Highlighting** (`dockerHotReason` in `packages/protocol/src/docker.ts`): over 1.5 GB, over 80 % of the container's limit, over 50 % CPU, or up longer than 12 h. Nothing is stopped automatically.

With `DOCKER_GATEWAY_URL` or the secret unset, Docker is off: the panels say "not connected" and processes get no `DOCKER_HOST`.

## 9. External integrations

| System                                               | Purpose                                                                                                                                                        | Auth / config                                                                                                                                                            | When it's missing or failing                                                                  |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| **OpenRouter**                                 | the native loop, OMP turns, the model catalogue (`/api/models`), web search, compaction, handoff briefs, research search (Perplexity Sonar), document vision | the account's (or workspace's) key, encrypted in Postgres; `OPENROUTER_BASE_URL`, `DEFAULT_MODEL`, `SEARCH_MODEL`, `RESEARCH_SEARCH_MODEL`, `DOC_VISION_MODEL` | the turn fails with "add an OpenRouter key"; the quota rail shows no bar                      |
| **Claude Code CLI** (Anthropic)                | Claude Code turns, subscription billed                                                                                                                         | per-subject `CLAUDE_CONFIG_DIR` from a login in a terminal dialog, or a pasted `CLAUDE_CODE_OAUTH_TOKEN`; `CLAUDE_BIN`                                             | probe reports not installed or not signed in; usage-limit failures can hand off automatically |
| **Codex CLI** (OpenAI)                         | Codex turns, ChatGPT subscription billed                                                                                                                       | per-subject `CODEX_HOME` from a device login; `CODEX_BIN`                                                                                                            | same as Claude; the UI shows a terms warning that must be acknowledged                        |
| **OMP (oh-my-pi)**                             | the "Custom" provider, handoff briefs, code review, memory (mnemopi), bridge tools                                                                             | OpenRouter key; `OMP_BIN`, `OMP_ENABLED`, `OMP_BRIDGE_BIN`, `OMP_TURN_TOTAL`, `OMP_WORKERS_PER_TURN`                                                           | off by default; native loop serves "Custom"                                                   |
| **AnonRouter** | Custom turns on a named AnonRouter model key; credits left on the session card | the key in `model_keys`; an optional `arm_` management key for the balance | the key's models aren't listed |
| **Vendor quota endpoints**                     | the sidebar's usage meters for Claude, Codex and OpenRouter                                                                                                    | the subject's stored credentials                                                                                                                                         | the meter is hidden or says why                                                               |
| **GitHub**                                     | OAuth sign-in, repository and branch listing, clone/pull/push credentials                                                                                      | `GITHUB_CLIENT_ID` / `SECRET`, `GITHUB_ALLOWED_USERS` / `ORGS`; a personal token in Settings or the OAuth token                                                  | sign-in button hidden; public repositories still clone                                        |
| **GitLab / Gitea** | repository listing and creation, clone/pull/push credentials | named accounts in `git_accounts` (self-hosted base URL, token) | not offered in the new project dialog |
| **SSH hosts** | the Terminal section's shells, SFTP files and terminal agent | saved per workspace in `ssh_hosts` (password or key, host key pinned on first use) | the host shows its connection error; a changed host key is refused |
| **S3-compatible storage** | Resources stores beside the built-in disk store | `resource_stores` (endpoint, region, bucket, encrypted secret) | the store reports its error; disk storage still works |
| **codebase-memory-mcp** (local) | the code index behind the `code_*` tools | `CODE_INDEX_BIN`, `CODE_INDEX_ROOT`; no network | the tools aren't offered; the index shows `error` |
| **Crawl4AI**                                   | research mode's "read" step (pages as Markdown)                                                                                                                | `CRAWL4AI_URL`, `CRAWL4AI_API_TOKEN`                                                                                                                                 | the tool tells the model it isn't configured                                                  |
| **YouTube, TikTok, Instagram, Facebook** (via yt-dlp) | `video_read` and pasted video links | `VIDEO_YTDLP`, `VIDEO_COOKIES_FILE` | the tool says why the video could not be read; its transcript or preview stills are kept when only the picture is refused |
| **Browser Use**                                | research mode's "browse" escalation for gated pages                                                                                                            | `BROWSER_USE_API_KEY`, `BROWSER_USE_API_URL`                                                                                                                         | gated pages are reported instead of browsed                                                   |
| **Resend**                                     | stored per account (`PUT /api/settings/resend`) for outgoing email                                                                                           | the account's key                                                                                                                                                        | not used by any feature yet                                                                   |
| **User databases** (MySQL/MariaDB, PostgreSQL) | the database manager, and dev databases for projects                                                                                                           | saved connections (encrypted password); `DEV_POSTGRES_URL`, `DEV_MYSQL_URL`, `ENABLE_MYSQL`                                                                        | the connection test fails at save time                                                        |
| **Alert webhook** (ntfy / Slack-compatible)    | watchdog alerts                                                                                                                                                | `ALERT_WEBHOOK_URL`                                                                                                                                                    | alerts are only logged                                                                        |
| **Prometheus** (optional)                      | scraping `/metrics`                                                                                                                                          | `METRICS_TOKEN` (otherwise loopback only)                                                                                                                              |                                                                                               |
| **tldraw**                                     | whiteboard blocks                                                                                                                                              | build arg `NEXT_PUBLIC_TLDRAW_LICENSE_KEY`                                                                                                                             | tldraw's own unlicensed behaviour                                                             |
| **Cloudflare / Traefik**                       | DNS and wildcard TLS for previews                                                                                                                              | Dokploy's Traefik with a DNS-01 resolver                                                                                                                                 | previews unreachable; the rest works                                                          |

---

## 10. Configuration

Configuration is validated once at boot by zod (`apps/server/src/config.ts`). A bad value stops the process instead of failing later at request time. The server refuses to start without a way to sign in (a default user, GitHub OAuth or `DEV_AUTH_BYPASS`), and refuses `DEV_AUTH_BYPASS` in production.

| Variable                                                                 | Default                                                                            | Meaning                                                                                                                             |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                                                             | `development`                                                                    | `development` / `production` / `test`                                                                                         |
| `PORT`, `HOST`                                                       | `3001`, `0.0.0.0`                                                              | the server's listen address (the image uses 3000)                                                                                   |
| `DATABASE_URL`                                                         | required                                                                           | the harness's own Postgres                                                                                                          |
| `DEV_POSTGRES_URL`, `DEV_MYSQL_URL`                                  | unset                                                                              | external servers for projects' dev databases                                                                                        |
| `ROOT_DOMAIN`                                                          | `ucch.localhost`                                                                 | the public domain; previews are `p{port}-{hash}.ROOT_DOMAIN`. Blank: the address saved at first setup (`server_settings.address`, `server-address.ts`)                                                                      |
| `PUBLIC_SCHEME`                                                        | `http`                                                                           | `https` in production                                                                                                             |
| `PUBLIC_PREVIEW_PORT`                                                  | unset                                                                              | port to put in preview URLs when nothing sits in front (local)                                                                      |
| `PUBLIC_WEB_ORIGIN`                                                    | derived                                                                            | the origin the browser reaches the web app on                                                                                       |
| `WEB_UPSTREAM`, `WEB_STATIC_DIR`                                     | unset                                                                              | Next.js upstream and static dir for the single-port proxy                                                                           |
| `COLLAB_UPSTREAM`                                                      | `http://127.0.0.1:3002`                                                          | where `/collab` goes                                                                                                              |
| `WORKSPACE_ROOT`                                                       | `/srv/ucch/workspaces`                                                           | project files                                                                                                                       |
| `CREDS_ROOT`                                                           | `/srv/ucch/creds`                                                                | CLI logins per subject                                                                                                              |
| `SECRET_KEY`                                                           | generated in the image                                                             | 64 hex chars; AES-256-GCM for stored secrets; collab secret derived from it                                                         |
| `DEFAULT_USER_EMAIL`, `DEFAULT_USER_PASSWORD`                        | unset                                                                              | seeded once when the email is unused                                                                                                |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`                           | unset                                                                              | GitHub OAuth                                                                                                                        |
| `TRUSTED_PROXIES` | `loopback, linklocal, uniquelocal` | whose `X-Forwarded-*` headers are believed; `none` for nobody |
| `AUDIT_RETENTION_DAYS` | `0` | days activity-log rows are kept; 0 keeps them all |
| `GITHUB_ALLOWED_USERS`, `GITHUB_ALLOWED_ORGS`                        | unset                                                                              | who GitHub sign-in admits; both empty = existing accounts only                                                                      |
| `DEV_AUTH_BYPASS`                                                      | `false`                                                                          | every request is a fixed local user; refused in production                                                                          |
| `ANTHROPIC_API_KEY`                                                    | unset                                                                              | never passed to CLIs                                                                                                                |
| `OPENROUTER_BASE_URL`                                                  | OpenRouter's API                                                                   |                                                                                                                                     |
| `DEFAULT_MODEL`                                                        | `anthropic/claude-sonnet-4.5`                                                    | when neither the thread nor the account names one                                                                                   |
| `SEARCH_MODEL`                                                         | `google/gemini-3.8-flash`                                                        | web search reading and compaction                                                                                                   |
| `RESEARCH_SEARCH_MODEL`                                                | `perplexity/sonar`                                                               | research mode's search step                                                                                                         |
| `CRAWL4AI_URL`, `CRAWL4AI_API_TOKEN`                                 | unset                                                                              | research reader                                                                                                                     |
| `BROWSER_USE_API_KEY`, `BROWSER_USE_API_URL`                         | unset                                                                              | research browser agent                                                                                                              |
| `DOC_KIT_DIR`, `DOC_PYTHON`, `DOC_VISION_MODEL`, `DOC_JOBS_MAX`  | kit in `packages/agent/doc-kit`, `python3`, `google/gemini-3.8-flash`, `1` | Documentation mode                                                                                                                  |
| `AGENT_MAX_ITERATIONS`                                                 | `25`                                                                             | native loop hard stop (`stopReason: max_iterations`)                                                                              |
| `AGENT_ALLOW_HOST_SHELL`                                               | off in production                                                                  | enables `bash` and the CLI providers in production                                                                                |
| `AGENT_MAX_CONCURRENT_PER_USER` / `_TOTAL`                           | `2` / `5`                                                                      | CLI turn caps                                                                                                                       |
| `AGENT_MAX_NATIVE_TOTAL`                                               | `32`                                                                             | native turns and diagram jobs                                                                                                       |
| `AGENT_MEMORY_BUDGET_MB` | unset | opt-in shared memory budget for agent turns; set, it turns on memory admission |
| `AGENT_CLI_MEMORY_MB`, `AGENT_OMP_MEMORY_MB`, `AGENT_NATIVE_MEMORY_MB` | `512`, `512`, `128` | the estimate each kind of turn is admitted with |
| `AGENT_MEMORY_PAUSE_PERCENT`, `AGENT_MEMORY_RESUME_PERCENT` | unset (resume 5 points below pause) | system memory at which new starts wait, and resume |
| `AGENT_MEMORY_STALE_MS` | `60000` | a memory sample older than this holds new starts back |
| `AGENT_MAX_WAITING`, `AGENT_WAIT_TIMEOUT_MS` | unset (`256`, 5 min with memory admission) | queued turns allowed, and how long one may wait |
| `PEER_REVIEW_MAX_COST_USD`, `COUNCIL_MAX_COST_USD` | `2`, `5` | the most one `@reviewer` review or `@council` may spend |
| `IDLE_COMPACT_LEAD_MS` | 2 min | how long before an idle Claude Code session's prompt cache runs out its compaction starts |
| `SERVER_ADMIN_EMAILS` | unset | who may change server-wide resource limits; unset, any workspace owner or admin |
| `BROWSER_ENABLED`, `BROWSER_EXECUTABLE` | on, the image's `chromium` | the shared browser and its binary |
| `BROWSER_MAX_CONTEXTS`, `BROWSER_MAX_TABS_PER_AGENT`, `BROWSER_IDLE_MS` | `4`, `20`, 3 min | browser sessions open at once, tabs per agent, idle sessions saved and closed |
| `BROWSER_ALLOW_PRIVATE` | `false` | allow private addresses beyond loopback (the dev servers) |
| `TRANSCRIBE_MODEL` | `google/gemini-3.8-flash` | the audio-capable model voice input, and the speech of videos without captions, goes to |
| `VIDEO_YTDLP`, `VIDEO_COOKIES_FILE` | the image's `yt-dlp`, unset | the reader behind `video_read`; a cookies file for videos shown only when logged in (every user's agents read as that account) |
| `IMAGE_MODEL` | `google/gemini-2.5-flash-image` | the image-output model behind `image_generate` (native, OMP, Claude Code); `none` turns it off |
| `RUNTIMES_ROOT`, `RUNTIMES_AUTO_INSTALL` | `runtimes` beside `CREDS_ROOT`, on | toolchain installs; off, only an explicit install downloads |
| `FRAMEWORK_SCAFFOLD` | on | run framework starters (needs registry access) |
| `CLAUDE_BIN`, `CODEX_BIN`, `OMP_BIN`                               | `claude`, `codex`, `omp`                                                     | CLI paths                                                                                                                           |
| `CODEX_SANDBOX`                                                        | `auto` (image: `danger-full-access`)                                           | Codex's `--sandbox`; `auto` uses workspace-write where its bubblewrap sandbox starts, full access where it cannot (a container) |
| `CODEX_TRANSPORT` | `app-server` | How chat turns reach Codex: `app-server` streams the reply and per-call token counts live, except where an execpolicy `.rules` file applies (then `exec`); `exec` always uses `codex exec --json` |
| `OMP_ENABLED`                                                          | `false`                                                                          | new Custom threads run on OMP                                                                                                       |
| `TOOL_OUTPUT_CAPTURE` | `true` | tool output over 8 KB is stored in `tool_outputs` and the model sees head, tail and a handle for `output_search` / `output_read`; `false` cuts it as before |
| `AGENT_WARM_START` | `true` | starts Claude Code while a message to it is typed (see "Agents started while you type") |
| `AGENT_WARM_MAX` | `3` | how many may wait for a message at once on this server |
| `AGENT_WARM_IDLE_MS` | `300000` | how long one waits after the last keystroke |
| `EFFORT_BY_INTENT` | `false` | lowers the effort of plan, research and one-line-edit turns nobody picked an effort for |
| `NATIVE_LOOP_FALLBACK`                                                 | `true`                                                                           | native threads keep running natively                                                                                                |
| `OMP_BRIDGE_BIN`                                                       | `/opt/ucch/omp-bridge.mjs`                                                       | the bridge bundle                                                                                                                   |
| `CODE_INDEX_BIN`, `CODE_INDEX_ROOT`, `CODE_INDEX_MAX_WORKERS` | `codebase-memory-mcp` (image: `/opt/cbm/bin/…`), `/srv/ucch/code-index` (image: `/data/code-index`), CBM's choice | the code index binary, its private root, CBM's index workers (plan7) |
| `OMP_TURN_TOTAL`, `OMP_WORKERS_PER_TURN`, `OMP_BRIDGE_MAX_SECONDS` | `6`, `4`, `300`                                                              | OMP caps                                                                                                                            |
| `UPLOAD_MAX_BYTES`, `UPLOAD_TTL_HOURS`                               | unlimited (0), `24`                                                              | attachments                                                                                                                         |
| `METRICS_TOKEN`                                                        | unset                                                                              | bearer token for `/metrics`; unset = loopback only                                                                                |
| `ALERT_WEBHOOK_URL`                                                    | unset                                                                              | watchdog POST target                                                                                                                |
| `LOG_RESOURCE_SAMPLES`                                                 | `false`                                                                          | log every 15 s resource sample                                                                                                      |
| `DB_POOL_MAX`                                                          | `20`                                                                             | server pool size                                                                                                                    |
| `ENGINE_MAX_PARALLEL`                                                  | `8`                                                                              | engine lanes; must be ≤ `DB_POOL_MAX − 4`                                                                                       |
| `CHILD_OOM_ADJ`, `CHILD_NICE`                                        | `800`, `10`                                                                    | children's OOM score and nice (terminals ≤ 500 / 5)                                                                                |
| `LOG_LEVEL`, `LOG_SLOW_MS`                                           | `info`/`debug`, `1000`                                                       | logging                                                                                                                             |
| `STREAM_FLUSH_MS`                                                      | `40`                                                                             | delta coalescing window                                                                                                             |
| `HISTORY_CACHE_EVENTS`                                                 | `20000`                                                                          | thread events kept in memory for context                                                                                            |
| `HISTORY_CACHE_MB` | `128` | the same cache bounded by approximate size |
| `TERMINAL_MAX_PER_PROJECT` / `_PER_USER` / `_TOTAL`                | `10` / `5` / `40`                                                            | terminal caps                                                                                                                       |
| `TERMINAL_IDLE_MINUTES`                                                | `15`                                                                             | idle terminals close                                                                                                                |

Image and runtime variables read outside `config.ts`: `SERVER_HEAP_MB`, `WEB_HEAP_MB`, `COLLAB_HEAP_MB`, `COLLAB_MAX_DOCS`, `COLLAB_PORT`, `COLLAB_SECRET`, `ENABLE_MYSQL`, `BACKUP_KEEP`, the `PG_*` tuning set, `PG_LOG_MIN_DURATION_MS`. Build arguments: `BUILD_ID`, `NEXT_PUBLIC_PWA`, `NEXT_PUBLIC_TLDRAW_LICENSE_KEY`, `NEXT_PUBLIC_VITALS_SAMPLE_RATE`, `OMP_VERSION`, `OMP_SHA256`, `CBM_VERSION`, `CBM_SHA256`, `CLAUDE_CODE_VERSION`, `CODEX_VERSION`. The bridge reads the `UCCH_*` variables listed in `README.md`.

---

## 11. Decisions on record

- **No rewrite in Rust (2026-10-24).** The lag and memory on the 4 vCPU / 8 GB target came from how the system was put together, not from Node.js: pre-rendering 115 pages per sign-in, a global command queue, one WebSocket frame per token, uncapped 372 MB CLI processes, and no limits on children. Of seven causes, only the API process's single thread was about the language. A rewrite (~33k lines, 4–8 months) would have saved about 0.2–0.5 GB. The architectural fixes were made instead ([`solutions.md` §1](./solutions.md#1-performance-on-a-4-vcpu--8-gb-box)). The re-measurement on 2026-10-27 met almost every target, so no Rust component is planned.
- **Containers per project are not built.** The original plan put each project in its own container behind a gateway. What exists is the single container, with processes on the host as the unprivileged `node` user. The `Executor` and `ProcessHost` interfaces are where a Docker implementation would go. See [`spec.md` Open work](./spec.md#open-work).
