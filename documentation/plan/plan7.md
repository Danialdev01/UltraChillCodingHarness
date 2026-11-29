# Plan 7: Gortex code intelligence per project, with cross-project linking per workspace

## Context

**What the user asked.** Research https://gortex.dev and judge whether running it inside UCCH would meaningfully cut token use and make agents more accurate at finding files. The user's target design:
- Every project uses the Gortex runtime.
- A project-kind workspace indexes all of its projects together, so the agent can work across them without mixing up their files. Example: an API server and a mobile app.

### What Gortex is (researched 2026-11-29, v0.62.0, Apache-2.0)
- **A code-intelligence engine,** shipped as a single Go binary of about 20 MB (CGO). It parses repos into a graph of symbols, imports, calls, types and contracts, stored in SQLite under `~/.cache/gortex/`.
- **Parsing:** tree-sitter in roughly 30 languages, plus an LSP bridge to 17 language servers for "compiler-grade" resolution. The site says 257 languages if regex and signature-only parsers are included.
- **Interfaces:** an MCP server (`gortex mcp`, stdio), an HTTP API (`gortex server`, `:4747`, `/mcp` Streamable HTTP, a token is required off localhost), a CLI and a web UI.
- **Tool surface:** the default preset `facade-v1` has 21 facade tools: `explore`, `search`, `read`, `relations`, `trace`, `analyze`, `change`, `edit`, `refactor`, `recall`, `workspace`, `capabilities`, `session`, `pr`, `review`, and others. They dispatch to more than 100 operations.
  - Presets: `readonly`, `nav`, `core`, `full`, … chosen with `--tools` or `GORTEX_TOOLS`.
  - `GORTEX_TOOLS_MODE=hide|defer` controls whether tools outside the preset are removed or only deferred.
- **Daemon model:** one shared daemon per OS user (`~/.gortex/server.sock`) holds every tracked repo.
  - `gortex mcp` connects to the daemon and exits if it cannot reach one.
  - The only alternative is `mcp.allow_embedded: true` in the user config. That gives a private temporary index, rebuilt on every launch.
  - The daemon watches files with fsnotify and applies per-file incremental patches. A snapshot restores in about 200 ms.
- **Multi-repo:**
  - `projects:` in the global config groups repos.
  - A **workspace slug** is the graph boundary for cross-repo work. It matches contracts between provider and consumer: HTTP routes, gRPC, GraphQL, topics, env vars, OpenAPI. For example, `http::GET::/api/users/{id}` is linked from the mobile client's call to the API's handler.
  - A session's scope comes from its **cwd**. A cwd that is not tracked gets `repo_not_tracked`.
  - Query tools accept `repo`, `project`, `workspace` and `scope`.
- **Claude Code integration:** `gortex init` writes `.mcp.json` and `.claude/settings.json` (an `mcp__gortex__*` allowlist), plus CLAUDE.md and AGENTS.md blocks. It also installs 7 hooks, one of which is a PreToolUse hook that by default **denies** `Read`, `Grep`, `Glob` and `Bash` and redirects them to graph tools. `--no-hooks` turns the hooks off.

### Do the claimed gains hold up? Honest assessment
- **Headline claim:** "3–50× fewer tokens per response."
- **The evidence:** `BENCHMARK.md` uses **8 queries on Gortex's own repo**.
  - On identifier lookups, Gortex used 151–972 tokens. ripgrep plus a full-file read used 14k–31k. ripgrep with `-C` context used 6k–9k.
  - On natural-language queries the result is mixed. One query cost Gortex 1,825 tokens against ripgrep's 415.
  - No end-to-end agent-task benchmark is published: no SWE-bench numbers, and no whole-session token totals.
- **Retrieval:** recall@5 is 96.8% on exact-name queries, but only 25–30% on "concept" and multi-hop queries. Gortex is strongest exactly where grep is already decent: known identifiers.
- **Wire format:** the GCX1 format shows a −27% median against JSON. That saving only applies when the agent asks for `format:"gcx"`.
- **How UCCH agents work today:**
  - Claude Code and Codex already use grep with targeted reads (`offset`/`limit`), not whole-file dumps.
  - Prompt caching makes re-read context cheap: `turns.usage` already records cache hits.
  - So the real baseline is close to the "rg + ctx" column, and the realistic gain is **far below 50×**.
- **Expected gains, an estimate to be measured in §6:**
  - **Large, multi-language or cross-repo projects:** the gain should be meaningful, roughly 15–40% fewer input tokens on navigation-heavy turns, plus fewer wrong-file edits. This is where `relations`, `trace` and contract linking replace many grep/read rounds. It is also the only route to the "API ↔ mobile app" understanding the user wants. Nothing in UCCH does this today.
  - **Small repos and short turns:** the gain may be **neutral or negative**. The extra tool schemas cost tokens on every turn. Mitigations: the `readonly`/`nav` presets, and `ENABLE_TOOL_SEARCH`, which defers the schemas.
  - **Accuracy:** the cross-project gain is the most credible benefit, because it is a capability UCCH lacks, not just a cheaper version of one.
- **Conclusion:** worth building, but **opt-in per workspace, behind a measured A/B**. It should not be an always-on default until the data in §6 supports that.

### Risks found in the research
1. **Cross-tenant leakage.** One daemon per OS user means every UCCH user's projects would share one graph. Gortex says `read` and `edit` are confined only to "the union of every tracked repository root". **UCCH must run one isolated Gortex daemon per UCCH workspace,** never the shared default.
2. **Prompt-injection posture.**
   - The gortex.dev homepage contained hidden text addressed to AI agents: fake "MCP server instructions" and plan-mode rules. Our research fetch ignored it.
   - Treat Gortex output as untrusted. Keep `GORTEX_MCP_SANITIZE` on, the default. Pin and verify release signatures (cosign). Never run `curl | sh` in the image.
3. **Tool overlap and conflicts.**
   - Gortex's `edit`, `refactor` and `change` tools would bypass UCCH's own file-edit accounting, reviews and checkpoints. Use the `readonly` or `nav` preset with `GORTEX_TOOLS_MODE=hide`.
   - Do **not** install Gortex hooks: their default `deny` mode would break the harness's Read/Grep flow. UCCH passes `--setting-sources user` and `--strict-mcp-config` (`packages/providers/src/claude.ts:175-177`), so a repo's own `.mcp.json` and hooks are already ignored.
4. **Worktrees.**
   - Sessions run in `WORKSPACE_ROOT/.worktrees/{projectId}/{threadHash}` (`apps/server/src/trees.ts`), not in the tracked checkout.
   - Scope comes from the cwd, so untracked worktrees would get `repo_not_tracked`.
   - Tracking every worktree costs a full index per session. Needs a spike (§2).
5. **Resources.**
   - The vscode repo, about 10k files, used about 580 MB of heap to index. Linux peaked at 5 GB.
   - The daemon must be counted by the Plan 6 governor. Today it would fall into "Other child processes" in `apps/server/src/resource-consumers.ts:27`.
6. **Maturity.** The project is pre-1.0 and moves fast (v0.33 → v0.62 within its docs). Its own docs disagree on tool counts and config paths. Pin a version and re-test on every upgrade.

### Alternatives
`documentation/code-index-comparison.md` compares Gortex with codebase-memory-mcp, trace-mcp, code-system-graph, Serena, Codanna and claude-context. Its recommendation:
- Build §1–§3 behind a provider-agnostic `CodeIntelProvider` interface.
- Spike codebase-memory-mcp, Gortex and trace-mcp against the same A/B task set.
- Optionally add code-system-graph as the cross-project contract layer.

### What exists in UCCH today, to build on
- **No code index.** Search is ripgrep throughout: `packages/agent/src/tools/search.ts`, and `apps/server/src/search.ts`, whose comment argues for "nothing to index".
- **One hard-coded MCP server.**
  - `writeClaudeMcpConfig()` writes `{mcpServers:{omp: server}}` (`apps/server/src/omp-bridge-config.ts:139-146`).
  - Codex receives `codexMcpArgs("omp", …)` (`packages/providers/src/codex.ts:276`). That function already takes a name.
  - Read-only bridge tools are pre-approved with `--allowedTools mcp__omp__*` (`claude.ts:180`).
  - A turn is assembled in `apps/server/src/agent.ts` (around lines 3420–3620 and `#openBridge()` at around 3853). `ProviderRunInput.mcpConfigPath` and `codexMcp` are defined in `packages/providers/src/types.ts:124-160`.
- **Data model:**
  - `workspaces` (`packages/db/src/schema.ts:141`) has `kind: project|session` and `agentSettings` jsonb, read with `readAgentSettings`.
  - `projects` (`schema.ts:247`): one project is one repo. Checkouts live at `WORKSPACE_ROOT/{projectId}`.
  - `projectIdOfPath()` maps a cwd to its project.
- **Patterns to reuse:**
  - Lazy launch with idle close: `packages/browser/src/manager.ts`.
  - File watching: `apps/server/src/file-watcher.ts`.
  - Background queues: `DrainableWorker` (`apps/server/src/worker.ts`).
  - Process priority: `child-priority.ts`.
  - Resource governor: `resource-governor.ts` and `resource-consumers.ts`.
  - Per-turn usage: `turns.usage`, `usage-report.ts` and `context-budget.ts`.
- **Prompt budget:** the system prompt is capped by `apps/server/src/agent-context-budget.json` and a snapshot test. The rules live in `packages/protocol/src/harness-instructions.ts`.

## 1. Packaging and settings
- Ship a **pinned** Gortex binary in the Dockerfile.
  - Download it, verify its checksum and cosign signature, and install it to `/opt/ucch/bin/gortex`.
  - Record the version in a constant.
  - `probeGortex()` runs `gortex version` once at boot. The feature is unavailable when the probe fails.
- **Server setting** (Plan 6 `server_settings` row): `gortex: { enabled, memoryLimitMb, maxConcurrentIndexes }`. Only admins can change it.
- **Workspace setting** (`workspaces.agentSettings`): `codeIntel: { enabled: boolean, crossProject: boolean, tools: "nav"|"readonly" }`.
  - Default: off.
  - The UI goes in Workspace settings → Agents, next to the OMP bridge toggles.

## 2. Isolated daemon per workspace (new `apps/server/src/code-intel/gortex-manager.ts`)
- **Isolation:** run one daemon per UCCH workspace with its own `HOME`/`XDG_CONFIG_HOME`/`XDG_CACHE_HOME` under `WORKSPACE_ROOT/.gortex/{workspaceId}/`. That gives it a private socket, config and SQLite store, so no other workspace can see its graph.
- **Lifecycle:** modelled on `packages/browser/src/manager.ts`.
  - `ensure(workspaceId)` starts it lazily on the first turn.
  - It is closed after it has been idle for N minutes.
  - It restarts with backoff on a crash. This is a small supervisor, because UCCH has no generic one yet.
  - It runs under `child-priority.ts` niceness.
- **Generated config:** the manager writes `config.yaml` from the DB.
  - `repos:` lists every project checkout in the workspace.
  - All repos share `workspace: <workspaceId>`. When `crossProject` is on, a single `projects: {ws: [...]}` entry groups them.
  - `mcp.tools: {preset: nav, mode: hide}` and `mcp.allow_embedded: false`.
  - Excludes cover `node_modules`, build output and `.agent/`.
  - The config is regenerated when a project is added or removed: `gortex track`/`untrack` and a reload.
- **Worktree spike (decide before building §3):**
  - **(a)** Track only the main checkout. Scope a worktree session by passing `repo`/`project` explicitly through a session-start instruction. Accept index drift on the session branch.
  - **(b)** `gortex track` the worktree on the session's first turn and `untrack` it when the session is archived. Measure the indexing cost.
  - **(c)** Use Gortex `overlay` sessions for the diff against the main checkout.
  - Pick the cheapest option that keeps `relations`/`search` correct for files the session changed.
- **Resources:**
  - Add a `gortex` group to `resource-consumers.ts`, so the Usage & resources page shows it.
  - The `resource-governor.ts` policy pauses or stops indexing first, before freezing agents.
  - Cap concurrent indexing at `maxConcurrentIndexes`.

## 3. Injecting Gortex into agent turns
- **Generalise the MCP config:**
  - `writeClaudeMcpConfig(path, servers: Record<string, Server>)` replaces the hard-coded `omp` key.
  - Codex: loop `codexMcpArgs(name, server)` over every server.
  - Add a `gortex` entry when the workspace has `codeIntel.enabled` and the daemon is healthy: `{command: gortex, args: ["mcp","--tools",preset,"--tools-mode","hide"], env: {HOME…isolated, GORTEX_MCP_SANITIZE:1}}`. Its cwd is the turn's cwd, which sets the scope.
- **Allowlist:** pre-approve read-only `mcp__gortex__*` tools with `--allowedTools`, next to `OMP_BRIDGE_READ_TOOLS`.
- **Resumed sessions:** record `stored.tools.gortex` in the session prefix (the plan 2 mechanism). A resumed CLI session then keeps a stable tool list.
- **Native and OMP providers:** out of scope for v1. The native loop has no MCP client. Note this as a follow-up.
- **Degrade gracefully:** if the daemon is down or still on its first index, omit the server for that turn. Do not fail the turn. Surface "Indexing…" state in the session header.

## 4. Agent guidance (prompt-budgeted)
- **Rule block:** add a short `CODE_INTEL_RULES` block (≤ 600 bytes) in `harness-instructions.ts`. It is included only when Gortex is attached.
  - "Prefer `search`/`relations`/`trace` to locate symbols and callers before grep."
  - "Use `read` by symbol, not whole files."
  - "For other projects in this workspace, pass `project`/`repo` explicitly; never edit another project's files from this session."
- **Workspace map:** in cross-project mode, include a one-line-per-project map: name → repo, stack, role. This directly addresses "without confusing each project's files".
- **Budget:** update `agent-context-budget.json` and the snapshot.

## 5. Cross-project workspace features
- **Contract view:** expose Gortex `analyze(contracts)` results through a server endpoint. The UI shows provider↔consumer links between projects: API route ↔ mobile call site. That gives the user a way to check the linking is real.
- **Read-only boundary:** a session's edits stay inside its own project worktree. Agents may read other projects through Gortex, which is already true because the preset is read-only.
- **Session-kind workspaces:** these have one repo, so they get per-project indexing only.

## 6. Measuring the gain (required before turning it on by default)
- **Tag turns:** add `codeIntel: "gortex"|null` to the turn metadata.
- **Usage report:** extend `usage-report.ts` to compare cohorts on:
  - input, cache-read and output tokens per turn;
  - tool calls per turn;
  - Read/Grep calls per turn;
  - turns per finished task;
  - cost per turn.
- **A/B harness:** a script runs a fixed task set twice, with and without Gortex, on 2–3 real repos: small, large, and API plus mobile. It uses `@ucch/providers` headless and records totals and correctness. The tasks are locate X, rename across files, "which mobile screens call endpoint Y", and fix a bug from a stack trace.
- **Decision gate:** enable Gortex by default for large or multi-project workspaces only if it shows ≥15% fewer tokens per task at equal or better success. Otherwise it stays opt-in.

## Critical files
- `Dockerfile`: pinned and verified Gortex binary.
- `apps/server/src/code-intel/gortex-manager.ts` (new): per-workspace daemon, config generation and supervision.
- `apps/server/src/omp-bridge-config.ts`: multi-server MCP config.
- `packages/providers/src/claude.ts`, `codex.ts`, `types.ts`: multiple MCP servers, allowlist.
- `apps/server/src/agent.ts`: attach Gortex per turn; record `stored.tools`.
- `packages/protocol/src/agent-settings.ts` and `server-settings.ts`: the `codeIntel` and `gortex` settings.
- `packages/protocol/src/harness-instructions.ts`, `apps/server/src/agent-context-budget.json`: rules and budget.
- `apps/server/src/resource-consumers.ts`, `resource-governor.ts`: the `gortex` group and its pause policy.
- `apps/server/src/usage-report.ts`: cohort comparison.
- `apps/web`: workspace toggle, indexing status and contract view. Colours use theme tokens only (`ui-color-lint.test.ts`).

## Verification
- **Unit tests:**
  - Config generation: isolation paths, `workspace` slug, preset.
  - The multi-server `--mcp-config` JSON and Codex args.
  - The allowlist.
  - Prompt snapshot and budget.
  - The resource group.
- **Isolation test:** two workspaces. Assert that workspace A's daemon cannot `search` or `read` workspace B's files.
- **End to end:**
  - Enable the feature on a workspace that holds an API project and a mobile project. Run a Claude turn and confirm the `mcp__gortex__*` calls in the event log.
  - Ask "which screens call `GET /users/:id`". The answer must cite the mobile files and the API handler correctly.
- **Resource check:** index a large repo with the limits on. The governor shows the `gortex` group and holds indexing back under pressure.
- **A/B run (§6):** attach the report to this plan's completion notes.

## Todo
- [ ] 0. Define the `CodeIntelProvider` interface; treat Gortex as one implementation (see `code-index-comparison.md`).
- [ ] 1. Spike: install the pinned Gortex locally. Index a UCCH project and a two-repo workspace. Record the index time and RSS.
- [ ] 2. Spike: worktree strategy (a/b/c). Pick one and write it into §2.
- [ ] 2b. Spike: the same index/isolation/RSS checks for codebase-memory-mcp and trace-mcp, plus code-system-graph on the API + mobile workspace.
- [ ] 3. Spike: confirm the `mcp` flags work against an isolated `HOME` daemon: `--tools nav`, `--tools-mode hide`, cwd scoping.
- [ ] 4. Run the baseline A/B task set **without** Gortex and save the numbers.
- [ ] 5. Dockerfile: pinned, signature-verified binary, plus `probeGortex()`.
- [ ] 6. Settings: server `gortex` block and workspace `codeIntel` block, with schema and UI.
- [ ] 7. `gortex-manager.ts`: per-workspace daemon, generated config, lazy start, idle stop and restart with backoff.
- [ ] 8. Resource integration: `gortex` consumer group and governor policy.
- [ ] 9. Generalise the MCP config to multiple servers (Claude and Codex), with tests.
- [ ] 10. Attach Gortex per turn, with allowlist, `stored.tools` and graceful degrade.
- [ ] 11. `CODE_INTEL_RULES` and the workspace project map, with budget and snapshot.
- [ ] 12. Cross-project contract endpoint and UI view.
- [ ] 13. Turn tagging and the usage-report cohort comparison.
- [ ] 14. Isolation test across workspaces.
- [ ] 15. Run the A/B with Gortex. Write completion notes and decide default-on vs opt-in.
- [ ] 16. README section and update `architecture.md` §7.
