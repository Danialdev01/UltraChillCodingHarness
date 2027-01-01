# Baseline

Commit `368f5a0`, 31 December 2026. 6 cores, 12 GB, shared with the running harness, so timings vary; ranges are given. Node 22.24, PostgreSQL 16.16.
Commands are in [benchmarks.md](benchmarks.md).

## Checks

| Check | Result |
| --- | --- |
| Tests (3 shards at once) | 6,483 passed, 2 failed, 25 skipped; slowest shard 12 min 32 s |
| `typecheck`, `typecheck:tsc` | pass (23 s, 64 s) |
| `lint`, `lint:ast`, rule tests, `deps:check`, `clones`, `smoke:server` | pass |
| `knip` | 12 files, 1 dependency, 563 exports, 158 types reported unused |

Existing flaky tests: both failed once under load and passed 3 of 3 alone.
- `bridge-leases.test.ts`: "with OMP_TURN_TOTAL=1, a second concurrent call waits, then is told busy"
- `agent.test.ts`: "logs a compaction mid-turn with its method and size, inside the turn"

## Code

| | |
| --- | --- |
| Production lines (`apps`, `packages`; TS, JS, CSS) | about 313,000 |
| Duplicated lines, project's own jscpd settings, whole repository | 12,585 (3.36%), 589 clones |
| Accepted import cycles | 27 (26 protocol, 1 agent) |

## Web build and bundle

| | |
| --- | --- |
| Clean build | 417 s, peak 4.8 GB (webpack 263, tracing 125, static pages 38, types 19) |
| Warm build, cache kept | 417 s, peak 4.8 GB (webpack 249, tracing 149, static pages 42, types 5): the cache saves nothing |
| First load, gzip: chat / dashboard / home / settings page / login | 666 / 677 / 663 / 884 / 213 kB |

## Browser, median of 3 [range], ms

"Ready" means no skeleton, and for a chat its answers and composer. "Slow" is 10 Mbit/s, 80 ms, CPU 4x slower.

| | Full speed | Slow |
| --- | --- | --- |
| Dashboard, cold, ready | 697 [585-1766] | 2,290 [2,020-3,106] |
| Settings, cold, ready | 1,896 [794-1,937] | 4,027 [2,857-4,154] |
| Tasks, cold, ready | 974 [935-979] | 3,969 [3,946-10,492] |
| Long chat, cold, ready | 3,081 [2,988-3,203] | 14,765 [13,186-17,361] |
| Short chat, cold, ready | 3,212 [2,721-3,226] | 14,670 [13,845-15,562] |
| Click to a chat, first | 1,655 [1,599-1,731] | 9,080 [8,513-10,736] |
| Click to a chat before the page settles | 1,766 [1,646-1,941] | 8,884 [8,049-9,298] |
| Return to a kept chat | 680 [483-700] | 5,512 [5,246-6,144] |

A cold chat makes 38 API calls (43 slow) and 127-143 requests. JavaScript received by then: about 720 kB.
LCP was read too early in these runs and is not reported; `browser.mjs` now waits longer, and LCP is taken with the Phase 1 comparison.

## Server

Start-up on a migrated database: median 6.4 s [5.6-8.4]. Memory: 291 MB idle, 756 MB after the API runs; web 114 MB.

| Endpoint | Queries | p50 ms | p95 | p99 | 10 at once, p50 / p99 |
| --- | --- | --- | --- | --- | --- |
| bootstrap | 6 | 18.4 | 34.9 | 55.7 | 82 / 605 |
| bootstrap, 304 | 6 | 17.1 | 44.6 | 78.2 | 59 / 128 |
| me | 3 | 8.3 | 21.2 | 40.4 | 19 / 37 |
| workspaces | 2 | 13.9 | 26.6 | 38.9 | 32 / 77 |
| projects | 3 | 16.1 | 32.6 | 58.2 | 49 / 98 |
| threads | 2 | 11.7 | 20.8 | 39.0 | 29 / 45 |
| notes | 4 | 14.2 | 24.0 | 31.7 | 43 / 201 |

## Not measured

Image size and image build (no Docker here), live providers, Interaction to Next Paint, streaming render cost. The last two belong to Phase 1.
