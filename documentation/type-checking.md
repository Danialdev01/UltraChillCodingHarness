# Type checking

UCCH type-checks with **tsc-rs** (`tsc-rs`, a Rust port of the TypeScript 7 compiler). Microsoft's
**TypeScript 7** (`typescript@^7`) stays installed as the backup. Next's build-time check,
editors and anything that needs the `typescript` package also use it.

| Command | What it runs |
| --- | --- |
| `pnpm typecheck` | `scripts/typecheck.sh` in every package, two packages at a time: tsc-rs, falling back to `tsc` if tsc-rs breaks. |
| `pnpm typecheck:tsc` | `tsc --noEmit` in every package: the backup on its own. CI runs it after `typecheck`. |
| `UCCH_TYPECHECKER=tsc pnpm typecheck` | The normal command, with tsc-rs skipped. |
| `bash scripts/compare-typecheckers.sh [package…]` | `tsc`, `tsc-rs` and `tsc-rs --fast` on each package. Prints median times; fails if their diagnostics differ. |

`apps/web` runs `next typegen` before checking, because the route types it checks against are
generated.

## The fallback (`scripts/typecheck.sh`)

tsc-rs runs first. Its result is final when it is a checker's answer:

- exit 0 (no errors), or
- exit 1 or 2 along with the errors it found (`… error TS2322: …`).

Anything else means tsc-rs itself broke:

- exit 127: not installed
- exit 101: a Rust panic
- exit 128 and up: killed by a signal
- exit 1 or 2 with no error named

In those cases the script prints `tsc-rs failed (exit N); checking with TypeScript tsc instead`
and runs the same check with `tsc`. A broken tsc-rs therefore never blocks a check, and never lets
one pass. `tests/typecheck-fallback.test.ts` covers each case.

The fallback cannot catch an error that tsc-rs misses while exiting normally. CI covers that by
also running `pnpm typecheck:tsc`. Before upgrading tsc-rs, run `scripts/compare-typecheckers.sh`
and make sure every package reports `same`.

To drop tsc-rs entirely:

1. Point each package's `typecheck` back at `tsc --noEmit`.
2. Remove `tsc-rs` from the root `devDependencies` and from `onlyBuiltDependencies` in
   `pnpm-workspace.yaml`.

## Performance

Measured on 2026-11-22: 16 cores, cold (`--incremental false`, web's build info removed), median
of 3 runs.

| Measurement | Before (tsc) | After (tsc-rs) | Speed-up |
| --- | ---: | ---: | ---: |
| `pnpm typecheck`, wall time as CI and agents run it | 4.44 s | 2.16 s | 2.1× |
| All seven packages' checks, one after another | 4.82 s | 1.79 s | 2.7× |
| `apps/server` | 1.25 s | 0.49 s | 2.6× |
| `apps/web` | 1.57 s | 0.55 s | 2.9× |
| Backup path (`UCCH_TYPECHECKER=tsc`) | – | 4.41 s | same as before |
| Automatic fallback (tsc-rs failing at once) | – | 4.55 s | about 0.1 s over plain `tsc` |

The wall time includes about 0.33 s of `next typegen` and about 0.2 s of pnpm start-up, so it
improves less than the checks themselves. Before the TypeScript 7 upgrade (`tsc` 5.9), the
checks took 25.1 s.

`--fast` (more checker threads) is slower here, because the packages are small.

## TypeScript 7 notes

- **`types` defaults to `[]`.** `@types/node` is listed in `tsconfig.base.json`
  (`"types": ["node"]`), and `apps/web` inherits it. A package that needs another global types
  package has to list it there.
- **Side-effect imports are checked.** `import "./x.css"` needs a module declaration. Next 16
  declares `*.css` itself.
- **No JS compiler API.** TS 7 has no `require("typescript").createProgram`, so a tool that needs
  that API cannot use it. Next.js supports TS 7 from 16.3 on: `next build` type-checks by running
  the project's `tsc` CLI. Next 15 refuses to start with TypeScript 7 installed.

## Next.js 16

- `src/proxy.ts` (`export function proxy`) is what was `src/middleware.ts`. It runs in Node only.
  The body limit for requests it proxies is now `experimental.proxyClientMaxBodySize`.
- **`next build` runs on webpack (`--webpack`), `next dev` on Turbopack.** The build needs webpack for:
  - `resolve.extensionAlias`, which resolves `.js` specifiers to `.ts` in `@ucch/protocol`.
  - `@serwist/next` (the service worker, so there is none under `next dev`).
  - `@next/bundle-analyzer`.

  `PRECACHE` in `next.config.ts` and `scripts/bundle-budget.mjs` also match webpack chunk names.
  Moving the build to Turbopack is separate work.
- **What keeps the web build short**, all in `next.config.ts` (measured 2026-12-31, 6 cores):
  - `keepBuildKey`: in a container Next makes a new server-actions key for each build. The key is part of
    webpack's cache version, so the cache was never used. Kept, a repeated build takes 162 s rather than 417 s.
  - `BROWSER_ONLY` and the empty `CHUNKS` on the server: the server build leaves out Mermaid, ExcelJS and the
    editors. Its output went from 40 MB to 15 MB, and a clean build from 417 s to about 300 s.
  - `webpackBuildWorker`: peak memory 3.0 GB rather than 4.6 GB, in the same time.
  - The rest of the tracing time (about 65 s) is Next reading its own server. Leaving parts of that out would
    save about 15 s and could break at run time after an upgrade, so it is not done.
- Turbopack has no `extensionAlias`. `turbopack.rules` in `next.config.ts` runs
  `apps/web/scripts/ts-specifiers-loader.cjs` instead, on files in `packages/protocol/src` and
  `apps/web/src/lib` that import with `.js`. A file elsewhere that does so fails with "Can't resolve './x.js'":
  drop the extension, or widen the rule.
- Why dev moved (2026-12-24): opening login, the dashboard and settings took `next dev --webpack` to
  7.6 GB resident (Next's own trace) and Turbopack to 3.5 GB (all its processes together).
  With ten more pages open Turbopack peaked at 4.0 GB, about half of it private memory.
- Next 16 no longer writes `app-build-manifest.json`. `scripts/bundle-budget.mjs` reads each
  page's chunks from its `page_client-reference-manifest.js` instead. On a Next 15 build, that
  gave the same table as the old manifest, to the kilobyte.
- `next dev` writes an `AGENTS.md` when it detects an AI coding agent. Set `agentRules: false` in
  `next.config.ts` to stop it.
