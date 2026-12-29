# Spec
Goal: implement `documentation/plan/plan17.md`, phase by phase, tests with each. Never commit.
Decisions: the owner did not answer the plan's questions, so its recommended defaults apply (10 min detach, Connect stays off, server-local subagents follow parent mode only by opt-in, no member-to-member device work). Phase 9 only if Phase 1's figures justify it.
Tick the checkboxes in plan17.md as items land; note here anything left or changed.
Tests: `env -i PATH="$PATH" HOME="$HOME" LANG=C.UTF-8 pnpm exec vitest run <files>`; `pnpm typecheck`, `pnpm lint`, `pnpm lint:ast`.

# Todo
- [x] Plan written and reviewed
- [x] Phase 1 link liveness, device allowlist, sync roots, metrics
- [x] Phase 2 agents survive a cut
- [x] Phase 3 automatic server
- [x] Phase 4 ucch-node CLI (Tailscale page left: needs a tailnet to test)
- [x] Phase 5 (code, tests, docs)
- [x] Phase 6 (code, tests, docs; "Run here" removed)
- [x] Phase 7 (code, tests, docs)
- [x] Phase 8 code, web, tray, tests, docs
- [x] Final checks for 5-8 (29 Dec)
- [x] Phase 9 decide from measurements: build neither half now, see plan17
- [x] Full checks, docs for Phases 1-4 (replication 1,000-edit test times out under load, see Notes)

# Notes
- Helpers: `/tmp/v.sh <secs> <name> <vitest args>` (log in /tmp/v.<name>); `/tmp/tc.sh <pkg dirs>`; HEAD copy in /tmp/base for baselines (`ROOT=/tmp/base /tmp/v.sh ...`).
- Run `replication` and `resources` tests alone: 60 s limits, they fail only under load (baseline 41 s, now 36 s).
- Phase 2: survive.test.ts 18/18. Fixed: spool sent one frame per line (reconnect with 40 busy runs 7-9 s -> 1.4 s); scope mark is per node; relay repeats "done" after a cut.
- Phases 1-2 complete incl. docs and measurements. Browser look at "Reconnecting" line and Servers page still to do (do with Phase 3 UI).
- /tmp/tc.sh now prints exit codes; before 29 Dec 02:46 it hid timeouts.
- Phase 3 done and seen live (29 Dec): real node, auto session placed on it, Servers page and picker viewed; a terminal kept its shell through a 38 s SIGSTOP. Scratch databases, processes and scripts removed. Next: Phase 4.
- Phase 4 done (29 Dec): code, tests, docs/nodes.md, plan17 "As built". Join test: tests/nodes/join.test.ts. Next: Phase 5, starting with packages/protocol/src/delegation.ts.
- Full run 29 Dec: 6110 passed, 13 failed. 11 were the longer `auto` wording: shortened, budgets and snapshot raised (38-51 bytes), 141/141 pass. project-git passes alone. replication under load 6-10: 1,000 edits hits its 60 s limit (HEAD copy took 56 s, same load); the failover test failed twice, then passed in 24 s (HEAD 28 s). Run it once on an idle machine. Never loop it: that hit the CPU limit.
- When continuing: Phase 5, packages/protocol/src/delegation.ts.
- 29 Dec: the owner said to go on with 5-8. One vitest file at a time, `nice`, --maxWorkers=1.

# Design for 5-8 (29 Dec)
- Protocol `packages/protocol/src/delegation.ts`; `delegate.*` in NODE_METHODS, `TWO_WAY_METHODS` set. Feature `delegate`. Off switch: env `DELEGATION=false`.
- Desktop: server <-> shell <-> headless relay, messages `delegate-call/-result` (server asks main) and `delegate-serve/-served` (main asks the device).
- `apps/server/src/delegation/`: `store.ts` (table), `host.ts` (runs work), `client.ts` (asks, one loop per row), `mirror.ts` (copies events), `git.ts` (inbox + bundles), `projects.ts` (match). Kinds: task, session (Run on my computer), move.
- Hosted session = ordinary thread with `thread.created.delegationId`, always a clone of its own, from a bare inbox repo with alternates to the project. On the desktop its folder is under WORKSPACE_ROOT/.worktrees, never the owner's folder.
- Mirror = local child thread; events rewritten and allow-listed, cursor = host's event seq, stored in the same transaction. Mirrored turns carry no usage (the host counts it). Restart recovery skips mirrors.
- Commands on a mirror are redirected in the engine (`redirect` option): send -> delegate.send/answer, cancel, permission/choice reply (a person only).
- A hosted agent asks with ucch_message to session "parent"; that is the only coordination tool it has.
- Mode: hosted thread is held to its row's `access` in `#modeFor`, whatever the account says; "Allow all" does not raise it.
- 29 Dec: Phase 7 design: `nodes/session-move.ts` (steps), `session-transfer.ts` (git), `transcripts.ts`, `session-move-routes.ts`; `StorageResolver.as()` reaches either copy by one path; the marker is sent by main in `placementsOn` (secondary + generation while a cleanup is noted), so headless/state.ts needed no change. Switch = event `thread.moved`. Fixed a Phase 3 bug: placement_cleanups.scope was uuid, `repo-<id>` failed (migration 0105 makes it text).

- 29 Dec: the dev database `ucch_harness_dev` holds a draft of migration 0098, so `pnpm dev:nested` cannot boot its server ("placement_cleanups already exists"). Not touched: the owner decides.
