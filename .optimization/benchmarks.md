# Running the benchmarks

All of it uses a scratch database, `ucch_opt_load`, and files in `/tmp/ucch-opt`. Run one benchmark at a time.

```bash
export BENCH_PG=postgres://user:password@127.0.0.1:5432   # may create databases; no database name
B=.optimization/bench
(cd apps/server && node build.mjs)
(cd apps/web && NEXT_DIST_DIR=.next-base SERVER_ORIGIN=http://127.0.0.1:4711 NEXT_PUBLIC_WS_ORIGIN= pnpm exec next build --webpack)
```

`SERVER_ORIGIN` is compiled in, so a build for these tools must name port 4711. Next rewrites the ignored `apps/web/next-env.d.ts` to point at the build directory; `pnpm --filter @ucch/web typecheck` puts it back.

| What | Command |
| --- | --- |
| Create, start, seed | `$B/target.sh db`; `$B/target.sh up apps/server/dist apps/web/.next-base`; `$B/target.sh seed` |
| Stop; remove everything | `$B/target.sh down`; `$B/target.sh drop` |
| Pages and clicks | `node $B/browser.mjs --label base --runs 3 [--slow]` |
| API latency, queries, memory | `node $B/api.mjs --label base` |
| Start-up | `$B/startup.sh apps/server/dist apps/web/.next-base` |
| API answers, old against new | `node $B/contract.mjs record base`, `record new`, `diff base new` |
| Screenshots, old against new | `node $B/visual.mjs shoot base`, `shoot new`, `diff base new` |
| Browser tests | `$B/e2e.sh session-stage.spec.ts` | (leaves a draft: restart before screenshots)
| Main-thread work, idle and at a click | `node $B/trace.mjs`, `node $B/trace.mjs --still` |
| Typing in a long chat | `node $B/typing.mjs` |
| Time from a message to its agent | `$B/agent-start.sh apps/server/dist [--runs 3]` (starts and drops its own server and database; no web build) |
| First-load JavaScript | `node apps/web/scripts/bundle-budget.mjs apps/web/.next-base` |
| Tests in parallel | `pnpm exec vitest run --shard=N/3 --maxWorkers=2`, N = 1 to 3 at once |
