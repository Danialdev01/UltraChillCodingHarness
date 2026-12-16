# Plan 12 — Keep tool output out of the context, and spend less AI without thinking less

Rebuild what [context-mode](https://github.com/mksglu/context-mode) does well, natively, for every harness UCCH runs: UCCH's own agent loop, Claude Code and Codex. Large tool output is stored in Postgres and searchable; the model sees a head, a tail and a handle. Measure first, then cut, then take the other savings this research found, each with a guardrail that keeps the model's intelligence intact.

## Scope and reference

- **In:** measurement of token and tool-output spend (Phase 0); a `tool_outputs` store with Postgres full-text search (Phase 1); capture and search in the native loop (Phase 2); capture and search for Claude Code and Codex (Phase 3); the ranked list of other savings (Phase 4+).
- **Out:** bundling or vendoring context-mode. Its licence is Elastic License 2.0 (`LICENSE` at the pinned commit), which reserves offering the software as a hosted or managed service — what UCCH is. Nothing here copies its code; only ideas are taken, and the design below is UCCH's own.
- **Out:** the paid Context Mode Gateway, cross-workspace recall, and any change to which model a person picked.
- **Reference:** context-mode at `f9dbfa1430fac336c2435644bc531ac283476d59` (v2.2.20, 2026-12-13). Paths below are relative to that commit.

## What context-mode does, and what UCCH takes


| #   | Benefit (where in context-mode)                                                                      | How it works there                                                                                                   | UCCH today                                                                                                                                                                                                                    | Decision                                                                                                                    |
| --- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Large output replaced by an excerpt** (`src/core/hooks/dispatch.ts`, PostToolUse replace)          | Output over `REPLACE_TRIGGER_BYTES` (4 KB) is indexed and the model gets the best-matching chunks plus a handle line | `clamp()` keeps 70 % head / 30 % tail of 30 KB and drops the rest for good ([format.ts:21](../../packages/agent/src/tools/format.ts)); host executor stops at 1 MB ([host.ts:14](../../packages/agent/src/executors/host.ts)) | **Adopt** at 8 KB, head + tail + handle (Phase 2–3)                                                                         |
| 2   | **Searchable index of everything hidden** (`src/core/store/fts.ts`, `src/core/tools/search.ts`)      | SQLite FTS5, 4 KB chunks, Porter + trigram tables fused by RRF (k = 60), 800 B snippets, typo fallback               | Nothing: a clamped or pruned middle is gone                                                                                                                                                                                   | **Adopt**, in Postgres (`tsvector` + `pg_trgm`) (Phase 1)                                                                   |
| 3   | **Pruned history stays reachable** (journal rows, `ctx_resume`)                                      | Each tool call's text kept; compaction state block rebuilt from it (`STATE_BUDGET` 2 KB)                             | [context.ts](../../packages/agent/src/context.ts) prunes old results to 800 B and says "call the tool again"                                                                                                                  | **Adopt**: the prune stub carries the handle (Phase 2)                                                                      |
| 4   | **Deny-and-redirect hook** (`src/core/policy/decide.ts`)                                             | Denies WebFetch, unbounded `cat`/`curl`, full Reads over 16 KB; names the `ctx_*` tool instead                       | UCCH steers by instructions; its own `web-fetch` agent and Office/PDF reads rely on those tools                                                                                                                               | **Skip.** Denials cost a round trip and fight UCCH's own flows; capture after the fact gives the saving without the refusal |
| 5   | **`ctx_execute` / `ctx_batch`** (`src/core/tools/execute.ts`)                                        | Code runs as the user, only what it prints comes back; batch indexes many commands at once                           | `bash` already returns only stdout/stderr; batching is what parallel tool calls do                                                                                                                                            | **Skip** a new runner; capture covers the saving                                                                            |
| 6   | **Session continuity after compaction** (`dispatch.ts` SessionStart / PreCompact / UserPromptSubmit) | BM25 over the session journal, whole rows back under a byte budget                                                   | `.agent/progress/*.md` files and `index.md`; native loop compacts with a summary on a cheaper model                                                                                                                           | **Partial**: after compaction the model is told `output_search` covers this session (Phase 2–3); no separate journal        |
| 7   | **`ctx_stats`**                                                                                      | Bytes kept out of context, per call and all-time                                                                     | `turns.usage`, `cache_read_tokens`, `tool_calls` per turn; no byte counts                                                                                                                                                     | **Adopt** as Phase 0 measurement, shown in Admin → Usage                                                                    |
| 8   | **Fails open** (`dispatch.ts` header)                                                                | Any hook failure lets the call through                                                                               | —                                                                                                                                                                                                                             | **Adopt** as a hard rule: a capture failure returns today's clamped output                                                  |


**Claimed numbers, and how far to trust them.** The README claims a 99.4 % median byte saving over 36 rows of 10 KB or more; a debugging session going from 281,261 B to 3,266 B; and a resume going from a 442,893 B transcript to a 2,019 B block. These are byte counts on the author's own harness and one platform. Rows under 10 KB are excluded, and retrieval rows save only 77 %. UCCH already clamps at 30 KB, so the real saving here is smaller: it shows on test, build, log and web output between 8 KB and 30 KB, plus everything pruned later. Phase 0 exists to measure it rather than assume it.

## Platform facts this design depends on

- **Claude Code** (docs: code.claude.com/docs/en/hooks, /settings; CLI here: `claude --help`):
  - `--settings <file-or-json>` loads extra settings. The help text says it still applies when user and project settings are ignored (`--restricted`), and the settings precedence puts the command line above user settings. Whether it also survives UCCH's `--setting-sources user` ([claude.ts:191](../../packages/providers/src/claude.ts)) must be proven by a test in Phase 3, step 3.1.
  - PreToolUse can return `hookSpecificOutput.updatedInput`.
  - PostToolUse can return `updatedToolOutput`, which replaces the tool result. The field name is from the docs' decision-control section and must be confirmed against the installed CLI before it is relied on.
  - `SessionStart` has a `compact` matcher.
- **Codex** 0.177.3 here: `codex features list` reports `hooks` as stable and `code_mode_host_output_truncation` as stable. Codex's own docs (`docs/config.md`, "Lifecycle hooks") confirm hooks exist. This version cannot replace Bash results and rejects updated MCP output. See Phase 3, step 3.4.
- **Postgres** (docs §12.11, §12.3):
  - A `tsvector` must be under 1 MB.
  - Positions must be ≤ 16,383, and a lexeme can hold at most 256 positions.
  - `ts_headline` reads the original text and "can be slow".

  So outputs are stored in **chunks of at most 16 KB**. `ts_headline` runs only on the top rows after ranking, never across the table.

## Decisions

- Native rebuild; no context-mode code or package.
- Covers the native loop, Claude Code and Codex.
- Storage: Postgres, table `tool_outputs` (one row per output) plus `tool_output_chunks` (searchable 16 KB pieces), deleted with their thread (`ON DELETE CASCADE` from `threads`).
- **Threshold 8 KB** (`CAPTURE_THRESHOLD_BYTES = 8_192`). Above it, the model sees the first 3 KB, a marker naming the handle and the hidden size, and the last 2 KB. Line boundaries are respected, so lines are never cut mid-way.
- Handle format: `out_` + 10 base32 characters, unique per thread. Marker text:
`… 41,233 bytes (612 lines) hidden: output out_7k2m9q4xfa — output_search(query, output_id) or output_read(output_id, from_line) …`
- Limits:
  - At most 5 MB stored per output; the rest is kept as a tail note.
  - At most 50 MB per thread; when over, the oldest outputs are deleted first.
  - Search results are capped at 8 KB per reply: up to 5 hits, each at most 800 B plus its line range.
- **Fail open:** if capture fails for any reason, the tool returns exactly what it returns today.
- **Secrets:** stored outputs are scanned with the existing `maskSecrets` in `apps/server/src/log-redact.ts:57`. They never appear in chat export or the session file list, and are visible only from their own thread, to its owner and to admins.
- New tools in both the native loop and the bridge: `output_search` and `output_read`. Both are read-only and allowed in Normal mode.
- Measurement comes first. Every later phase reports against the Phase 0 baseline.

## Implementation checklist

Checked boxes track code and automated checks. Rollout measurements remain open. Set `TOOL_OUTPUT_CAPTURE=false` to collect a comparison with capture disabled. Restart the server and start fresh sessions for each comparison, since resumed sessions keep their original tool list.


### Phase 0 — Measure

1. [x] **Record tool-output bytes per turn.**
   - Migration `packages/db/migrations/0086_turn_output_bytes.sql` (new) adds integer columns to `turns`, all defaulting to 0:
     - `tool_result_bytes`: what the model was given.
     - `tool_raw_bytes`: what the tool produced before any clamp or capture.
     - `captured_outputs`
     - `captured_bytes`
   - Mirror the columns in `packages/db/src/schema.ts` (the `turns` table, near line 725).
   - Add optional `rawBytes` and `outputId` fields to the `agent.tool_result` event (`packages/protocol/src/events.ts:993`).
   - Increment the new columns in the same `UPDATE` as `toolCalls` in `apps/server/src/engine.ts:1074`.
2. [x] **Fill the counts for every harness.**
   - Native loop: `packages/agent/src/loop.ts` emits `rawBytes` when the result is stored, near the `clamp` call at line 480.
   - Claude Code and Codex: the provider event translation in `apps/server/src/agent.ts` sets `rawBytes` to the length of the tool result the CLI reported. This is a lower bound, because the CLI may already have truncated it.
3. [x] **Report it.**
   - `apps/server/src/usage-history.ts` sums the new columns into `usage_days` (add them to `UsageDayBreakdown` in protocol).
   - `apps/server/src/chat-export.ts` adds them per turn (near line 450).
   - Admin → Usage gets a "Context" card in `apps/web/src/components/usage/usage-section-cards.tsx` showing:
     - input tokens per turn
     - cache-read share (`cache_read / (input + cache_read)`)
     - tool-output bytes per turn
     - bytes kept out of context
   
     Each is broken down by provider and model.
4. [ ] **Record a baseline.**
   - `scripts/usage-report.ts` (new) prints the same figures for a date range from `turns` as JSON and as a table.
   - Run it on one week of real use before Phase 2 ships, and paste the numbers into the "Baseline" section at the end of this plan.
   - Also define the **replay set** in `scripts/usage-replay/` (new):
     - Ten fixed prompts against a pinned commit of this repository: three test/build fixes, two refactors, two research questions, two UI tweaks and one long debugging session.
     - Each prompt has a pass check (a test command or a rubric).
     - Every later phase is judged on token cost and pass rate on this set.

### Phase 1 — Store and search

1. [x] **Schema.** Migration `0087_tool_outputs.sql` (new), mirrored in `schema.ts`:
   - `tool_outputs`:
     - `id text PK` (the handle)
     - `thread_id uuid → threads ON DELETE CASCADE`
     - `turn_id uuid → turns ON DELETE SET NULL`
     - `tool text`, `title text` (the command, URL or path)
     - `bytes int`, `lines int`, `stored_bytes int`, `truncated bool`
     - `created_at`
     - index on `(thread_id, created_at)`
   - `tool_output_chunks`:
     - `output_id → tool_outputs ON DELETE CASCADE`, `ord int`, `first_line int`, `body text`
     - `tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple', body)) STORED`, with a GIN index
     - a GIN `gin_trgm_ops` index on `body` (enable `pg_trgm` in the migration with `CREATE EXTENSION IF NOT EXISTS`)
     - PK `(output_id, ord)`
   
     The `'simple'` configuration is used, not `'english'`, because output is code, paths and logs, where stemming does more harm than good. Trigram search covers identifiers and paths.
2. [x] **Service.** `apps/server/src/agent-outputs.ts` (new), shaped like `agent-knowledge.ts`:
   - **`store(source, { tool, title, text })`:**
     - Split into chunks of at most 16 KB at line boundaries, 8-bit safe.
     - Strip ANSI escapes and redact with `maskSecrets` (`log-redact.ts`).
     - Insert in one transaction.
     - Enforce the 5 MB and 50 MB limits, deleting the oldest outputs first.
     - Return the handle, the line count and the head and tail excerpts.
   - **`search(source, { query, output_id?, limit })`:**
     - Rank with `websearch_to_tsquery('simple', q)` and `ts_rank_cd` over the thread's chunks (one output if `output_id` is given), take the top 20, then merge in trigram `similarity` matches for queries that look like identifiers, using RRF with k = 60.
     - Run `ts_headline` on the top `limit` (default 5, max 10) only.
     - Return each hit with its handle, tool and title, line range and a snippet of at most 800 B.
     - The reply is capped at 8 KB and ends with a "more:" line when there are further hits.
     - With no FTS hit, fall back to a case-insensitive substring search (`ILIKE`) on the same chunks.
   - **`read(source, { output_id, from_line, lines (max 400), grep? })`:**
     - Returns the requested lines with line numbers, capped at 16 KB.
     - `grep` is a regex filter applied to those lines with 2 lines of context, run in Node, not in SQL.
   - **Ownership:** each call resolves the thread from the calling session (the same `source` object as knowledge calls). A handle from another thread reads as "not found", never as "forbidden".
3. [x] **Wire it in.**
   - Construct the service in `apps/server/src/index.ts` next to `AgentKnowledge`.
   - Route the bridge's `collaboration` requests named `output_*` to it in `apps/server/src/bridge-leases.ts:189`.
   - Native-loop sessions reach the same service through the executor-side tool context, as in Phase 2.
   - Add no new HTTP route. If one is added later for the UI, register it in `route-audit.ts`.
4. [x] **Tests.** `apps/server/src/agent-outputs.test.ts` (new), against the dev database:
   - Chunking at line boundaries and the 1 MB `tsvector` limit (a 3 MB single-line file).
   - Ranking finds an error line in the middle third of a 40 KB test log.
   - Trigram fallback finds `useTransitionRouter`.
   - Cross-thread handles read as "not found".
   - Limits evict the oldest output first.
   - Deleting a thread deletes its outputs.

### Phase 2 — Native agent loop

1. [x] **Keep the raw text until the loop decides.**
   - Add an optional `raw?: string` to `ToolResult` in `packages/agent/src/tool.ts:121`.
   - `bash` (`tools/shell.ts`) sets `raw` to the unclamped report.
   - `web.ts`, `research.ts`, `documents.ts` and `database.ts` set `raw` wherever they clamp today.
   - `raw` is never sent to the model and never persisted in the event log.
2. [x] **Capture.** In `packages/agent/src/loop.ts`, after dispatch and before the repeated-error note at line 473: for each result where `raw ?? content` is over 8 KB and the tool is not on the skip list, call `ctx.outputs.store` and replace `content` with head + marker + tail.
   - **Skip list:** `read_file` (it already has ranges), `output_read`, `output_search`, and image results.
   - **On a store error,** keep today's `clamp(content)` unchanged.
   - **Where the code goes:** a new module, `packages/agent/src/capture.ts`, exporting `captureResult(result, store)` and the excerpt builder. It is unit-tested on its own.
3. [x] **Search tools.** `packages/agent/src/tools/outputs.ts` (new) defines `output_search` and `output_read` with `permission: "read"`.
   - Register them in `registry.ts` only when the executor context has an `outputs` store, so headless and tests without a database are unchanged.
   - Tool descriptions:
     - `output_search`: "Search output that was hidden from earlier tool results in this session — test logs, builds, pages. Use the handle from a 'hidden: output out\_…' marker to search one output."
     - `output_read`: "Read lines of a hidden output by handle."
4. [x] **Pruning keeps the way back.**
   - In `context.ts`, `pruneOne` keeps any `out_…` marker already present in the result.
   - A result being pruned that has no handle and is over 2 KB is stored first, via a callback that `pruneToolResults` receives as an optional `store` argument, and its stub then names the handle.
   - The stub's wording changes from "call the tool again" to "search it with output\_search(…, output\_id)".
   - The callback is async, so `pruneToolResults` becomes `async`. Update its two callers in `loop.ts`, at lines 576 and 625.
5. [x] **After compaction.** When compaction replaces messages, the injected summary is followed by one line: "Tool output from before this point is searchable with output\_search."
6. [x] **Tests.** `packages/agent/src/capture.test.ts` (new) and `tools/outputs.test.ts` (new); extend `loop.test.ts` and `context.test.ts`. Cover:
   - An 8,191-byte result is untouched; an 8,193-byte one is captured.
   - Head and tail split at a newline.
   - A store failure falls back to `clamp`.
   - A pruned stub keeps the handle.
   - The handle survives replay. The captured content is what gets stored, so a replay sends the same bytes and the cache holds.

### Phase 3 — Claude Code and Codex

1. [x] **Probe Claude Code.**
   - In `probeClaude` (`packages/providers/src/claude.ts:233`), add capability flags:
     - `settingsFlag`: the help text lists `--settings`.
     - `postToolReplace`: a five-second probe runs `claude -p` with a `--settings` JSON whose PostToolUse hook rewrites one `echo` result, and checks the reply sees the rewritten text. Its result is cached per CLI version, like the other caps.
   - The probe also confirms that `--settings` hooks apply alongside `--setting-sources user`. If they do not, both flags stay false and Claude Code is covered only by step 3.5.
2. [x] **The capture hook.**
   - New bridge entry point `packages/omp-bridge/src/capture-hook.ts`, bundled next to `omp-bridge.mjs` as `ucch-capture-hook.mjs`.
   - It reads the PostToolUse JSON on stdin. For `Bash`, `WebFetch` and MCP tool results over 8 KB, it stores the text through the scheduler socket, the same path `callCollaboration` uses in `packages/omp-bridge/src/spawn.ts:90`, with `UCCH_BRIDGE_ENV_FILE` supplying credentials. It then prints `{"hookSpecificOutput":{"hookEventName":"PostToolUse","updatedToolOutput":"<head + marker + tail>"}}`.
   - Any failure, or more than 3 s elapsed, means no output and exit 0, which fails open.
   - `Read`, `Grep` and `Glob` are not hooked: ranges and patterns already bound them.
3. [x] **Hand it to Claude Code.**
   - In `claudeArgv` (`claude.ts:113`), when `caps.postToolReplace`, push `--settings` with a JSON string holding only `hooks.PostToolUse` (matcher `Bash|WebFetch|mcp__.*`, command `node <path>/ucch-capture-hook.mjs`, timeout 5 s).
   - Add `mcp__omp__output_search` and `mcp__omp__output_read` to `OMP_BRIDGE_READ_TOOLS` (`claude.ts:101`) so Normal mode does not prompt for them.
4. [x] **Codex.**
   - Codex CLI 0.177.3 reports `PostToolUse hook returned unsupported updatedMCPToolOutput` and has no Bash result replacement. The app server shares this limitation. The provider returns false for capture capability and skips a live model call. Recheck this decision on CLI upgrades.
   - Codex receives the two bridge tools and the instruction to run noisy commands via `ucch-capture -- <cmd>`. Commands run directly keep their usual output.
5. [x] **Fallback wrapper.**
   - `ucch-capture` (new, `packages/omp-bridge/src/capture-cli.ts`, bundled) is put on PATH for CLI sessions only: `ucch-capture -- <cmd…>`.
   - It runs the command without a TTY, passes the exit code through, streams nothing, and stores output over 8 KB, printing head + marker + tail.
   - It is used only when the model chooses it, per the instruction in step 3.6. No command is ever rewritten silently, because rewriting breaks pipes, `set -e`, TTY detection and background runs.
6. [x] **Bridge tools and instructions.**
   - `packages/omp-bridge/src/tools/outputs.ts` (new), shaped like `tools/knowledge.ts`, registered in `server.ts`.
   - Update `tools-budget.json` and keep `tools-budget.test.ts` passing; the two schemas should add under 400 tokens.
   - Add a section of at most 5 lines to `apps/server/src/cli-instructions.ts`, among the fixed blocks so it stays inside the cached prefix: what the hidden-output marker means, that `output_search` and `output_read` exist, and, only when the hook is absent, to run noisy commands as `ucch-capture -- <cmd>`.
7. [x] **Tests.**
   - `capture-hook.test.ts` (new): stdin JSON in, replacement out; fails open on a socket error.
   - `capture-cli.test.ts` (new): exit code passthrough, binary output, 0-byte output.
   - `claude.test.ts`: argv with and without `postToolReplace`.
   - `codex.test.ts`: argv for whichever path shipped.
   - `cli-instructions.test.ts` and `agent-context-budget.test.ts` updated for the new section.

### Phase 4+ — Other savings, ranked

Each item names its expected saving, the risk to intelligence, and the guardrail. Ship them one at a time, each measured with `scripts/usage-report.ts` and the replay set. An item ships only if its pass rate does not drop.

1. [x] **Stop listing `.agent/session/` and `.agent/cache/` in every prompt.**
   - **Code:** `renderKnowledge` ([prompt.ts:217](../../packages/agent/src/prompt.ts)) lists up to `MAX_KNOWLEDGE_ENTRIES` = 200 paths. In this project that is about 90 lines of screenshots, captures and attachments, around 2–3k tokens on every session.
   - **It also breaks the cache:** the list changes whenever a screenshot is saved, which triggers a `<project-knowledge-update>` diff ([cli-instructions.ts:349](../../apps/server/src/cli-instructions.ts)).
   - **Change:** show stable directory summaries without counts so new screenshots leave the cached prefix intact. Current attachments remain in the message manifest.
   - **Saving:** 2–3k input tokens per session start, plus fewer cache rewrites.
   - **Risk:** the model cannot find an old screenshot. **Guardrail:** the folder line names the path, so `glob` still finds it.
   - **Files:** `packages/agent/src/prompt.ts`, `prompt.test.ts`.
2. [x] **Load tool guides by section.**
   - **Code:** `cli-instructions.ts` is 23 KB of source. Measure the rendered size per harness with `agent-context-budget.test.ts`.
   - **Change:** include the browser, database, research, documentation and widget guides only when that toolset is enabled for the turn. Some blocks are already gated, so audit each one.
   - **Saving:** 1–4k tokens per turn on CLI harnesses.
   - **Risk:** a guide is missing when its tool is added mid-session. **Guardrail:** the guide is attached to the tool's description, or injected with the toolset upgrade the way the browser's "entry → full" switch works ([loop.ts:489](../../packages/agent/src/loop.ts)).
3. [x] **Keep the cached prefix byte-stable.**
   - **Change:** audit what varies inside the system prompt before `<runtime_info>`: dates, the file list, catalog notes from `knowledge-catalog.ts`. Move anything per-session after the cache mark. Add a test that renders the prompt twice in different sessions and asserts the prefix is identical.
   - **Saving:** a higher cache-read share. Phase 0's card shows it, and a cache read costs about 10 % of a fresh input token.
   - **Risk:** none to reasoning; this only moves text.
4. [x] **Skip re-reading unchanged files in the native loop.**
   - **Change:** when `read_file` asks for a path and range already returned in this context window, and the file's mtime and size are unchanged, return "unchanged since your read at step N" instead.
   - **Saving:** large on long sessions.
   - **Risk:** the earlier read was pruned and the model really needs it again. **Guardrail:** apply the rule only while the earlier result is still unpruned in `messages`.
   - **Files:** `packages/agent/src/tools/fs.ts`, `loop.ts`.
5. [x] **Route subagents to cheaper models by task type.**
   - **Code:** builds on the uncommitted `packages/protocol/src/subagent-routing.ts`.
   - **Change:** search, read and summarise subagents run on the session's small model; design, edit and review subagents keep the parent's model.
   - **Saving:** large on fan-out research.
   - **Risk:** the quality of the summaries. **Guardrail:** the parent always gets the sources, and any subagent that writes code keeps the parent's model. The person's explicit model choice always wins.
6. [x] **Cap and page database and search tool results.**
   - **Change:** `db_query` and `code_search` return at most N rows plus a "more" handle, stored through the same `tool_outputs` table.
   - **Saving:** fewer large result tables.
   - **Risk:** none beyond Phase 2's.
7. [x] **Right-size screenshots.**
   - **Code:** screenshots are JPEG q60 up to 1600 px ([manager.ts:496](../../packages/browser/src/manager.ts)); `IMAGE_TOKENS` assumes about 1,100 tokens each.
   - **Change:** default model-bound screenshots to 1280 px wide at full-page height, or to the viewport; keep the full-size file on disk.
   - **Saving:** 20–40 % per image.
   - **Risk:** small text becomes unreadable. **Guardrail:** an explicit `detail: "full"` argument, and design-review flows (`browser_design`, `browser_compare`) stay at full size.
8. [x] **Default effort by intent.**
   - Implemented behind `EFFORT_BY_INTENT=false`. Claude has a known medium default, so only a qualifying quick edit can lower it to low. Providers with unknown defaults keep their own choice. Explicit choices always win.
   - **Change:** when the person has not set an effort level, plan and research turns default to the model's medium; quick edits under a short-prompt heuristic default to low.
   - **Saving:** reasoning tokens.
   - **Risk:** this is the item most likely to hurt intelligence. **Guardrail:** the heuristic only lowers effort, never overrides an explicit choice, and ships only if the replay set's pass rate holds.
9. [x] **Recorded, not planned.** Compaction already runs on a cheaper model (`CompactionInput.model` in [context.ts](../../packages/agent/src/context.ts)), and OpenRouter prompt caching is already in place ([openrouter.ts:260](../../apps/server/src/openrouter.ts)). There is no work here beyond measuring them in Phase 0.

## Verification

Per phase, focused tests first, then the repository checks:

```sh
pnpm exec vitest run apps/server/src/agent-outputs.test.ts packages/agent/src/capture.test.ts packages/agent/src/tools/outputs.test.ts packages/agent/src/context.test.ts packages/agent/src/loop.test.ts
pnpm exec vitest run packages/omp-bridge/src packages/providers/src/claude.test.ts packages/providers/src/codex.test.ts apps/server/src/cli-instructions.test.ts
pnpm typecheck
pnpm lint
```

Success measures, compared with the Phase 0 baseline on the replay set and one week of real use:

- Tool-output bytes per turn drop by at least 50 % on test- and build-heavy sessions.
- Input tokens per turn drop. Cache-read share does not fall.
- Replay pass rate is unchanged, or the change does not ship.
- `output_search` is used in at least 10 % of sessions that contain a captured output. If the model never looks, the head and tail are too short, or the marker wording does not work.

## Risks

- **Hidden middles.** The model may act on the head and tail and never search. Mitigations: generous excerpts (5 KB visible), a marker that names the hidden size and the tool, and the usage metric above. If the replay set shows regressions, raise the threshold to 16 KB.
- **Secrets in stored output.** Redact before storing, keep outputs out of exports, delete them with the thread, and scope access to the owner.
- **Hook drift.** Claude Code or Codex can change hook fields. The capability probes run per CLI version, and every hook fails open.
- **Wrapper semantics.** `ucch-capture` drops the TTY and buffers output, so it is never applied without the model choosing it, and it is never used for interactive or background commands.
- **Postgres load.** GIN indexes on a write-heavy table. Mitigations: chunks are written once and never updated, limits bound growth, and `ts_headline` runs only on the top hits.
- **Licence.** No context-mode code, tests or wording is copied. Reviewers check new files against that rule.

## Baseline

The development database returned **0 turns** for 2026-12-09 through 2026-12-15 UTC. This sample cannot establish a baseline. The ten replay tasks in [prompts.json](../../scripts/usage-replay/prompts.json) target commit `52113213c6ff7d7506663efa6d62261c6b4f6591`.

Pending release checks include a week of representative usage with capture disabled, a matching comparison with capture enabled, paired replay scores, and the fraction of sessions with captures that use `output_search`. No savings or quality change has been established.
