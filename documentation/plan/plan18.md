# Plan 18 — Lighter and faster, with every feature kept

UCCH should do everything it does today with less browser code, less waiting, shorter builds and less code to maintain. Every change is measured before and after. Keeping existing behaviour comes before every number in this plan.

**Status, 31 December 2026:** finished, not committed. Three items are left open on purpose, with the reason beside each. Results are in the [final report](../../.optimization/final-report.md).

## Outcome

When this plan is done:

- A signed-in page that is not a chat no longer downloads the chat first.
- Opening a chat, by link or by click, takes clearly less time than in the [baseline](#baseline).
- A web build takes about half as long, and a second build is faster than a clean one.
- Requests that change nothing cost the server less.
- Code proven unused is gone, and CI stops it and the bundle growth from coming back.
- A report compares every figure with the baseline and says which targets were missed, and why.

## Targets

The original request set ambitious targets. They are goals to report against, not quotas.

| Target | What the evidence says so far |
| --- | --- |
| Critical workflows 10x faster | Opening a chat has the most room. 10x is unlikely, as part of the time is drawing the page |
| Application code down 50% | Not expected without removing features: 3.36% of lines are duplicates |
| Frontend bundle down 50% | Aim: 400 kB or less for pages that are not chats, from about 660-680 kB |
| Memory down 50% | Server is 291 MB idle, 756 MB after the API benchmark. Cause not yet known |
| Unnecessary database queries down 90% | Endpoints measured use 2 to 6 queries each. Little obvious waste there |
| Start-up time down 70% | 6.4 s today. Not yet profiled |
| Unnecessary network requests down 80% | A cold chat makes 38 API calls. How many are unnecessary is not yet known |
| Build time down 50% | 417 s today, and the build cache saves nothing |

## Decisions

**Made by the owner**

| # | Decision |
| --- | --- |
| D1 | Order: browser load, build time, server, then cleanup |
| D2 | Stop after each phase for review. The owner commits; the agent never does |
| D3 | Split `index.ts` (9,658 lines) and `agent.ts` (7,627) only where an optimization touches them |
| D4 | Remove code only when it is proven unused. Keep and note anything uncertain |
| D5 | Additive database indexes are allowed. The build stays on webpack, and zod stays on version 3 |
| D6 | Fix clear bugs and security holes. Report other changes people would see, and leave them |

**Made in planning**

| # | Decision |
| --- | --- |
| D7 | A change stays only if repeated runs beat the normal variation, or if it removes complexity at no measurable cost. Otherwise it is reverted |
| D8 | Tests and benchmarks use a scratch database and temporary folders, never `ucch_harness_dev` or a production connection |
| D9 | The type check stays inside `next build`, because a Dockerfile deployment may not go through CI |
| D10 | Dockerfile changes are proposed, not applied, while Docker is unavailable to verify them |

**Not in scope:** changing frameworks, a redesign, destructive migrations, rewriting Git history, and weakening any security check, validation, log or error handling.

**Related plans.** [Plan 8](plan8.md) lists performance work that is still open: cold chat loading, bootstrap on unchanged requests, bounded replay and code index checks. This plan covers those four. Plan 8's security items stay there. Earlier results are in the [November audit](../audit-2026-11-24.md).

## Baseline

Commit `368f5a0`, 6 cores and 12 GB shared with the running harness, Node 22.24, PostgreSQL 16.16. Full tables are in [baseline.md](../../.optimization/baseline.md).

### Browser

Median of 3 runs, with the range in brackets. "Usable" means no skeleton is left and, for a chat, its answers and composer are on screen. "Slowed down" is 10 Mbit/s, 80 ms delay and a processor 4x slower.

| | Full speed | Slowed down |
| --- | --- | --- |
| Dashboard, opened cold | 0.7 s [0.6-1.8] | 2.3 s [2.0-3.1] |
| Long chat, opened cold | 3.1 s [3.0-3.2] | 14.8 s [13.2-17.4] |
| Short chat, opened cold | 3.2 s [2.7-3.2] | 14.7 s [13.8-15.6] |
| First click into a chat | 1.7 s [1.6-1.7] | 9.1 s [8.5-10.7] |
| Return to a kept chat | 0.7 s [0.5-0.7] | 5.5 s [5.2-6.1] |

First-load JavaScript, compressed: chat 666 kB, dashboard 677 kB, home 663 kB, settings page 884 kB, sign-in 213 kB. In November the chat was 500 kB. The checked-in limit was raised to 665 kB on 30 December, so CI accepted the growth.

### Build, server and code

| | |
| --- | --- |
| Clean web build | 417 s, up to 4.8 GB: webpack 263 s, file tracing 125 s, static pages 38 s, types 19 s |
| Web build with its cache kept | 417 s: webpack 249 s, file tracing 149 s, static pages 42 s, types 5 s |
| Server start, database already migrated | 6.4 s [5.6-8.4] |
| `/api/bootstrap`, full and unchanged (304) | 6 queries each; p50 18 ms and 17 ms |
| Production code | about 313,000 lines |
| Reported unused, before checking | 12 files, 1 dependency, 563 exports, 158 types |
| Accepted import cycles | 27: 26 in the protocol package, 1 in the agent package |

### Checks

- **Tests:** 6,483 passed, 25 skipped, 2 failed. Both failures passed 3 of 3 times alone, so they count as existing flaky tests: one in `bridge-leases.test.ts` ("a second concurrent call waits, then is told busy") and one in `agent.test.ts` ("logs a compaction mid-turn").
- **Everything else passes:** both type checks, lint, AST rules, dependency rules, the duplicate check and the server smoke test.

## Phase 0 — Baseline and safety net (done)

- [x] Record the figures above and the [feature inventory](../../.optimization/inventory.md).
- [x] Add the benchmark tools in `.optimization/bench/`, with commands in [benchmarks.md](../../.optimization/benchmarks.md).
- [x] Add a recorder that compares old and new API answers for an owner, a member and a signed-out visitor. Two recordings of one build match for all 62 answers.
- [x] Add a screenshot comparison of 9 pages, light and dark, desktop and phone. Two rounds of one build match for the 35 screenshots that both rounds captured.
- [x] Add [session-stage.spec.ts](../../apps/web/e2e/session-stage.spec.ts): opening a chat by link, by an early and a late click, returning to a kept chat, and back and forward. It passes on the original code.

## Phase 1 — Browser load

**Cause of the size:** [workspace-page.tsx](../../apps/web/src/components/workspace-page.tsx) is part of the shell and imports `ProjectWorkspace` directly. That brings the whole chat into every signed-in page.

**Size is not the whole problem.** After a click the address takes 1.7 s to change even once the page has settled, so drawing and data loading must be profiled too.

- [x] **1.1 Profile first.** Record a trace of a cold chat, a first click and a return to a kept chat. List the 38 API calls with who asks, whether it repeats, and whether the first screen needs it. Profile typing, streaming and long chats as well. **Done.** The page itself was drawn in 0.2 to 0.7 s; the 1.7 s was the address changing afterwards. An animated sun and hidden skeletons kept the main thread half busy even at rest. Typing measured level; streaming was not measured.
- [x] **1.2 Take the chat out of the shell.** **Done.**
  - `workspace-page.tsx` loads `ProjectWorkspace` on demand and shows `ProjectSkeleton` until it arrives.
  - `SessionPane` moves to a new `components/session-pane.tsx` that imports the chat directly. Both session routes use it, so a chat link downloads the chat in parallel rather than in a second step.
  - `lib/preload.ts` loads the chat first among its chunks, so a click after the page settles finds it ready.
  - `ProjectWorkspace` is still drawn only in `workspace-page.tsx`; `navigation.test.ts` enforces that.
- [x] **1.3 Stop small pieces pulling in large files.** Move each small piece to its own file, and confirm the gain in the bundle report. **Done**, except `PopoverSelect`, which gained nothing more.

  | Small piece | Used by | Large file it brings |
  | --- | --- | --- |
  | `KindTile` | `provider-picker.tsx` | `model-key-settings.tsx` |
  | `AntigravityQuotaIndicator` | `project-chat.tsx` | `antigravity-settings.tsx` |
  | `CodeIndexIndicator` | `app-header.tsx` | `code-index-settings.tsx` |
  | `PopoverSelect` and style constants | `framework-options.tsx` and others | `form-dialog.tsx` |

- [x] **1.4 Load closed panels on demand.** Move `image-viewer` and the framework settings to `on-demand.tsx` where nothing shows them on the first screen. Then check the shell's use of `@hocuspocus/provider`, Markdown, `cmdk`, `page-skeletons.tsx` and `files-panel.tsx`. **Done**, with the four section lists and the co-editing engine.
- [x] **1.5 Reduce the work of opening a chat.** Fix what 1.1 shows: repeated or early API calls, and wasted renders in `project-chat.tsx`. Keep access checks and live updates as they are. **Done:** repeated list reads are gone. A cold chat is not faster.
- [x] **1.6 Stop it growing back.** Lower `bundle-baseline.json`. Add a fixed maximum to `bundle-budget.mjs` that `--write` cannot raise. Add a dependency rule against importing the chat from the shell. **Done**, as an AST rule: `rules/chat-stays-its-own-chunk.yml`.

**Done when:** pages that are not chats load 400 kB or less; a cold chat transfers no more than today; no click is slower; the browser tests and screenshots match.

## Phase 2 — Build time

- [x] **2.1 Find out why the cache does not help.** The clean and repeated builds take the same time, although 1.8 GB of cache is written. This comes first, as it may be the largest gain. **Done:** see `keepBuildKey`.
- [ ] **2.2 Shorten file tracing** (125 to 149 s) with a narrower scope in `next.config.ts`. The standalone server must still start and serve file icons. **Partly:** 125 to 65-78 s. The rest is Next reading its own server.
- [x] **2.3 Test webpack's build worker,** which the last recorded build had off. Keep it only if both time and peak memory are acceptable. **Done, kept:** same time, a third less memory.
- [x] **2.4 Reduce what webpack compiles.** Start with tldraw, Mermaid, ExcelJS and the icon imports. **Done**, for the server build.
- [x] **2.5 Reuse the build cache in CI** (`ci.yml`), once 2.1 makes it useful. **Done**; CI has not run yet.

**Done when:** a clean build takes about half of 417 s on this machine, a repeated build is faster still, and peak memory is no higher than 4.8 GB.

## Phase 3 — Server and database

- [ ] **3.1 `/api/bootstrap`.** Time its queries and combine repeated reads. Move the handler from `index.ts` to `bootstrap-routes.ts` only if it changes. Every request, including a 304, still checks the session and access. **Not changed:** its queries already run in parallel, and joining two would save under a millisecond.
- [x] **3.2 Code index checks.** `checkHeads` in [service.ts](../../apps/server/src/code-index/service.ts) runs one query for the list and one more per project. Read the needed columns once, prevent overlapping passes, and check a row's state again before updating it. **Done.**
- [x] **3.3 Chat replay.** `#replayBatched` in [ws.ts](../../apps/server/src/ws.ts) reads up to the full row limit before it sends. First add the missing test for a slow client. Then read in pages if memory figures confirm the cost, with order and limits unchanged. **Test added, no paging:** a full 1,000-event history is 0.8 MB.
- [x] **3.4 Start-up and memory.** Profile the 6.4 s start, and the growth from 291 MB to 756 MB. Delay only work that a healthy and secure start does not need. **Done:** Playwright loads on first use; source maps carry no source text.
- [x] **3.5 Timers and repeated queries.** Review the roughly 40 timers and any queries inside loops. Change only those that measure as costly. **Reviewed, not changed:** 2% of a core and 44 transactions a minute at rest.
- [x] **3.6 Indexes.** Add one only when `EXPLAIN ANALYZE` on a realistic dataset proves the need and the write cost is acceptable. **One added:** `tool_outputs(turn_id)`.
- [x] **3.7** Add a query-count test for each endpoint improved. **Done for 3.2**, the only endpoint or job whose queries changed.

**Done when:** each change shows a gain in `api.mjs` or `startup.sh`, and all recorded API answers are identical.

## Phase 4 — Cleanup

- [x] **4.1 Check everything reported unused** against dynamic imports, build scripts, the desktop app, headless servers, tests and documentation. **Done.** `admin-connect-settings` stays: it was hidden on purpose. The word `export` was left on 674 names used only in their own file; the scan now ignores them.
  - Check these web files first: `app-logo`, `admin-connect-settings`, `icons/harness/ucch`, `layout/auth-card`, `layout/page-toolbar` and `section-page`.
  - Keep the desktop preload files unless their build proves they are unused.
  - An export used only in its own file loses the word `export`, not the code.
- [x] **4.2** Remove `@ucch/sync` from `apps/desktop/package.json` only if the desktop build and tests pass without it. **Done.**
- [ ] **4.3** Merge duplicates only where the business rule is truly the same. **Not done:** the 589 clones were not reviewed one by one, and new ones already fail CI.
- [x] **4.4** Break the 27 import cycles where moving shared types is enough, and shrink the accepted list. **Done:** all 27, and the accepted list is deleted.
- [x] **4.5** Correct `knip.json` so false alarms disappear. Then make CI fail on new unused files and dependencies. **Done.**

**Done when:** all checks pass, and every removal has a recorded reason.

## Phase 5 — Final check and report

- [x] Repeat every baseline measurement under the same conditions.
- [x] Review the whole change set for behaviour, concurrency, failure and security problems.
- [x] Write `.optimization/final-report.md`: before and after, code removed, how each feature was checked, missed targets with evidence, and anything unverified.
- [x] Update the affected pages in `documentation/` and `.agent/index.md`.

## Verification

**After each batch:** the related tests, type check and lint.

**At the end of each phase:**

- the full test suite in a clean environment, in parallel parts;
- `typecheck`, `typecheck:tsc`, `lint`, `lint:ast`, the AST rule tests, `deps:check`, `clones` and `knip`;
- the production web build, the bundle check and `smoke:server`;
- the browser tests, the API comparison and the screenshot comparison.

**Benchmarks** run one at a time. Old and new builds take turns, runs are repeated, and results give the median and range.

## Risks

| Risk | What reduces it |
| --- | --- |
| An early click into a chat shows a skeleton while its code downloads | The chat loads first when the page is idle; the click benchmark covers an early click |
| Moving code changes the order of effects or loses a kept draft | `session-stage.spec.ts` checks both, and passes on the original code |
| Noise on a shared machine hides or invents a gain | Old and new take turns; ranges are reported |
| Other sessions edit the same large files | Check for new changes before each batch, and never overwrite them |
| A cached answer reaches the wrong person | No new cache without a key for the user, and access checked on every request |

**Cannot be verified here:** image size and build, live AI providers, live GitHub calls and the packaged desktop app. **Not yet measured:** typing and streaming speed (1.1).

## Working files

| File | Content |
| --- | --- |
| [progress.md](../../.optimization/progress.md) | What was done and found, updated after each batch |
| [baseline.md](../../.optimization/baseline.md) | All baseline figures |
| [benchmarks.md](../../.optimization/benchmarks.md) | Commands to repeat them |
| [inventory.md](../../.optimization/inventory.md) | Features, their code and what checks them |
| [risks.md](../../.optimization/risks.md) | Open risks and unknowns |

This plan holds the decisions and phases. `.optimization/` holds the running record.
