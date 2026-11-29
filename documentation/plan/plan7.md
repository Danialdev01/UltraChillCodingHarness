# Plan 7: Code index for every harness, built on codebase-memory-mcp

## Context

**What the user asked.** Every project gets a code index that cuts the tokens agents spend finding code and makes them more accurate at it.
- In a project-kind workspace, the index also links the workspace's projects to each other. Example: an API server and a mobile app. The agent can then follow a mobile call to its API handler without confusing the two codebases.
- It must work with **every harness in UCCH**: `native`, `claude`, `codex` and `omp` (`ProviderId`, `packages/protocol/src/events.ts:539`).

**Why codebase-memory-mcp** (CBM, https://github.com/DeusData/codebase-memory-mcp, MIT). It was chosen over Gortex and the others in `documentation/code-index-comparison.md`:
- **Packaging:** one static C binary with no runtime, and the image ships the static Linux release.
- **Indexing:** tree-sitter across 66+ languages, with type-aware resolution for about a dozen.
- **Storage and search:** SQLite with FTS5, plus local vectors.
- **Speed:** queries take under 10 ms. Django indexes in about 6 s.
- **Cross-repo links:** cross-repo edges for HTTP, gRPC, GraphQL, tRPC, async and channels (`CROSS_HTTP_CALLS`, …).
- **Evidence:** a paper (arXiv 2603.27277) and about 49k stars.
- **The paper's own result:** about 10× fewer tokens and 2.1× fewer tool calls, but answer quality fell from 0.92 to 0.83 against plain exploration. **So the index is added beside grep and Read, never in place of them.** §8 measures whether it pays off.

### CBM facts this design depends on (README, CONFIGURATION.md, SECURITY.md, read 2026-11-29)
- **Run modes:**
  - The stdio MCP server is `codebase-memory-mcp`.
  - The CLI is `codebase-memory-mcp cli <tool> --format json`. Arguments go on stdin.
  - Both attach to **one coordination daemon per OS account**, which owns the watchers and the index workers.
  - All CBM processes under one account must share one binary build and one canonical cache root.
- **Config** lives in `${CBM_CACHE_DIR}/_config.db`. It is set with `codebase-memory-mcp config set <key> <value>`:
  - `auto_index` (default false) and `auto_watch` (default true).
  - `ignore_worktrees`, `watcher_enabled` and `watch_non_git`.
  - Index limits: `index_max_files`, `index_max_source_mb`, `index_max_rss_mb` and `index_max_duration_seconds`.
  - `install_hooks` and `ui_enabled`.
- **Environment:** `CBM_CACHE_DIR`, `CBM_RUNTIME_DIR` (where the daemon rendezvous lives), `CBM_ALLOWED_ROOT` (confines `index_repository`), `CBM_WORKERS`, `CBM_MEM_BUDGET_MB` and `CBM_LOG_LEVEL`.
- **Tools** (17): `index_repository`, `list_projects`, `delete_project`, `index_status`, `check_index_coverage`, `search_graph`, `trace_path`, `detect_changes`, `query_graph`, `get_graph_schema`, `compare_graphs`, `get_code_snippet`, `get_file_outline`, `get_architecture`, `search_code`, `manage_adr`, `ingest_traces`.
  - `index_repository` takes `repo_path`, `name`, `mode` (`full|moderate|fast|cross-repo-intelligence`), `target_projects`, `async` and `persistence`.
  - Other tools select a project with a free `project` argument.
- **Worktrees:** a linked git worktree is a separate index. Indexing one explicitly needs `index_worktree=true`.
- **Repo writes:** none by default. Only `persistence:true` writes `.codebase-memory/`, and UCCH never sets it.
- **Network:** no telemetry. SECURITY.md does say that each MCP `initialize` makes one update check to `api.github.com`. §1 handles this.
- **Hooks:** `codebase-memory-mcp install` writes hooks, skills and MCP config into the agent CLIs. **UCCH never runs `install`.**

### The design in one paragraph
- **The server owns CBM.** The UCCH server is the *only* CBM client: one long-lived MCP client session, plus one daemon, under the server's account, with a private cache and runtime directory.
- **Agents never talk to CBM directly.** Every harness gets the same small set of **UCCH `code_*` tools**, answered by a server-side `CodeIndexService`. Each harness reaches them the way it already reaches the workspace knowledge tools:
  - `native`: through a registry tool;
  - `claude` and `codex`: through the OMP bridge;
  - `omp`: through host tools.
- **The server enforces isolation.** It maps a session to the CBM projects of *its own workspace only*. It fills in the `project` argument itself, and filters every path and edge in the answers.
- **This solves CBM's one-daemon-per-account limit:**
  - No agent can name another workspace's project.
  - No CBM tool takes an arbitrary path from an agent.
  - No MCP config, hooks or binary changes per harness are needed.

### What exists in UCCH today, to reuse
- **Knowledge tools, the template for everything here:**
  - Native tools: `packages/agent/src/tools/knowledge.ts`. Each one is a `defineTool` whose `run` is `ctx.knowledge!(name, args, ctx)`. It is registered in `packages/agent/src/registry.ts:81`, with a `RegistryOptions.knowledge` gate at around `:219` and `:284`, and the preset cache key at `:163`.
  - Bridge copies: `packages/omp-bridge/src/tools/knowledge.ts`. Each calls `callCollaboration(ctx.config, name, args)` over `UCCH_SCHEDULER_SOCK` with the per-turn token. They are enabled by `UCCH_BRIDGE_KNOWLEDGE=1` (`omp-bridge/src/config.ts:132`, `server.ts:37`). Their size is capped by `tools-budget.json`.
  - Server dispatch: `AgentTurns.collaboration()` (`apps/server/src/agent.ts:814`) routes `KNOWLEDGE_TOOL_NAMES` to `options.knowledgeTools.call(threadId, name, args)`. `#knowledge` (`agent.ts:827`) binds the native callback.
  - Turn decision: `agent.ts:3642-3700` computes `knowledgeTools` (kept from `stored.tools.knowledge` on a resumed session) and passes it to `#openBridge`, the build and `planSessionPrefix`. It also drives OMP's `hostToolSchemas` (`agent.ts:3722`).
  - `bridgeServer()` (`apps/server/src/omp-bridge-config.ts:61`) maps those offers to `UCCH_BRIDGE_*` env.
  - Claude's pre-approved read tools are `OMP_BRIDGE_READ_TOOLS` (`packages/providers/src/claude.ts:96`).
  - Server implementation: `apps/server/src/agent-knowledge.ts` (`AgentKnowledgeDeps`, checks with `workspaceAllows`).
- **Data and paths:**
  - `workspaces.agentSettings`, read with `readAgentSettings` (`packages/protocol/src/agent-settings.ts:38,119`, beside the `ompBridge` toggle).
  - The `server_settings` row (Plan 6).
  - `projects`, where one project is one repo.
  - Checkouts live at `WORKSPACE_ROOT/{projectId}` and worktrees at `WORKSPACE_ROOT/.worktrees/{projectId}/{hash}` (`apps/server/src/trees.ts`, `treeFor`, `projectIdOfPath`).
- **Patterns:**
  - `DrainableWorker` (`apps/server/src/worker.ts`).
  - Lazy launch and idle close: `packages/browser/src/manager.ts`.
  - Niceness: `child-priority.ts`.
  - Resource groups: `resource-consumers.ts:27` and `resource-governor.ts`.
  - Pinned binaries with checksums: the `OMP_VERSION` / `OMP_SHA256` pattern (`Dockerfile:193-202`).
  - Prompt rules: `packages/protocol/src/harness-instructions.ts`, with the budget `apps/server/src/agent-context-budget.json` and its snapshot.
  - Usage: `turns.usage` and `usage-report.ts`.

## 1. Packaging and process
- **Dockerfile.** Add `ARG CBM_VERSION` and `ARG CBM_SHA256`.
  - Download `codebase-memory-mcp-linux-amd64-portable` (the static build) from GitHub releases.
  - Check it with `sha256sum -c`. Optionally also run `cosign verify-blob` in CI.
  - Install it to `/opt/cbm/bin/codebase-memory-mcp`.
  - Never use `install.sh` or `codebase-memory-mcp install`.
  - Set env `CODE_INDEX_BIN`. Dev machines can point it at a local binary.
- **Config** (`apps/server/src/config.ts`):
  - `CODE_INDEX_BIN`.
  - `CODE_INDEX_ROOT`, default `/srv/ucch/code-index`. It holds `cache/` (`CBM_CACHE_DIR`) and `run/` (`CBM_RUNTIME_DIR`), both mode 0700 and owned by the server user.
  - `CODE_INDEX_MAX_WORKERS`.
- **Environment for CBM processes:** CBM always runs with an explicit env, never the server's own:
  - `CBM_CACHE_DIR`, `CBM_RUNTIME_DIR` and `CBM_ALLOWED_ROOT=WORKSPACE_ROOT`;
  - `CBM_WORKERS`, `CBM_MEM_BUDGET_MB` and `CBM_LOG_LEVEL=warn`;
  - `HOME=CODE_INDEX_ROOT`, so no `~/.claude*` is ever touched;
  - no credentials.
- **Boot config:** `CodeIndexService.ensureConfig()` runs `config set` once per boot:
  - `auto_index false` and `ignore_worktrees true`;
  - `install_hooks false` and `ui_enabled false`;
  - `watch_non_git false` and `watcher_enabled true`;
  - the `index_max_*` limits from §2.
- **Probe:** `probeCodeIndex()` runs `codebase-memory-mcp --version`. If the binary is missing or the probe fails, the feature reports "unavailable" and nothing else changes.
- **Network:** the update check on `initialize` is spiked in todo 1.
  - If a supported switch exists, use it.
  - Otherwise run CBM in a network-less namespace (`unshare -n`, when the container allows it).
  - Otherwise accept and document one HTTPS GET per client start. The server starts one client, so this is rare.
- **The client** (new `apps/server/src/code-index/cbm-client.ts`):
  - One `@modelcontextprotocol/sdk` `Client` over `StdioClientTransport` to `codebase-memory-mcp`, started lazily on first use. The SDK is already a dependency of `omp-bridge`; add it to `apps/server`.
  - Each call has a timeout and an `AbortSignal`.
  - After a crash it restarts with exponential backoff (1 s → 60 s), and in-flight calls are rejected with a retryable error.
  - It runs under `child-priority.ts` niceness. `dispose()` runs at server shutdown, beside `agentTurns.killAll()` in `apps/server/src/index.ts`.
  - The daemon is started by this session and stopped after it. Index jobs use `index_repository` with `async:true` and poll `index_status`. A long index never holds a tool call open.

## 2. Settings
- **Server (admin):** in `packages/protocol/src/server-settings.ts`, beside `resources`:
  ```ts
  codeIndex: {
    enabled: boolean,               // default true when the binary probes OK
    maxRssMb: int 256..65536,       // -> index_max_rss_mb, default 2048
    maxFiles: int,                  // -> index_max_files, default 200000
    maxDurationSec: int,            // -> index_max_duration_seconds, default 1800
    concurrency: int 1..4,          // index jobs at once, default 1
    mode: "full"|"moderate"|"fast", // default "full"
  }
  ```
  It is stored in a new `server_settings.code_index` jsonb column, and served through `ServerSettingsStore` (`apps/server/src/server-settings-routes.ts:17`, `onChange` re-runs config) with `isServerAdmin`.
  It is edited on Settings → Admin → Usage & resources (`apps/web/src/components/usage/usage-server-cards.tsx`), under a new "Code index" card that also shows disk use and job state. Saving it re-runs `ensureConfig()`.
- **Workspace:** in `packages/protocol/src/agent-settings.ts`, `codeIndex: { enabled: boolean (default true), linkProjects: boolean (default true) }`.
  - `linkProjects` only matters for `kind: project` workspaces with two or more projects.
  - The UI is a new `CodeIndexSection` in `apps/web/src/components/workspace-harness-settings.tsx`, modelled on `OmpBridgeSection` (`:480`). It saves through `setAgentSettings` → `PATCH /api/workspaces/:id/settings` (needs `credentials.manage`). It sits beside the OMP bridge toggle, with a short explainer and the per-project status list (§7).
- **Effective rule:** a turn has code tools when the server setting is enabled, the binary is OK, the workspace setting is enabled, the session is not sealed, and the session's project index is `ready` or `stale` (§4).

## 3. Data model (`packages/db/src/schema.ts` + migration)
- **`code_index_projects`:**
  - `project_id` (pk, fk → projects, cascade);
  - `cbm_name`, always `ucch_<projectId>`;
  - `root_path`;
  - `state`: `none|queued|indexing|ready|stale|error|disabled`;
  - `indexed_sha`, `indexed_at`;
  - `nodes`, `edges`, `size_bytes`;
  - `last_error` (jsonb, e.g. CBM's `resource_limit_exceeded` shape);
  - `updated_at`.
- **`code_index_workspaces`:**
  - `workspace_id` (pk);
  - `cross_state`: `never|queued|running|ready|error`;
  - `cross_ran_at`, `cross_edges`, `cross_outcome` (jsonb);
  - `updated_at`.
- The protocol's zod types go in a new `packages/protocol/src/code-index.ts`: `CodeIndexStatus`, `CodeLink` and the tool argument schemas, shared by native and bridge.

## 4. Index lifecycle (new `apps/server/src/code-index/service.ts`, `CodeIndexService`)
- **What is indexed.**
  - Each project's **main checkout**, `WORKSPACE_ROOT/{projectId}`, is indexed under `name: ucch_<projectId>`.
  - Session worktrees are **not** indexed: `ignore_worktrees true`, and indexing a worktree is never requested. Indexing every worktree would mean a full index per session.
  - Sessions instead get the main index plus a drift layer (§5).
- **Job queue.** A `DrainableWorker` runs at most `concurrency` jobs:
  - `index(projectId)` calls `index_repository{repo_path, name, mode, async:true}`, then polls `index_status` every 2 s. Its results update the row.
  - `delete(projectId)` calls `delete_project`.
  - `cross(workspaceId)` calls `index_repository{mode:"cross-repo-intelligence", target_projects:[the workspace's cbm_names]}`. It is **never** run with `["*"]`.
- **Triggers:**
  - A project is cloned: `index`, via `bus.tap` on `project.cloned`, as at `index.ts:971`.
  - A project is deleted: `delete`. There is no `project.deleted` event, so hook `removeProjectFiles(projectId)` (`index.ts:2382`), which every delete path and `emptyTrash` go through.
  - A session is settled or merged into the default branch (`SessionLifecycle.settle`, `thread.settled`): mark the row `stale`, and let the HEAD check confirm.
  - A session worktree is removed (`onTreeRemoved`, `index.ts:3096`): drop that session's drift cache.
  - A workspace's code index is switched off: `delete` for each of its projects, freeing the disk.
  - Server boot: reconcile the rows against `list_projects`. Drop orphan CBM projects named `ucch_*` with no row, and re-queue rows left in `queued` or `indexing`.
  - **Freshness relies on CBM's own watcher.** UCCH's `FileWatcher` only watches while someone is viewing (`file-watcher.ts`), so it is not used here. Todo 1 confirms that the daemon watches every indexed project for the server's one session.
  - The default branch HEAD of the main checkout moves after a fetch, merge or pull. A 5-minute `.unref()` interval compares `git rev-parse HEAD` with `indexed_sha` and marks the row `stale`. CBM's watcher normally catches up on its own; a reindex is queued only if the watcher has not caught up within 10 minutes.
  - After any `index` in a workspace with `linkProjects` and two or more ready projects: a debounced `cross(workspaceId)` (60 s).
  - Manual "Reindex" buttons, for a project or a workspace (§7).
- **Resources:**
  - The CBM daemon and workers become a `code-index` group in `resource-consumers.ts`, matched by executable path, so the Usage & resources page shows them.
  - `resource-governor.ts`: under memory or CPU pressure the queue admits no new jobs, before any agent is frozen. CBM's `index_max_rss_mb` is the hard cap for a single job. A job over a limit leaves the previous index serving (CBM's `serving_index_preserved`), and the row shows the error.
- **Errors:**
  - `last_error` keeps CBM's error JSON as it came.
  - A retryable error is retried twice with backoff, then the row goes to `error`. Turns still run without code tools.

## 5. Tools offered to agents (one definition, four harnesses)
- **The tool set** goes in `packages/protocol/src/code-index.ts`, with names exported as `CODE_INDEX_TOOL_NAMES`. It is a small facade, so that tool schemas cost few tokens every turn. Every tool is read-only.

  | UCCH tool | Purpose | CBM calls behind it |
  |---|---|---|
  | `code_search` | Find symbols, files and text by name, pattern or meaning; ranked hits with qualified name, file:line and a one-line signature | `search_graph` (+ `semantic_query`), `search_code` |
  | `code_symbol` | One symbol's source and its callers and callees, depth 1 | `get_code_snippet`, `trace_path{depth:1}` |
  | `code_outline` | A file's or directory's symbols without reading the file | `get_file_outline` |
  | `code_trace` | The call or data-flow path from or to a symbol, depth ≤ 5 | `trace_path{mode: calls\|data_flow\|cross_service}` |
  | `code_architecture` | The project's map: entry points, modules, communities | `get_architecture` |
  | `code_impact` | What a change to these files or symbols affects, including tests | `detect_changes` |
  | `code_links` | Cross-project links, e.g. which project and file calls `GET /users/:id` and which handler serves it | the cross edges (`trace_path{mode:"cross_service"}` / `search_graph{label: CROSS_*}`), filtered to the workspace |

  - Every tool takes an optional `project`, which is a UCCH project **name** from the workspace map, not a CBM name. It defaults to the session's own project. `code_links` defaults to the whole workspace.
  - Every tool also takes `limit` and `max_tokens`. These map to CBM's paging and `max_output_tokens`, with server caps of 30 hits and 6,000 tokens.
  - `query_graph`, `manage_adr`, `ingest_traces` and `compare_graphs` are **not** exposed in v1.
- **How each harness gets the tools.** Mirror the knowledge tools exactly:
  - **native:** a new `packages/agent/src/tools/code-index.ts` (`defineTool`, `permission:"read"`, `run: ctx.codeIndex!(name,args,ctx)`). Register it in `registry.ts`, gated by a new `RegistryOptions.codeIndex`, add it to the preset cache key, and keep it off the `minimal` preset.
  - **claude and codex:** a new `packages/omp-bridge/src/tools/code-index.ts` (`callCollaboration`).
    - `config.ts` reads `UCCH_BRIDGE_CODE_INDEX=1`, and `server.ts` adds the tools.
    - `bridgeServer()` gets a `codeIndex` input.
    - The names join `OMP_BRIDGE_READ_TOOLS` (`claude.ts:96`), so Claude runs them without asking. Codex already gets `toolsApproval: "approve"`.
  - **omp:** OMP loads no bridge MCP (`omp-overlay.ts:266`); it gets host tools via `set_host_tools`.
    - Add the names to `HOST_TOOLS` (`packages/agent/src/registry.ts:381-395`).
    - `hostToolSchemas(...)` (`agent.ts:3722`) and `#runHostTool`'s registry (`agent.ts:4197`) get `codeIndex` the same way they get `knowledge`.
    - Append the new tools at the **end** of `ALL` in `registry.ts`, so the prompt cache holds.
  - **Server dispatch:**
    - `AgentTurns.collaboration()` routes `CODE_INDEX_TOOL_NAMES` to `options.codeIndex.call(threadId, name, args)`.
    - A new `#codeIndex` getter binds the native and OMP callback.
    - The turn decision at `agent.ts:3642` gains `const codeIndexTools = … (stored ? stored.tools.codeIndex === true : effectiveRule)`. It is passed to `#openBridge`, the build, `planSessionPrefix` `tools` (as `codeIndex: true`) and the OMP registry.
    - A resumed CLI session keeps the tool list it started with:
      - add an optional `codeIndex?` to `SessionPrefix.tools` (`packages/protocol/src/context-budget.ts:185`), so older rows still parse;
      - add a `"c"` letter flag to `sessionTools()` (`apps/server/src/cli-instructions.ts:323`).
    - Bridge transport: `callCollaboration` (`omp-bridge/src/spawn.ts:90`) has a 30 s timeout and a 2 MB cap, which fits the 20 s server timeout.
      - Its error text is hard-coded to messaging, so give code tools their own message.
      - Identity is only `{ownerId, threadId}` from the lease token (`bridge-leases.ts:55`). Derive project, workspace and user as `AgentKnowledge.#source` does (`agent-knowledge.ts:118`).
- **`CodeIndexService.call(threadId, name, args)`**, the security boundary (new `apps/server/src/code-index/tools.ts`):
  1. Load the thread, its project and its workspace. Check `workspaceAllows(workspaceId, userId, "read")`, as `agent-knowledge.ts` does.
  2. Resolve `project`. A name is looked up **only among the workspace's projects**. An unknown or foreign name returns "no such project in this workspace", followed by the list of valid names. Map it to `ucch_<projectId>`. The agent never supplies a CBM name or a path to index.
  3. Validate the arguments with the zod schema. Strip any `project` or `repo_path`-like keys, then build the CBM arguments on the server.
  4. Call CBM through `cbm-client` with a 20 s timeout.
  5. Post-filter the answer:
     - Every path must `realpath` under that project's `root_path`. Drop it otherwise.
     - Every cross edge must have **both** ends in the session's workspace.
     - Rewrite main-checkout paths to paths relative to the session's worktree.
  6. Add the drift layer. The session worktree's changed files (`git diff --name-only <base>...` plus untracked files, cached for each turn) are marked in the results as `(changed in this session: read the file for current code)`. `code_search` also runs `rg` over those changed files only and merges their hits. The index never hides the agent's own edits.
  7. Render compact text, not raw JSON: one hit per line with `project:path:line  kind  qualified-name  signature`. Cap it at `max_tokens`.
  8. Record a `code_index.call` metric: tool, latency, result tokens. If the index is not ready, return "the index for <project> is still building; use grep/read" instead of failing.

## 6. Prompt guidance (budgeted)
- **Rule block.** Add `CODE_INDEX_RULES` (≤ 600 bytes) to `harness-instructions.ts`, with the native copy in `packages/agent/src/prompt.ts`. It is included only when `codeIndexTools` is on.
  - Locate before reading: use `code_search`/`code_outline` to find the file and line, then Read only that range.
  - Use `code_symbol`/`code_trace` for callers and callees instead of grep chains.
  - Use `code_impact` before editing shared code.
  - For other projects in this workspace, use `code_links`, or pass `project`. Edit only your own project.
  - The index reflects the default branch. Files you changed are marked, so trust Read for them.
- **Workspace map** (project workspaces with `linkProjects`, two or more projects): one line per project, e.g. `api (this session) · Laravel · repo …` and `mobile · Expo/React Native · repo …`. It comes from `projects.stack` and `detectStack`. It is cached in the session prefix like `workspaceKnowledge`, so it does not break the CLI prompt cache.
- **Budget:** update `apps/server/src/agent-context-budget.json`, `packages/omp-bridge/src/tools-budget.json` and the snapshot `apps/server/src/__snapshots__/cli-instructions.test.ts.snap`.

## 7. UI (`apps/web`; theme tokens only, as `ui-color-lint.test.ts` enforces)
- **Workspace settings → Agents → Code index:**
  - the toggles from §2;
  - a project list with state chip (Ready / Indexing n% / Stale / Error), node and edge counts, indexed SHA and time, and a Reindex button;
  - "Link projects" status: last run and edge count.
- **Workspace "Project links" panel,** from a new `GET /api/workspaces/:id/code-index/links`. It lists cross-project edges grouped by contract, e.g. `GET /users/{id}`: `mobile src/api/users.ts:42 → api app/Http/Controllers/UserController.php:18`. Each end opens the file viewer. This is how the user checks that the linking is real.
- **Session header:** a subtle "Code index: ready / building / off" indicator.
- **Admin → Usage & resources:** the "Code index" card (§2) with the `code-index` process group, disk size of `CODE_INDEX_ROOT` and the queue depth.
- **Routes:** a new `apps/server/src/code-index/routes.ts`, permission-checked like `resource-routes.ts` and `server-settings-routes.ts`:
  - `GET status`;
  - `POST reindex` for a project or workspace;
  - `GET links`.

## 8. Measuring the gain
- **Tag turns:** add `turns.code_index boolean`, set when the turn had the tools.
- **Usage report:** `usage-report.ts` compares the two cohorts for each provider, per turn:
  - input, cache-read and output tokens;
  - tool calls;
  - Read/Grep/Glob calls;
  - errors and cost.
- **A/B harness:** a new `scripts/code-index-ab.ts` runs a fixed task set with and without the tools on three repos: a small repo, a large repo, and an API plus mobile workspace. It drives `@ucch/providers` headless, once per provider. Tasks:
  - locate a symbol;
  - list the callers of X;
  - rename across files;
  - "which mobile screens call endpoint Y";
  - fix a bug from a stack trace.

  It records tokens, tool calls and pass/fail against expected answers.
- **Gate:** tools stay on by default only if each provider shows ≥15% fewer tokens per task at **equal or better** pass rate. A provider that regresses gets the tools off by default, through a per-provider default in `codeIndex`.

## Critical files
- **New:**
  - `apps/server/src/code-index/{cbm-client,service,tools,routes}.ts` and their tests;
  - `packages/protocol/src/code-index.ts`;
  - `packages/agent/src/tools/code-index.ts`;
  - `packages/omp-bridge/src/tools/code-index.ts`;
  - `scripts/code-index-ab.ts`;
  - a migration in `packages/db/migrations/`.
- **Changed:**
  - `Dockerfile` and `apps/server/src/config.ts`;
  - `packages/db/src/schema.ts`;
  - `packages/protocol/src/{server-settings,agent-settings,harness-instructions}.ts`;
  - `packages/agent/src/{registry,prompt}.ts`;
  - `packages/omp-bridge/src/{config,server}.ts` and `tools-budget.json`;
  - `packages/providers/src/claude.ts` (`OMP_BRIDGE_READ_TOOLS`);
  - `apps/server/src/{agent,omp-bridge-config,cli-instructions,resource-consumers,resource-governor,usage-report,index}.ts` and `agent-context-budget.json`;
  - in `apps/web`: workspace settings, the admin card, the links panel and the session header.

## Verification
- **Unit tests:**
  - `cbm-client` against a fake stdio MCP server (following `packages/omp-bridge/src/test-host.ts`): restart and backoff, timeout, abort.
  - The service's job queue and triggers, with a fake client.
  - `tools.ts` isolation:
    - a foreign project name is refused;
    - paths outside the root are dropped;
    - cross edges into another workspace are dropped;
    - worktree path rewriting;
    - the drift markers.
  - Settings schemas.
  - Bridge config and env (`UCCH_BRIDGE_CODE_INDEX`) and the bridge tool list.
  - Registry gating and the preset key.
  - `planSessionPrefix` `tools.codeIndex` on resume.
  - The prompt snapshot, `tools-budget` and context-budget tests. Add a `UCCH_BRIDGE_CODE_INDEX` fixture to `tools-budget.test.ts` `FIXTURES`, and set `codeIndexTools` in `agent-context-budget.test.ts` `everyTool`. Update with `UCCH_UPDATE_CONTEXT_BUDGET=1`.
  - The `ALL` order list (`packages/agent/src/tools/tools.test.ts:~900`), the expected `--allowedTools` in `claude.test.ts:182`, the `omp-overlay` snapshot, and bridge-leases collaboration (`bridge-leases.test.ts:155`).
- **Integration** (gated on `CODE_INDEX_BIN`):
  - Index a fixture API repo and a fixture client repo, then run `cross`.
  - `code_links` returns the `GET /users/{id}` edge.
  - Kill the CBM process mid-call: the client recovers and the turn degrades.
- **Isolation e2e:** two workspaces with one project each. A session in A asks `code_search{project:"<B's name>"}` and `code_links`. Nothing from B comes back.
- **Per-harness e2e:** one turn each on `native`, `claude`, `codex` and `omp` (`pnpm e2e`, one spec as in the pnpm filter memory). Each must answer "where is X defined" with at least one `code_*` call visible in the event log.
- **Resources:** index a large repo with `maxRssMb` low. The row shows `resource_limit_exceeded`, the previous index keeps serving, and the Usage & resources page lists the `code-index` group.
- **Network:** run CBM with egress blocked and confirm the server works either way. Record what the update check did.
- **A/B:** run §8 and paste the table into this plan's completion notes.
- **Branch:** `plan-7-code-index`, with a README section and an `architecture.md` §7 update.

## Todo
- [ ] **1. Spike CBM in the container.** *(Half done: read from CBM v0.12.1's source, findings below; the binary has not been run.)*
  - Install the pinned static binary.
  - Index a UCCH project and an API plus mobile pair under a custom `CBM_CACHE_DIR` and `CBM_RUNTIME_DIR`.
  - Record index time, peak RSS and disk size.
  - Confirm the exact JSON shapes of the 7 CBM tools used in §5, `index_status` (including `cross_repo`), and the `name` → project mapping.
  - Confirm `get_code_snippet` stays inside the project root.
  - Find out whether the `initialize` update check can be turned off, and whether `unshare -n` works in the image.
  - Write the findings into §1 and §5 before coding.
- [ ] **2. Baseline A/B without the index.** *(The script is written; the run is open.)*
  - Write `scripts/code-index-ab.ts` with the task set and expected answers.
  - Run it on all four providers, and save the numbers as the baseline.
- [x] **3. Packaging.**
  - Dockerfile `CBM_VERSION`/`CBM_SHA256` stage, installing to `/opt/cbm/bin`.
  - The `CODE_INDEX_*` config.
  - `probeCodeIndex()` at boot, logged and exposed in status.
- [x] **4. DB and protocol.**
  - The `code_index_projects` and `code_index_workspaces` tables and their migration.
  - `packages/protocol/src/code-index.ts` with tool names, zod argument schemas, status and link types.
  - `codeIndex` in `server-settings.ts` and `agent-settings.ts`, with defaults and tests.
- [x] **5. `cbm-client.ts`.**
  - The MCP SDK client over stdio with the explicit env.
  - Lazy start, per-call timeout and abort, restart with backoff, and `dispose()` on shutdown.
  - `ensureConfig()` `config set` calls.
  - Tests against the fake MCP server.
- [x] **6. `CodeIndexService`.**
  - The DrainableWorker queue for index, delete and cross jobs, with async polling.
  - Wiring for all triggers: project create, clone and delete, workspace toggle, boot reconcile, the HEAD-drift interval, debounced cross runs.
  - Retries and the error states.
  - Tests with a fake client.
- [x] **7. Resource integration.**
  - The `code-index` group in `resource-consumers.ts`.
  - The governor holds the queue under pressure.
  - `index_max_*` limits from settings.
  - Tests.
- [x] **8. `tools.ts`, the security boundary.**
  - Project resolution scoped to the workspace, and argument building on the server.
  - Path and edge post-filtering, worktree rewrite and the drift layer (changed files plus `rg` merge).
  - Compact rendering, token caps and the not-ready fallback.
  - The isolation unit tests.
- [x] **9. Native harness.**
  - `packages/agent/src/tools/code-index.ts`.
  - `RegistryOptions.codeIndex`, the preset key and kept off `minimal`.
  - The `#codeIndex` binding in `agent.ts`.
  - Tests.
- [x] **10. Claude and Codex harnesses.**
  - The bridge tools file, `UCCH_BRIDGE_CODE_INDEX` in bridge `config.ts`/`server.ts`, and `bridgeServer({codeIndex})`.
  - The `collaboration()` route.
  - `OMP_BRIDGE_READ_TOOLS`.
  - `tools-budget.json`.
  - Tests.
- [ ] **11. OMP harness.** *(Wired and unit-tested; the live OMP turn is open.)*
  - `hostToolSchemas` gets `codeIndex`.
  - Verify an OMP turn lists and runs `code_search`.
- [x] **12. Turn decision and resume.**
  - `codeIndexTools` at `agent.ts:3642` from the effective rule or `stored.tools.codeIndex`.
  - Pass it through `#openBridge`, the build and `planSessionPrefix`.
  - Tag `turns.code_index`.
- [x] **13. Prompt.**
  - `CODE_INDEX_RULES`, both copies.
  - The workspace project map cached in the session prefix.
  - Budget and snapshot updates.
- [x] **14. Routes and UI.**
  - The `code-index/routes.ts` status, reindex and links routes.
  - The Workspace settings Code index section.
  - The Project links panel.
  - The session header indicator.
  - The Admin card.
  - A Playwright spec for the settings page and the links panel.
- [ ] **15. Verification.** *(Unit tests and the settings e2e pass; everything that needs the real binary or live turns is open.)*
  - The integration test with the real binary.
  - The isolation e2e.
  - One e2e per harness.
  - The resource-limit check.
  - The network check.
- [ ] **16. A/B with the index.** *(Open.)*
  - Run §8.
  - Apply the gate, with per-provider defaults.
  - Write the completion notes with the numbers.
- [x] **17. Docs.**
  - The README section.
  - `architecture.md` §7 (providers and tools) and the data model.
  - Mark this plan done.

## Completion notes (2026-11-29)

**Status: built and unit-tested; not yet run against the real binary.** Running the CBM binary was not allowed in the session that built this. So the live spike, the integration tests, the per-harness e2e runs, the resource and network checks, and both A/B runs are still open. Everything else landed.

### Spike findings (CBM v0.12.1, from its source; they replace §1 and §5 where they differ)
- **Async jobs.** `index_repository{async:true}` returns at once. A job is polled with `index_repository{status:true}`, not `index_status`. Its `state` is `queued`, `running`, `cancelling`, `succeeded`, `failed` or `cancelled`. `cross-repo-intelligence` refuses `async` and runs to the end, so `cross` runs synchronously: each project in turn is the source, and the workspace's others are its `target_projects`.
- **No cancel over MCP, and no total deadline.** The service enforces `maxDurationSec` itself, by restarting the client (which runs `daemon stop`).
- **Config keys that do not exist:** `ignore_worktrees`, `install_hooks`, `index_max_rss_mb` and `index_max_duration_seconds`. What was done instead:
  - Worktrees are never indexed, because the server never asks for one.
  - Memory is `CBM_MEM_BUDGET_MB`, which the daemon reads when it starts, so changing `maxRssMb` restarts it.
  - `ensureConfig()` sets `auto_index false`, `auto_watch false`, `watcher_enabled false`, `watch_non_git false`, `ui_enabled false` and `index_max_files`.
- **The watcher only follows the project of an open MCP session,** and the server's session never has one. So freshness does not rely on CBM's watcher (as §4 assumed), and the watcher is off. Instead, a 5-minute HEAD check of each main checkout, plus one on `thread.settled`, queues the reindex directly. A failed reindex leaves the previous index serving: the row is `stale`, with `last_error`.
- **The update check after `initialize` runs `curl` from `PATH`.** CBM's `PATH` starts with `CODE_INDEX_ROOT/bin`, which holds a `curl` that exits 7, so nothing leaves the machine. No `unshare -n` is needed. This still needs confirming with egress blocked (todo 15).
- **Index files** are `cache/<name>.db`. `delete_project{project}` removes one.
- **Packaging.** The pinned `codebase-memory-mcp-linux-amd64-portable.tar.gz` matches the release's `checksums.txt`. It holds `codebase-memory-mcp`, `LICENSE`, `install.sh` and `THIRD_PARTY_NOTICES.md`. Only the binary and the licence are installed.

### Changes from the plan as written
- **`code_impact` uses `trace_path` (inbound, depth 2, with tests), not `detect_changes`.** `detect_changes` diffs the indexed repo's own working tree, which is the main checkout, never the session's worktree. Without arguments, `code_impact` takes the session's changed files and their symbols from `get_file_outline`.
- **`code_search` has no semantic half.** It uses `search_graph` plus `search_code`, with the drift `rg` merged in.
- **`code_links` and the Project links panel read the `CROSS_*` edges with server-side `query_graph`** (`links.ts`). They pair each link's two halves, and the side with a `HANDLES`/`LISTENS_ON` edge is the server. `query_graph` is still not offered to agents.
- **Prompt.** There is one copy of `CODE_INDEX_RULES`, in `@ucch/protocol`. The native turn adds it to its instructions in `agent.ts`, so `packages/agent/src/prompt.ts` is unchanged.
- **The admin settings add `providers`** (one switch for each harness). This is the per-provider default that §8's gate needs, and the A/B script uses it to switch arms without deleting indexes.
- **The workspace setting is offered on the Harness subscription settings page,** beside the OMP bridge.
- **Read/Grep/Glob counts.** These per-turn counts need a new column, `turns.lookup_calls`, counted in `engine.ts` for the turn's own calls (not its subagents'). It is in migration `0058`, kept separate from `0057` because a running dev server may already have applied that.
- **`scripts/code-index-ab.ts` drives the server over `/ws`, not `@ucch/providers` directly.** The `code_*` tools are answered by the server, so a provider driven on its own would have none. The fixtures (`ab-small`, `ab-api`, `ab-mobile`) and the 12 tasks are in `scripts/code-index-ab/`.
  - Each task runs in its own worktree session, which is archived afterwards.
  - Edits are graded from the session's diff.
  - Arms are switched with the admin's per-provider setting and restored at the end.
- **Resource governor.** The queue admits no new index or cross job while the governor holds (`held: () => governor.holding`). Deletes still run.

### Verified
- All 3,980 unit tests pass (306 files; two are skipped). That includes 51+ new code-index tests:
  - the isolation of `tools.ts`: a foreign project is refused, outside paths are dropped, foreign cross edges are dropped, paths are rewritten, drift is marked;
  - the client over a fake stdio CBM: the explicit environment, restarts and backoff, timeouts and aborts;
  - the job queue and its triggers;
  - the link pairing;
  - the routes;
  - the settings schemas;
  - the bridge configuration and tool list, registry gating and the preset key, `ALL`'s order, and Claude's `--allowedTools`;
  - the prompt snapshot and both budgets.
- `pnpm -r typecheck` is clean.
- `pnpm --filter @ucch/web e2e code-index` passes against the dev stack. It covers the settings section and the admin card. Without the binary, both report "unavailable", as designed.

### Open (needs permission to run the binary, and live turns)
- Todo 1's live numbers: index time, peak RSS and disk use on a UCCH project and the API + mobile fixtures.
- Todo 15: the integration test with the real binary (cross run, then `code_links` returning `GET /users/{id}`, and a kill mid-call); the isolation e2e; one e2e per harness, with a `code_*` call in the event log; the `resource_limit_exceeded` check; and the network check with egress blocked.
- Todos 2 and 16. Steps:
  1. `npx tsx scripts/code-index-ab.ts fixtures <dir>`, then import the repos.
  2. `npx tsx scripts/code-index-ab.ts run --arms off` for the baseline.
  3. `run`.
  4. Paste the table here, and apply the gate with the admin's per-provider switches.

