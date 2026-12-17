# Plan 13 — Better code, fewer tokens, sharper agents: tools and skills worth taking

Fifteen tools, skills and patterns were researched and checked against UCCH's code and this repository's own numbers. Each pick serves at least one of three objectives:

- **Q:** code quality.
- **T:** token usage.
- **A:** agent performance in tool calling, task verification and context management.

Each pick gets a verdict:

- **Native:** rebuild the idea in UCCH for every harness and person.
- **Repo:** add it to this repository's tooling.
- **Personal:** install it for your own sessions; never bundled.
- **Skip.**

Phased todos follow for the Native and Repo picks.

## Scope and reference

- **Harnesses:** Claude Code, Codex, UCCH's native loop (OpenRouter), OMP and Antigravity. Each pick says which of them it reaches.
- **Licence rule:** only MIT, Apache-2.0, BSD or ISC software may be bundled or vendored, because UCCH is a hosted service. Ideas from any source may be rebuilt natively, without copying code or wording.
- **Out of scope, already in [plan12](plan12.md):**
  - storing and searching large tool output
  - `.agent/` listing trims
  - loading instructions by section
  - keeping the cached prompt prefix identical
  - skipping re-reads of unchanged files
  - subagent model routing
  - screenshot sizing
  - effort defaults
- **Measuring results:** every pick is judged with plan12's Phase 0 metrics and its fixed set of test prompts. This plan adds two metrics: how often a run passes the done gate on its first attempt, and tool errors per turn.
- **Already rejected:**
  - context-mode: its Elastic License 2.0 conflicts with hosting UCCH.
  - Ponytail: its "does this need to exist" rule works against fully planned implementations.

  Both are covered in plan12 and the chat that produced it.

## What UCCH already has (so the picks fill gaps, not duplicate)

- **Code quality:**
  - Type-aware Oxlint, with **85 rules still off** in `failingOnAdoption` ([oxlint.config.ts:16](../../oxlint.config.ts)).
  - `pnpm typecheck`, `typecheck:tsc` and Vitest.
  - CI runs typecheck, lint, tests, the web build and a bundle budget ([ci.yml:36–55](../../.github/workflows/ci.yml)).
  - A review engine on OMP's reviewer ([omp-review.ts](../../apps/server/src/omp-review.ts)).
- **Context:**
  - The live code index tools (`code_search`, `code_trace`, `code_impact`, `code_architecture`).
  - Per-session memory banks ([session-memory.ts](../../apps/server/src/session-memory.ts)).
  - Progress files and `.agent/` knowledge.
  - Pruning and compaction in the native loop.
  - OMP can already run a trusted project's own LSP ([workspaces.ts:707](../../apps/server/src/workspaces.ts)).
- **Tool calling:**
  - The native loop warns the model when it repeats a failing call ([loop.ts:469](../../packages/agent/src/loop.ts)).
  - The bridge has a tool-schema token budget ([tools-budget.json](../../packages/omp-bridge/src/tools-budget.json)).
  - Claude Code loads MCP tools on demand by default (code.claude.com/docs/en/mcp, "tool search").
- **The gap that matters most for long runs:** nothing checks that a run's code actually builds and passes before the run reports itself finished. [cli-instructions.ts](../../apps/server/src/cli-instructions.ts) asks agents to check UI by eye, but says nothing about running typecheck, lint or tests on code changes. The native loop ends a turn as soon as the model stops calling tools ([loop.ts:442](../../packages/agent/src/loop.ts)).

## Measured on this repository (2026-12-14)

Run read-only with `pnpm dlx`, writing output to `/tmp`.


| Check                                                  | Result                                                                                                                                                                                                                                                            | Reading                                                                                                                                                                                          |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| jscpd 4 (min 70 tokens, tests and migrations excluded) | 140 clones, 1,474 duplicated lines of 262,344 (0.56 %)                                                                                                                                                                                                            | Low. Guard against growth, no clean-up campaign needed                                                                                                                                           |
| Knip 5, **no config**                                  | 472 unused exports, 469 unused types, 52 files with issues. Dependencies flagged unused: `modern-web-guidance`, `playwright-core` (server), `material-icon-theme`, `serwist` (web), `tsc-rs`, `ws` (root). Unlisted: `postcss` (web), `@ucch/protocol` (`tests/`) | Upper bounds: without entry config Knip cannot see Next.js routes or runtime-loaded modules. Several of the six dependencies are probably used by scripts or config and need checking one by one |
| Layering (grep for `packages/** → apps/**` imports)    | 0                                                                                                                                                                                                                                                                 | Clean today: worth locking in with a rule                                                                                                                                                        |
| Oxlint debt                                            | 85 rules off in `failingOnAdoption`                                                                                                                                                                                                                               | The largest quality backlog                                                                                                                                                                      |


dependency-cruiser itself was not run, because it needs a config file in the repository. The grep above stands in for its first rule.

## Ranked picks

Scores run 1–5. Impact is judged for long planned runs. Cost covers adopting and running the pick, and a higher number means cheaper. Risk is the risk to agent quality, and a higher number means safer.


| #   | Pick                                                                                                                                                            | Obj.  | Verdict        | Licence                                | Harnesses                 | Impact | Cost | Risk |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | -------------- | -------------------------------------- | ------------------------- | ------ | ---- | ---- |
| 1   | **Done gate**: check before finishing (ideas: superpowers `verification-before-completion`, Claude Code / Codex `Stop` hooks)                                   | A Q   | Native         | own code                               | all five                  | 5      | 3    | 5    |
| 2   | **Diagnostics after each edit**: typecheck and lint the edited file, fed back to the model                                                                      | A Q T | Native         | own code (tsc, oxlint already in repo) | all five                  | 5      | 3    | 5    |
| 3   | **Plan-conformance check**: unticked progress items block "done" (idea: Spec Kit's "converge")                                                                  | A     | Native         | own code                               | all five                  | 4      | 5    | 5    |
| 4   | **Oxlint burn-down**: the 85 disabled rules, one per run                                                                                                        | Q     | Repo           | MIT (Oxlint)                           | —                         | 4      | 4    | 5    |
| 5   | **Knip** (webpro-nl/knip, [knip@6.56.1](mailto:knip@6.56.1))                                                                                                    | Q T   | Repo           | ISC                                    | —                         | 4      | 4    | 5    |
| 6   | **dependency-cruiser** (v18.9.1)                                                                                                                                | Q     | Repo           | MIT                                    | —                         | 3      | 4    | 5    |
| 7   | **Vitest `--changed`** in the done gate                                                                                                                         | A T   | Repo / Native  | MIT (Vitest)                           | all five                  | 4      | 5    | 4    |
| 8   | **Tool response design**: concise/detailed formats, actionable errors, paging on UCCH's own tools (Anthropic, "Writing effective tools for agents", 2025-09-11) | A T   | Native         | guidance                               | all five                  | 4      | 3    | 5    |
| 9   | **Starter skills**: verification, systematic debugging, writing and executing plans (ideas: obra/superpowers, MIT)                                              | A Q   | Native         | MIT ideas, own wording                 | all five (Skills catalog) | 4      | 4    | 4    |
| 10  | **Deferred tool loading in the native loop** (as Claude Code's tool search does)                                                                                | T A   | Native         | own code                               | native, OMP               | 3      | 3    | 4    |
| 11  | **jscpd** (v5.4.3) with `--fail-on-new-clones`                                                                                                                  | Q     | Repo           | MIT                                    | —                         | 2      | 5    | 5    |
| 12  | **ast-grep** project rules for conventions lint cannot express                                                                                                  | Q A   | Repo           | MIT                                    | all five (agents run it)  | 3      | 3    | 5    |
| 13  | **StrykerJS** (v10.1.1), incremental and nightly, on critical modules                                                                                           | Q     | Repo           | Apache-2.0                             | —                         | 3      | 2    | 5    |
| 14  | **Context7**: version-pinned library docs                                                                                                                       | A T   | Personal       | MIT client; hosted, closed backend     | Claude Code, Codex        | 3      | 5    | 4    |
| 15  | **Ranked repo map** (idea: Aider, `--map-tokens` 1k default), trial against `code_architecture`                                                                 | A T   | Native (trial) | idea only                              | all five                  | 3      | 3    | 3    |


### 1. Done gate (Native)

- **What:** before a run may report itself finished, UCCH runs the project's checks on what the run changed, and sends any failures back to the agent so it keeps working. There is a cap of 2 retries, after which the failure is reported honestly.
- **Evidence:**
  - superpowers' `verification-before-completion` skill (obra/superpowers, MIT) is the same rule in prose. The project publishes no measured results.
  - Claude Code's `Stop` hook returns `{"decision":"block","reason":…}` to continue the turn. It provides `stop_hook_active` and caps the loop at 8 continuations (code.claude.com/docs/en/hooks, Stop decision control; the field shape is from the long page's extracted part and must be checked against the CLI).
  - Codex's `codex-rs/hooks/src/events/stop.rs` (Apache-2.0) does the same: `decision:block` with a non-empty reason becomes a continuation prompt.
- **Fit:** fills the main gap above. On long planned runs, a broken build found at the end costs a whole new session. Found by the gate, it costs one extra round inside the run.
- **Risk:** a slow test suite makes runs slower. A failure the agent cannot fix wastes tokens.
- **Guardrails:**
  - changed-files scope only
  - a time limit per check
  - the 2-retry cap
  - "already failing before the run" failures excluded, using the checkpoint before the run started (`turns.checkpoint_before`)

### 2. Diagnostics after each edit (Native)

- **What:** after `write_file`, `edit_file`, or a CLI's Edit or Write, run the type checker and Oxlint on that file and its direct dependents. New errors go back next to the tool result, at most 2 KB and ten diagnostics, each with file, line and message.
- **Evidence:** the pattern behind Serena and mcp-language-server. Both were skipped: Serena's application is GPL-3.0 (only its `solidlsp` part is MIT), and mcp-language-server's last commit was 2025-06-03 and it calls itself beta. Claude Code's PostToolUse returns `hookSpecificOutput.additionalContext`, which is placed next to the tool result.
- **Fit:** catches mistakes at the edit that made them, not 40 steps later, which saves the retry loop and the tokens spent reading around a broken build. OMP already gets this from its own LSP for trusted repos and is left alone.
- **Risk:** noise from errors that were already there. **Guardrail:** report only diagnostics that are new compared with the file before the edit, and debounce 300 ms across batched edits.

### 3. Plan-conformance check (Native)

- **What:** when a session has a progress file (`.agent/progress/<id>.md`), the done gate also lists any `- [ ]` items still open. The agent must finish them or mark them `- [~] skipped: <reason>`.
- **Evidence:** Spec Kit (github/spec-kit, MIT) repeats implement → converge until the code matches the spec. This is the cheap, deterministic version of that.
- **Fit:** your runs are mostly fully planned implementations, where quietly dropped steps are the most common way a run falls short.
- **Risk:** almost none: it reads a file.

### 4. Oxlint burn-down (Repo)

The repository's own rule is to take the disabled rules one at a time. Order them by how many violations each has, cheapest first. Each rule becomes one Tasks-board item that an agent can complete in one run: turn the rule on, fix the violations, keep CI green.

### 5. Knip (Repo)

- **Licence and support:** ISC. Very active. Supports pnpm workspaces; workspaces are read from `pnpm-workspace.yaml`, and a root `"."` workspace key replaces root-level `entry` and `project`. It ships an MCP server (`@knip/mcp`), which is not needed here.
- **Value:** removes dead exports and dependencies, which shrinks what agents read and search, so this also saves tokens.
- **Plan:** configure entry points so the 472/469 counts become real numbers. Check the six unused dependencies one by one. Then add Knip to CI as a warning, and make it required once clean.

### 6. dependency-cruiser (Repo)

- **Licence:** MIT.
- **Rules:**
  - `packages/*` never imports `apps/*` (clean today).
  - `apps/web` never imports `apps/server`.
  - no circular imports within `packages/agent` and `packages/protocol`.
- **Caveats:** needs the TypeScript compiler installed next to it; TypeScript 7.0 is unsupported, 7.1+ works. Variable imports are invisible to it.

### 7. Vitest `--changed` (Repo / Native)

`vitest run --changed <checkpoint>` runs only the tests related to files changed since a commit. A change to the config or `package.json` runs everything. This is the done gate's fast test step. CI still runs the full suite.

### 8. Tool response design (Native)

Anthropic's guidance (anthropic.com/engineering/writing-tools-for-agents):

- Merge multi-step tools into one.
- Return high-signal fields only.
- Offer `response_format: concise | detailed`. Their example uses 72 vs 206 tokens.
- Page and truncate, and say what the default limit is.
- Make errors actionable.
- Namespace tool names.

**Apply it to UCCH's own bridge tools:**

- `code_search`, `knowledge_search` and `db_query` get `response_format`, default concise.
- Every error string names the next step to take, for example "no project named X; projects: A, B, C" rather than "not found".
- Lists say their limit and how to get more.

### 9. Starter skills (Native)

- **What:** write four skills in UCCH's own words, from the ideas in obra/superpowers (MIT):
  - **verify-before-done:** run the project's checks; never claim success unseen.
  - **systematic-debugging:** reproduce, isolate, hypothesise, fix, then add a regression test.
  - **write-plan:** exact files and a verification step per item; already close to UCCH's plan mode.
  - **execute-plan:** follow the progress file and tick as you go.
- **Delivery:** offered as one-click additions on the Skills page. Not forced on anyone.
- **Why not install superpowers itself:** its README warns sessions "burn more tokens than you'd expect", it sends an opt-out telemetry ping, and its SessionStart bootstrap duplicates UCCH's instructions. As a personal install it is fine to try.

### 10. Deferred tool loading in the native loop (Native)

Claude Code already defers MCP tool schemas behind tool search. The native loop sends every enabled tool's schema on every request. The only exception is the browser, which goes from "entry" to "full" ([loop.ts:489](../../packages/agent/src/loop.ts)). Generalise that: rarely used groups (database, documents, widgets, coordination) start as a single entry tool that unlocks the group. The bridge's tool budget numbers (about 11.8k tokens with every tool) are the measurement.

### 11–13. jscpd, ast-grep, StrykerJS (Repo)

- **jscpd:** add `--baseline-from-ref origin/main --fail-on-new-clones` to CI. Duplication is 0.56 % today; this keeps it from growing.
- **ast-grep:** add `sgconfig.yml` and rules for project conventions that Oxlint cannot express. For example:
  - tool results built without `clamp()` in `packages/agent/src/tools/`
  - raw `fetch` in `packages/agent`
  - `process.env` reads outside `config.ts`

  Agents can run `ast-grep scan` themselves, and its errors are precise. Matching is by syntax only, without type information.
- **StrykerJS:**
  - Run nightly with `--incremental` on a short list: `packages/agent/src/context.ts`, `tools/format.ts`, `apps/server/src/route-audit.ts`, and `agent-outputs.ts` once it exists.
  - Its Vitest runner forces one worker and turns coverage off, so it is too slow per change.
  - Mutation score reveals tests that pass whatever the code does. Agents tend to write those, and they make the done gate meaningless.

### 14. Context7 (Personal)

It gives agents version-pinned library docs for things like Next.js and Drizzle. The client is MIT, but the backend is closed and every query goes to a third-party service. Do not bundle it: it would send other people's project queries to that service. Install it for your own Claude Code or Codex sessions with a free key.

### 15. Ranked repo map (Native trial)

- **Idea:** Aider puts a roughly 1k-token map of the most-referenced symbols in front of the model.
- **Trial:** compare the output size and usefulness of UCCH's `code_architecture` against a 1k-token ranked map at session start, on the fixed test prompts.
- **Adopt only if** first-try pass rates rise and total input tokens do not.

## Skipped, and why


| Candidate               | Why not                                                                                                                                                                                                  |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Serena                  | Application GPL-3.0; duplicates the code index and OMP's LSP. The useful part is diagnostics, taken natively in pick 2                                                                                   |
| mcp-language-server     | BSD, but last commit 2025-06-03 and self-described beta                                                                                                                                                  |
| Claude Task Master      | MIT **plus Commons Clause** ("will not include … the right to Sell"), which conflicts with a hosted product; 5k–21k tokens of tool schemas by its own count; overlaps the Tasks board and progress files |
| Spec Kit (as a tool)    | MIT, but a heavy multi-step flow that duplicates plan mode. Its "converge" idea is pick 3                                                                                                                |
| TDD-Guard               | Superseded by its author's Probity; adds a model call per guarded edit                                                                                                                                   |
| beads                   | MIT, but depends on Dolt, has about 1.1k open issues, and duplicates the Tasks board and progress files                                                                                                  |
| LLMLingua               | MIT, but drops tokens by design: risky for code, and it needs a local model                                                                                                                              |
| Repomix                 | MIT, but packs the whole repository, which works against the token goal; the code index serves better                                                                                                    |
| Semgrep                 | Engine LGPL-2.1, but the rules licence bars use in SaaS; Community Edition analyses one file at a time. Personal use only                                                                                |
| type-coverage           | MIT, low value next to type-aware Oxlint and strict TypeScript                                                                                                                                           |
| context-mode / Ponytail | See plan12 and the scope above                                                                                                                                                                           |


## Implementation checklist

### Phase A: repository tooling (Q)

1. \[x\] **Knip.**
   - Add `knip.json` (new) with a `"."` workspace and entries per workspace (Next.js app routes, server `src/index.ts`, package `src/index.ts`, scripts).
   - Run it and record real counts here.
   - Check and remove the dependencies that are actually unused.
   - Add `"knip": "knip"` to the root `package.json`.
   - CI step in [ci.yml](../../.github/workflows/ci.yml): warning only (`--no-exit-code`) until the count reaches zero, then required.
2. \[x\] **dependency-cruiser.**
   - Add `.dependency-cruiser.cjs` (new) with the three rules from pick 6 and `tsPreCompilationDeps: true`.
   - Add a `"deps:check"` script and a required CI step.
3. \[x\] **jscpd.** Add `.jscpd.json` (new) with the ignores used in the measurement and min 70 tokens. CI step: `jscpd --baseline-from-ref origin/main --fail-on-new-clones`.
4. \[x\] **ast-grep.**
   - Add `sgconfig.yml` and `rules/*.yml` (new), with the three conventions from picks 11–13, each with a `message` that says how to fix it.
   - Add a `"lint:ast"` script and a CI step.
   - Add one line to the Linting section of `.agent/index.md`.
5. \[x\] **StrykerJS.** Add `stryker.config.mjs` (new) with the Vitest runner, `incremental: true`, and `mutate` limited to the short list. Add a nightly workflow `.github/workflows/mutation.yml` (new) that reports only and never fails the build.
6. \[ \] **Oxlint burn-down.**
   - Add `scripts/lint-debt.ts` (new), which counts violations per disabled rule.
   - Create one Tasks-board item per rule, cheapest first, by hand from its output.

Local run on 2026-12-15 recorded 475 unused exports, 124 unused types, 7 files, 5 unlisted binaries and 1 duplicate export in Knip. Removed the unused server playwright-core dependency. Dependency-cruiser passed with 27 existing cycles baselined. jscpd reported 552 clones (3.78% duplicated lines), zero new. All three ast-grep rule tests passed with 144 warnings on the repository. Stryker's dry run passed 282 tests and identified 1,953 mutants. The nightly mutation score is pending.

`pnpm lint:debt` counted 26,043 findings across 84 disabled rules. The script sorts by count for manual Tasks-board entry.

### Phase B: the done gate (A Q)

1. \[x\] **Configuration.**
   - In `.agent/commands.json`, a project can mark commands with `"check": true`, along with their scope: `typecheck`, `lint`, or `test-changed` with `{base}` substituted.
   - When none are marked, use defaults per stack. For node: `pnpm typecheck`, `pnpm lint`, `pnpm exec vitest run --changed {base}`.
   - A time limit per check, default 300 s.
   - Files: `packages/protocol/src/` (command schema), `apps/server/src/done-gate.ts` (new).
2. \[x\] **Runner.** `done-gate.ts`:
   - runs the checks in the workspace's executor against the turn's start checkpoint (`turns.checkpoint_before`)
   - ignores failures that already existed at that checkpoint
   - reads the progress file and lists open `- [ ]` items (pick 3)
   - returns a report of at most 4 KB: failing check, first errors, open items
   - As built: nothing emits `checkpoint.captured`, so `turns.checkpoint_before` is always null. The comparison uses the turn's shadow tree, and `{base}` falls back to `HEAD`, so `--changed {base}` covers all uncommitted work.
3. \[x\] **Native loop.** At [loop.ts:442](../../packages/agent/src/loop.ts), where the loop already drains late steering messages before ending a turn, call an optional `input.beforeDone()`. A non-empty report is pushed as a user message, and the loop continues. At most 2 gate rounds per turn. Tests go in `loop.test.ts`.
4. \[x\] **Claude Code.**
   - Add a `Stop` hook to the `--settings` JSON that plan12 Phase 3 introduces (`claude.ts:113`).
   - The hook script `packages/omp-bridge/src/done-hook.ts` (new) asks the server for the gate report over the scheduler socket. It prints `{"decision":"block","reason":<report>}` when there is something to fix. It exits 0 when `stop_hook_active` is true and the round cap is reached.
   - Gated by a probe in `probeClaude`.
5. \[x\] **Codex.** The same script as a Codex `stop` hook via `-c` configuration in `packages/providers/src/codex.ts`, gated by a probe. Codex's `stop.rs` turns `decision:block` into a continuation prompt.
6. \[x\] **OMP and Antigravity.**
   - Neither has a stop hook UCCH controls, so the server runs the gate when the turn completes, in `apps/server/src/agent.ts`.
   - If the gate fails, it queues one follow-up message to the same session with the report (`session-queue.ts`), marked as automatic in the chat. There are at most 2 follow-ups.
   - A person's own message always takes priority over the queued follow-up.
7. \[x\] **Interface and metrics.**
   - A "Checks" chip on the turn shows the gate result: passed, fixed after N rounds, or still failing with the report.
   - Add `turns.gate_rounds` and `turns.gate_passed` columns (migration), shown in Admin → Usage as first-try pass rate.
   - Turn the gate on or off per project in Settings, defaulting to on for runs that edited code.
   - Stored as `projects.done_gate` (Manage → Preferences). `agent.turn_completed` carries `gate: { rounds, passed, report? }`, absent when the gate did not run. An OMP or Antigravity run and its follow-up turns count as one run in the pass rate.

### Phase C: diagnostics after each edit (A Q T)

1. \[x\] **Service.**
   - `apps/server/src/edit-diagnostics.ts` (new) keeps one warm `tsc --watch`-style language service per workspace through the type checker the project already uses, plus `oxlint <file>`.
   - `diagnose(paths)` returns only diagnostics that are new compared with the previous snapshot, at most 10 entries and 2 KB.
   - Idle services shut down after 10 minutes.
2. \[x\] **Native loop.** `write_file` and `edit_file` (`packages/agent/src/tools/fs.ts:155`, `:189`) append the diagnostics to their result. Edits batched in the same round share one diagnostics pass.
3. \[x\] **Claude Code and Codex.** A PostToolUse hook for `Edit|Write|MultiEdit` (Claude Code) or `apply_patch` (Codex) calls `diagnose` and returns `hookSpecificOutput.additionalContext`. It goes in the same `--settings` and `-c` configuration as Phase B and fails open.
4. \[x\] **OMP:** leave it alone; it already has its own LSP. **Antigravity:** none, because ACP exposes no hook; the done gate covers it.

### Phase D: skills and tool design (A T)

1. \[x\] **Starter skills.**
   - Four `SKILL.md` files in `apps/server/src/starter-skills/` (new), written fresh, with a credit line to obra/superpowers for the ideas.
   - The Skills page ([skills-routes.ts](../../apps/server/src/skills-routes.ts)) offers them with an Add button, using the existing import path.
2. \[x\] **Tool response design.**
   - Add `response_format` to `code_search`, `knowledge_search` and `db_query` in `packages/omp-bridge/src/tools/` and the native tool definitions.
   - Rewrite error strings to name the next step to take.
   - Update `tools-budget.json` and its test.
3. \[x\] **Deferred tool groups in the native loop.** Generalise the browser's entry-to-full switch in `packages/agent/src/registry.ts` and `loop.ts` to the database, documents, widget and coordination groups. Tests go in `toolset.test.ts`.
   - Each group starts at its entry tools (`db_schema`; `doc_skill`, `doc_read`; `ucch_agent`, `ucch_sessions`) and opens when one succeeds, when a held-back tool is called by name, or when the thread has used it before. `show_widget` is a group of one, so it stays as it was. With coordination and database bound, the tool schemas fell from 15,178 to 10,953 bytes (standard) and from 23,929 to 11,269 (documentation).
4. \[x\] **Repo-map trial.** `scripts/repo-map-trial.ts` (new) runs the fixed test prompts with and without a 1k-token ranked map. Record the result here, then adopt or drop.
   - **Dropped, 2026-12-15.** Offline over ten pinned prompts, the map raised estimated initial input from 506 to 10,501 tokens in total and surfaced one new target file (`fix-web-typecheck`). No paid runs were made, so its effect on pass rate and whole-turn tokens is unmeasured.

### Personal installs (not bundled)

- **Context7:** follow the repository's own install instructions for Claude Code or Codex, with a free API key.
- **obra/superpowers:** optional, to compare against the native starter skills. Set `SUPERPOWERS_DISABLE_TELEMETRY`.
- **Semgrep CE:** run with `--metrics=off` for occasional security scans of your own code.

## Verification

```sh
pnpm exec vitest run packages/agent/src/loop.test.ts packages/agent/src/toolset.test.ts apps/server/src/done-gate.test.ts apps/server/src/edit-diagnostics.test.ts packages/omp-bridge/src
pnpm typecheck && pnpm lint && pnpm test
pnpm knip --no-exit-code && pnpm deps:check && pnpm lint:ast
```

Success measures, compared with the plan12 Phase 0 baseline on the fixed test prompts and one week of real runs:

- At least 90 % of runs that edit code pass the done gate on the first try or after its retries. Runs that end with a broken build in CI fall towards zero.
- Tool errors per turn drop by at least 20 % after Phase C and the tool-response changes.
- Input tokens per turn do not rise by more than 5 % from the gate and diagnostics text, and total tokens per successful task fall, because there are fewer repair sessions.
- No pass-rate regression on the fixed test prompts. Any phase that causes one is reverted.

## Risks

- **Slow checks.** The done gate is scoped to changed files, time-limited, and limited to 2 rounds. A project can mark which commands count as checks.
- **Errors that were already there.** Both the gate and the diagnostics compare against the turn's start checkpoint, so the agent is never sent after old failures.
- **Hook drift.** Field names for Claude Code and Codex hooks come partly from documentation summaries. Every hook sits behind a capability probe and fails open, and OMP and Antigravity use the server-side path.
- **Third-party services.** Nothing in the bundled phases sends code or queries outside UCCH. Context7 stays a personal install.
- **Licence hygiene.** Skills are written fresh, not copied. Bundled tools are only ISC, MIT or Apache-2.0 dev dependencies (Knip, dependency-cruiser, jscpd, ast-grep, StrykerJS).

## Sources (read 2026-12-14)

- github.com/webpro-nl/knip and knip.dev
- github.com/sverweij/dependency-cruiser (doc/faq.md)
- github.com/kucherenko/jscpd
- github.com/ast-grep/ast-grep
- github.com/stryker-mutator/stryker-js and stryker-mutator.io
- vitest.dev (cli, config/changed, config/coverage)
- github.com/semgrep/semgrep and docs.semgrep.dev/licensing
- github.com/obra/superpowers
- github.com/nizos/tdd-guard
- github.com/github/spec-kit
- github.com/eyaltoledano/claude-task-master (LICENSE)
- github.com/steveyegge/beads
- code.claude.com/docs/en/hooks and /mcp
- github.com/openai/codex (`codex-rs/hooks/src/events/stop.rs`, `docs/config.md`)
- github.com/oraios/serena (LICENSE)
- github.com/isaacphi/mcp-language-server
- github.com/upstash/context7
- aider.chat/docs/repomap.html
- github.com/yamadashy/repomix
- anthropic.com/engineering/writing-tools-for-agents
- github.com/microsoft/LLMLingua
