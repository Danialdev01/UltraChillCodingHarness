# Final report, 31 December 2026

Plan 18, against commit `368f5a0`. Nothing is committed. Figures are medians, with ranges where useful, from a shared 6-core machine; differences under about 15% are noise. Commands are in [benchmarks.md](benchmarks.md).

## Performance comparison

| Metric | Before | After | Change | Evidence |
| --- | --- | --- | --- | --- |
| First-load JS, home | 662 kB | 375 kB | -43% | `bundle-budget.mjs` |
| First-load JS, dashboard | 671 kB | 382 kB | -43% | same |
| First-load JS, settings / admin | 883 / 948 kB | 647 / 684 kB | -27% / -28% | same |
| First-load JS, tasks | 712 kB | 549 kB | -23% | same |
| First-load JS, chat | 665 kB | 590 kB | -11% | same |
| Dashboard ready, cold | 2.4 s | 1.7 s | faster, noisy | `browser.mjs`, 4 runs each in turns |
| Settings ready, cold | 2.6 s [2.3-4.3] | 1.7 s [0.6-3.0] | faster, noisy | same |
| Tasks ready, cold | 3.4 s [1.6-3.5] | 1.0 s [0.8-2.3] | faster, noisy | same |
| Chat link ready, cold | 4.9 s [2.7-5.8] | 4.1 s [2.7-4.3] | none proven | same |
| Chat link ready, cold, slowed 4x | 12.7 s [11.7-12.7] | 14.8 s [14.3-14.8] | possibly slower | same with `--slow`, 2 runs each |
| First click into a chat, address changed | 1.9 s [1.7-3.0] | 1.4 s [1.2-1.7] | -25% | same, 4 runs each |
| Same, chat on screen | 0.99 s | 0.92 s | none proven | same |
| Main-thread work at rest, per 2 s | 1,260 ms | 11 ms | -99% | `trace.mjs --still`, single traces |
| API calls, cold chat | 38 | 33 | -13% | `browser.mjs` |
| Typing in a long chat, p50 | 65-68 ms | 57-72 ms | none | `typing.mjs` |
| Clean web build | 417 s | 306 s | -27% | timed build |
| Repeated web build | 417 s | 162-170 s | -60% | timed build |
| Peak memory of the web build | 4.8 GB | 3.0 GB | -38% | sampled each 0.5 s |
| Web server output (standalone) | 98 MB | 73 MB | -26% | `du` |
| Server start-up | 4.96 s [4.9-8.2] | 3.8 s [3.7-4.3] | -23% | 3 starts each |
| Server memory, idle | 287 MB | 203 MB | -29% | same |
| Server memory, after the API runs | 487-525 MB | 413-424 MB | -17% | `api.mjs`, before the last two memory changes |
| API latency and queries per request | | | none | `api.mjs`, 2 runs each |
| Deleting a chat (50 turns, 300,000 stored outputs) | 2,107 ms | 14 ms | -99% | `EXPLAIN ANALYZE`, rolled back |
| Code index check, queries for n projects | n + 1 | 1 | | `service.test.ts` |

The new index costs about 6 microseconds a row written, and 2.7 MB per 320,000 rows.

## Codebase

| Category | Before | After | Change |
| --- | --- | --- | --- |
| Production source | about 309,700 lines | about 309,300 | about -430 |
| Import cycles | 27 accepted | 0 | the accepted list is deleted |
| Files that nothing used | 8 | 0 | `host-rail.tsx` included; its request moved to `lib/host-load.ts` |
| Names that nothing used | 43 | 0 | all removed, or shown to be in use |
| Declared dependencies | | | -1 (`@ucch/sync` in the desktop app) |

## Feature preservation

| Area | How it was checked | Result |
| --- | --- | --- |
| API answers | 18 read endpoints as owner, member and signed out, old against new | 62 of 62 identical |
| Appearance | 36 screenshots: 9 pages, two themes, desktop and phone | all match |
| Chat navigation, kept drafts, back and forward | `session-stage.spec.ts` | 3 of 3, on old and new code |
| Everything with tests | full suite | 6,490 passed, 25 skipped, 1 failed; see below |
| Types, lint, conventions, imports, duplicates, unused code | all CI checks | pass |
| Packaged server and collab service | `smoke:server` | healthy |
| Offline support | a build with `NEXT_PUBLIC_PWA=1` | precache complete; not tried in a browser |

The failure was `capture-hook.test.ts` passing its 5 s limit while three shards ran. It passes 3 of 3 alone and its code is unchanged. The baseline run had two such timing failures. After that run only `client.ts` and `load-workspace.ts` changed; the web tests were run again (1,485 pass).

## What changed

- **The chat is its own chunk.** The shell imported it, so every page carried it. Dialogs, section lists and the co-editing engine also load on demand.
- **Animations** no longer repaint on the main thread, and hidden skeletons stand still.
- **Opening a chat** no longer reads the session lists again for events that are already in them.
- **The build cache works in a container.** Next made a new key for every build, which emptied it each time.
- **The server build** leaves out editors and libraries that only a browser runs.
- **Playwright** loads with the first browser, and source maps carry positions only.

## Faults found

- The build cache was written and never read (fixed).
- Deleting a chat scanned every stored tool output once per turn (fixed).
- Code index checks could overlap, and could overwrite a newer state (fixed).
- Two faults of this work, found in review and fixed: lists could stay old after a person's own action when their clock ran over a minute fast, and a chat whose code failed to download stayed broken until a reload.

## Safeguards added

Fixed size ceilings per route; an AST rule that keeps the chat out of other pages; `no-unused-vars`; `knip` failing CI; import cycles failing CI with no exceptions; tests for a slow chat client, for replayed events and for overlapping index checks.

## Targets missed, and why

- **Half the code:** all proven dead code came to a few hundred lines of 309,000. The rest is in use.
- **10x faster workflows:** only chat deletion got there. Opening a chat is limited by drawing it and its 33 API calls.
- **90% fewer queries, 80% fewer requests:** the measured endpoints use 2 to 7 queries, already in parallel. No N+1 was found in them.
- **70% faster start-up:** what remains is loading modules. Node's compile cache showed no clear gain and used 20 MB more.
- **Half the memory and bundle:** see the table.

## Tried or considered, and rejected

Paging chat replay (a full history is 0.8 MB); joining bootstrap queries (under 1 ms); leaving parts of Next out of the standalone server (15 s of build, and could fail at run time after an upgrade); changing the timers (2% of a core at rest); removing the word `export` from 674 names used only in their own file (no gain, 300 files touched).

## Unverified, and open risks

- **One slowed-down page load on the new build was not ready after 45 s.** It did not come back in 195 more loads. The cause is unknown, and it was not seen on the old build.
- A cold chat may be slightly slower on slow devices.
- Not checked: the Docker image, the packaged desktop app, live AI providers and GitHub, streaming speed, and the changed CI workflow.
- Only read endpoints were compared; writes rely on the test suite.
- The 589 reported code clones were not reviewed one by one.

## Remaining opportunities

1. Fewer calls when a chat opens: one request for its first screen instead of 33. This needs a new endpoint, so it needs a decision.
2. Splitting `index.ts` and `agent.ts`, left alone as agreed.
3. The zod 4 upgrade and Turbopack builds, not approved for this plan.
