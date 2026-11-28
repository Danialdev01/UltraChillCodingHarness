# Plan 6: Resource limits with agent pausing, crash failover, and progress-tracked long tasks

## Context

The user wants four things:
1. **A CPU and RAM limit in Settings**, so agent sessions and the app cannot use enough of the server to crash it.
2. **Accurate monitoring.** At the limit, some running agents are **paused**, and their sidebar tag changes from `Running` to `Paused`.
3. **Failover.** A server crash must not lose a session's context.
4. **A system rule for long tasks.** The agent writes a spec and a todo list, ticks items as it finishes them, and resumes from that list after a model change or a crash.

The user chose:
- **Server-wide** limits.
- **Hybrid pausing:** over the CPU limit, freeze processes with SIGSTOP and thaw them with SIGCONT. Over the RAM limit, stop the turn safely and continue it automatically on the same session.
- **Auto-continue** after a crash.

What exists today, to build on rather than rebuild:
- `apps/server/src/resource-sampler.ts` samples `/proc` and the cgroup every 15 s.
  - Memory is accurate: `memoryReading`, cgroup `memory.current` minus reclaimable cache, or the host's meminfo.
  - CPU is only a Prometheus counter of ticks per group. There is no percentage and no pid list per group.
- `apps/server/src/turn-scheduler.ts` already has a memory **admission** gate, `setMemoryPressure`, with pause and resume hysteresis. It only holds back *new* turns, and it is set only from env (`AGENT_MEMORY_PAUSE_PERCENT`, wired at `apps/server/src/index.ts:1488-1513`).
- Thread status is `idle | queued | running | cancelling | error` (`packages/db/src/schema.ts:361`, projection in `apps/server/src/engine.ts`). Live state comes from `project.activity` (`apps/server/src/project-activity.ts`, `packages/protocol/src/events.ts:1378`). The sidebar maps state in `statusOf` (`apps/web/src/lib/session-sidebar.ts:61-89`) and draws it in `StatusBadge` (`apps/web/src/components/session-sidebar/session-card.tsx:288`).
- CLI turns are process groups spawned `detached` (`packages/providers/src/process.ts:125`). `ChildHandle.signal` only allows INT, TERM and KILL today.
- **Context is already durable per event.** `EventStore.append` writes each durable event. `session-log.ts` `rebuild()` replays the native loop. `threads.providerSessionId` is saved the moment a CLI names it, and is passed to `--resume`.
  - What a crash still loses: the **in-flight streamed text**, because deltas are transient (`events.ts:1756`).
  - It also loses the **turn itself**. `failInterruptedTurns` (`apps/server/src/restart-recovery.ts`) marks it failed, and nothing continues it.
- There is a re-arm mechanism for scheduled continues: `threads.scheduledResume` and `agentTurns.rearmResumes()` (`agent.ts:1464`). It is reused below.
- The rules text lives in `packages/protocol/src/harness-instructions.ts` (`UCCH_WORKING_RULES`) and `packages/agent/src/prompt.ts` (`HARNESS_RULES`).
  - Each block is under 1,500 bytes.
  - The snapshot is `apps/server/src/__snapshots__/cli-instructions.test.ts.snap`, and the budget is `apps/server/src/agent-context-budget.json`.
  - `.agent/todo.md` is taken: it mirrors the tasks board (`agent-todo.ts`).

## 1. Server-wide resource settings

**Data.** A new single-row table, `server_settings` (`id text pk default 'server'`, `resources jsonb not null default {}`, `updated_at`), in `packages/db/src/schema.ts`, with a Drizzle migration.

**Schema.** Add `ServerResourceSettings` in a new `packages/protocol/src/server-settings.ts`, following the `readAgentSettings` pattern in `agent-settings.ts`:
```ts
{ enabled: boolean (default false),
  cpuLimitPercent: int 10..100 (default 85),   // of the cores this server may use
  memoryLimitPercent: int 10..100 (default 85),// of the cgroup limit, else host RAM
  resumeMarginPercent: int 1..30 (default 10), // hysteresis: resume below limit - margin
  sustainSeconds: int 15..300 (default 30) }   // CPU must stay over for this long before freezing
```
A `readServerResources(stored)` function falls back to the defaults. The env values `AGENT_MEMORY_PAUSE_PERCENT` and `AGENT_MEMORY_RESUME_PERCENT` become a **ceiling**: the effective limit is `min(env, setting)`, the same way `TERMINAL_MAX_PER_PROJECT` works.

**API.** A new `apps/server/src/server-settings-routes.ts`:
- `GET /api/server/resources` returns `{ settings, live: { cpuPercent, memoryPercent, memoryUsedBytes, memoryLimitBytes, cores, pausedThreads: n, sampledAt } }`.
- `PATCH /api/server/resources` validates the body with zod. It is allowed to anyone who is owner or admin of any workspace (they hold `credentials.manage`) and returns 403 to everyone else. Each change is audited in `route-audit.ts`.
- The server reads the settings into memory and refreshes them after each PATCH, so the sampler loop never queries the database.

**UI.**
- A new `apps/web/src/components/server-resource-settings.tsx` sits in workspace settings under a new page, `"resources"` (`workspace-settings-page.tsx`, `settings-nav.tsx`).
- Live meters for CPU and RAM poll `GET` every 5 s, alongside "N agents paused".
- The controls are an enable toggle, two percent steppers (copy the stepper from `terminal-limit-settings.tsx`), and "Advanced": the margin and the sustain time.
- It is read-only without permission. Use colour tokens only, which `ui-color-lint.test.ts` enforces.
- Add `fetchServerResources` and `setServerResources` to `apps/web/src/lib/workspace-api.ts`.

## 2. Accurate monitoring (resource-sampler.ts)

- **Sample every 5 s** while limits are enabled, and every 15 s otherwise. Use `setInterval`, re-armed on each settings change.
- **CPU percent.** Compute it from a delta of the cgroup's `cpu.stat` `usage_usec` over wall time, divided by the cores available. Cores come from cgroup `cpu.max` quota/period, else `os.availableParallelism()`. Fall back to the `/proc/stat` total, minus idle, when there is no cgroup. Add `get cpuReading(): { percent, cores, at } | null`.
- **Smoothing.** Use an EWMA over about 3 samples for decisions and the raw value for the meters. One spike must not freeze anything.
- **Per-turn attribution.** Expose `processTree(rootPid): { rssPrivate, cpuPercent }` from the parent chain the sampler already builds (`aggregate`). This decides *which* agents to pause: the newest first, and then the heaviest.
- Memory already excludes reclaimable cache. Keep `memoryReading` as is.

## 3. Pausing running agents (new `apps/server/src/resource-governor.ts`)

`ResourceGovernor` runs on each sample (`onSample`). It is pure policy, behind an injected clock and actions, so it can be tested like `turn-scheduler.ts`.

- **Registry of running turns.** `AgentTurnReactor` registers each running turn: `{ threadId, kind, startedAt, pid?, freeze(), thaw(), checkpointStop() }`. It unregisters the turn when it ends. CLI turns supply the child's pid. Native turns supply a gate in the loop.
- **CPU over the limit**, smoothed, for at least `sustainSeconds`: **freeze** the newest unfrozen CLI or OMP turn by sending SIGSTOP to its process group. Freeze at most one turn per sample, then re-measure. Thaw with SIGCONT, oldest-frozen first, once CPU is below `limit - margin`.
  - Native turns freeze at the next step boundary. `runTurn` (`packages/agent/src/loop.ts`) awaits an injected `pauseGate()` before each model call and tool call.
  - Always leave at least one turn running, so the system cannot freeze itself to a halt.
  - A turn frozen for 10 minutes is converted into a memory-style checkpoint stop, so it doesn't sit forever.
- **RAM over the limit:**
  1. Hold new admissions. This reuses the `turnScheduler.setMemoryPressure` gate, now fed by the settings.
  2. If RAM stays over the limit, **checkpoint-stop** the newest turn: SIGINT, the same path as cancel, so the CLI flushes its transcript. Record `agent.turn_completed` with `stopReason: "paused"`, then set `threads.pausedResume = { reason: "memory", at }`.
  3. Once memory is below `limit - margin`, and the scheduler admits it, continue the turn on the same `providerSessionId` with the continue prompt from §5. Continues start oldest-paused first.
- **The pid group.** Add `"SIGSTOP" | "SIGCONT"` to `ChildHandle.signal` (`packages/providers/src/process.ts:47`). `signalGroup` already sends to `-pid`. Expose `pid` on `ChildHandle`.
  - The CLI's stdin/stdout streams survive a stop.
  - A watchdog in `#runCli` must not count frozen time as idle. Check the `agent.ts` idle and timeout timers, and suspend them while the turn is frozen.
- **Cancel while paused.** `thread.cancel` sends SIGCONT first and then SIGINT. It also clears `pausedResume`.

**Status: Running → Paused.**
- Add the `paused` value to the `threads.status` comment and projection. It needs no migration, because the column is text.
- New durable events in `packages/protocol/src/events.ts`:
  - `turn.paused { threadId, reason: "cpu" | "memory" }` sets the status to `paused`.
  - `turn.resumed { threadId }` sets it back to `running`.
- Apply them in `engine.ts` next to `turn.started` (around line 506). `decide.ts`'s one-turn guard treats `paused` like `running`: a new user message is refused with "Paused for server resources", or queued.
- Add `"paused"` to `ProjectActivityState`, and map the events in `project-activity.ts`.
- **Web:**
  - `SessionStatus` gains `"paused"`. `statusOf` maps both live and stored `paused` to it.
  - `StatusBadge` shows `Paused` with a non-pulsing `text-warning` pause icon (a token).
  - Its tooltip says "Paused: server CPU at limit" or "…memory at limit".
  - The running count in `useWorkspaceSessionStats` excludes paused sessions and shows them as their own count.
  - The chat header in `project-chat.tsx` shows a small "Paused for server resources — resumes automatically" line with a "Resume now" button. That button overrides the governor once.

## 4. Crash failover: no lost context

- **Checkpoint the in-flight text.** In `agent.ts`, the `DeltaCoalescer` wrapper (around line 1755) keeps the turn's streamed text so far. Every 5 s, and on each durable event, it writes `threads.inflight = { turnId, text, thinking?, at }`. This is a new jsonb column with a migration. It is a direct `UPDATE` that bypasses the event log, so it costs one cheap row write.
  - Clear it on `agent.message`, `turn_completed` and `turn_failed`.
- **Recovery** (`restart-recovery.ts` `failInterruptedTurns`): for each interrupted thread,
  1. If `inflight` has text, append it as `agent.message { partial: true }`, so the chat and `rebuild()` keep it. `rebuild()` treats it as normal assistant text.
  2. Close the turn with `agent.turn_completed { stopReason: "interrupted" }` instead of `turn_failed`.
  3. Set `threads.pausedResume = { reason: "restart", at }`. Threads paused at crash time (`status = paused`) keep their pending resume.
- **Auto-continue.** Extend `rearmResumes()` (`agent.ts:1464`), or add a sibling `rearmPausedResumes()`, called at `index.ts:1338`, that queues a continue turn for each `pausedResume`.
  - The turns are **staggered**: through `turnScheduler.acquire` plus at most 2 every 10 s, so a restart doesn't stampede the server it just recovered.
  - CLI turns resume with `--resume <providerSessionId>`. When the transcript is gone, use the existing recap fallback (`agent.ts:1972-2010`). Native turns resume from `rebuild()`.
- **Loop guard.** If the same thread is interrupted by restarts 3 times in 30 min (counter in `pausedResume.attempts`), stop auto-continuing. Leave the thread `idle` with a notice and a manual "Continue" button. A crash loop must not burn tokens forever.

## 5. System rule for long tasks: spec + todo file

**The file.** Each thread gets one: `.agent/progress/<thread-short-id>.md`, inside the session's checkout, next to `.agent/notes`. Use a per-thread path, because `.agent/todo.md` is the tasks-board mirror.
- The format is a `# Spec` section (goal, decisions, files) and a `# Todo` section with `- [ ]` / `- [x]` items.
- Add `.agent/progress/` to the ignores the Git view uses for `.agent` internals, if it has any. Check `agent-notes.ts` for the existing convention.

**The rule.** One fixed block, `LONG_TASK_RULES`, under 1,500 bytes, appended in `harness-instructions.ts` and added to `assembleCliInstructions` and `prompt.ts` `buildPrompt`:
> For a task with more than ~3 steps or likely to outlast one turn: first write the spec and a todo list to the progress file named in <runtime_info>. After finishing each item, tick it (`- [x]`) before starting the next. If the file already exists when you start — after a model change, a pause or a restart — read it first and continue from the first unticked item; don't redo ticked work. Keep it current; it is how the next model picks up.

**The path** goes in `buildRuntimeInfo`, the varying block at the end, as `progress_file: …`, so the fixed rules stay cacheable.

**Reminders that the harness injects:**
- The continue prompt for a pause, a restart or a "Continue" click says: "You were interrupted (reason). Read <progress file> and continue from the first unticked item."
- The handoff brief on a harness or model switch (`agent.ts:1967`) includes the progress file's contents, when it exists, capped at about 4 KB.

**UI (small).** The chat shows a "Progress 3/7" chip, from reading the file on `GET /api/threads/:id/progress`, refreshed on tool-write events to that path. Clicking it opens the file in the existing file viewer.

**Then:** update the snapshot and `agent-context-budget.json`.

## Critical files

- `apps/server/src/resource-sampler.ts`: CPU percent, per-tree figures, faster interval
- `apps/server/src/resource-governor.ts` (new) and its test
- `apps/server/src/turn-scheduler.ts`: pressure gate fed from the settings
- `apps/server/src/agent.ts`: register turns, freeze/thaw/checkpoint-stop, inflight checkpoint, rearm paused resumes, handoff with progress file
- `packages/providers/src/process.ts`: SIGSTOP/SIGCONT, `pid`
- `packages/agent/src/loop.ts`: `pauseGate`
- `apps/server/src/restart-recovery.ts`, `apps/server/src/index.ts`: wiring
- `apps/server/src/engine.ts`, `apps/server/src/decide.ts`, `apps/server/src/project-activity.ts`, `packages/protocol/src/events.ts`: the `paused` status
- `packages/db/src/schema.ts` and a migration: `server_settings`, `threads.inflight`, `threads.paused_resume`
- `packages/protocol/src/server-settings.ts` (new), `apps/server/src/server-settings-routes.ts` (new)
- `packages/protocol/src/harness-instructions.ts`, `apps/server/src/cli-instructions.ts`, `packages/agent/src/prompt.ts`: `LONG_TASK_RULES` and `progress_file`
- Web: `session-sidebar.ts`, `session-card.tsx`, `workspace-sessions.ts`, `project-chat.tsx`, `server-resource-settings.tsx` (new), `workspace-settings-page.tsx`, `settings-nav.tsx`, `workspace-api.ts`
- `documentation/plan/plan6.md` (this plan, with completion notes), plus a section in `README.md` next to the resource-monitoring docs (around line 309)

## Verification

- **Unit (Vitest):**
  - `resource-governor.test.ts`, with a fake clock and readings. It checks:
    - sustained CPU freezes the newest turn, one per sample, and never the last one running;
    - hysteresis thaws turns oldest first;
    - memory triggers a hold, then a checkpoint-stop, then a resume;
    - cancel while frozen sends SIGCONT and then SIGINT;
    - a long freeze is converted into a checkpoint stop.
  - `resource-sampler.test.ts`: CPU percent from fixture `cpu.stat` and `cpu.max` files, and the `/proc/stat` fallback.
  - `restart-recovery.test.ts`: inflight text becomes a partial message, the turn is marked interrupted, a resume is scheduled, and the 3-strike guard holds.
  - `engine` and `project-activity` tests for `turn.paused` / `turn.resumed`. `session-sidebar` tests for the `paused` mapping.
  - `server-settings` schema defaults, plus route tests for 403 and validation.
  - The `cli-instructions` snapshot and the context-budget test both pass after the update.
- **Run one spec at a time** with `pnpm vitest run <path>`, not `pnpm test -- X` (see the memory note), then `pnpm test` and the type check.
- **End to end**, with the headless Chrome CDP flow from memory and `DEV_AUTH_BYPASS`:
  1. Set the CPU limit to 10% and start 2 sessions with `stress`-like shell work. Check that one sidebar tag turns `Paused` within about 35 s and back to `Running` after the work stops. Check the governor's log lines and the `/metrics` gauges.
  2. Start a long Claude Code turn, then `kill -9` the server mid-stream and restart it. The partial text appears in the chat, the session auto-continues on the same session, and the agent reads `.agent/progress/<id>.md` and continues from the first unticked item.
  3. Ask for a multi-step task. Check that the progress file is created and ticked as the work goes, then switch the model mid-task and confirm the new model continues from the list.
- **Finish:** commit on a new branch (`plan-6-resource-limits`), per the branch-per-session workflow.

## Todo

- [x] 1. DB: `server_settings` table, `threads.inflight`, `threads.paused_resume` + migration
- [x] 2. Protocol: `server-settings.ts`, `turn.paused`/`turn.resumed` events, `paused` activity state, `LONG_TASK_RULES` + `progress_file`
- [x] 3. Sampler: CPU percent, cpu.max cores, EWMA, interval switch
- [x] 4. Providers: SIGSTOP/SIGCONT + pid on ChildHandle
- [x] 5. Governor: `resource-governor.ts` + tests
- [x] 6. Engine/decide/project-activity: paused status
- [x] 7. Agent: register turns, freeze/thaw/checkpoint-stop, native pause gate, inflight checkpoint, paused resumes
- [x] 8. Restart recovery: partial text, interrupted, auto-continue, 3-strike guard
- [x] 9. Server routes + wiring in index.ts
- [x] 10. Web: settings page, sidebar Paused badge, chat paused line, progress chip
- [x] 11. Snapshot/budget updates, full test + typecheck, README, commit

## Completion notes (2026-11-29)

All of it landed, with these changes from the plan as written:

- **No `threads.paused_resume` column.** Continues after a memory or CPU stop, or a restart, reuse the existing scheduled-resume path (`threads.scheduled_resume`, `thread.resume_scheduled`). `ScheduledResume` gains `reason` (`limit | memory | cpu | restart`), `attempts` and `firstAttemptAt`. `#resumeDue` waits for `governor.roomToContinue()` for any reason but `limit`, and "Resume now" (`POST /api/projects/:hash/threads/:threadId/resume-now`) bypasses that check once.
- **Two kinds of Paused.**
  - A frozen turn is thread status `paused` (`turn.paused` / `turn.resumed`).
  - A stopped turn waiting to continue is `idle` with a scheduled resume whose reason is not `limit`. The sessions list exposes this as `pausedFor`.
  - The sidebar shows both as Paused. A person's message overtakes a pending continue, as it does a limit resume.
- **Stop reasons.** A turn the governor stopped completes with `stopReason: "paused"`. One cut off by a restart completes with `"interrupted"` instead of failing.
- **Who may edit.** `SERVER_ADMIN_EMAILS` restricts who may change the limits. With it unset, any workspace owner or admin may.
- **New turns wait while anything is paused.** `TurnScheduler.setAdmissionGate` holds them, so they do not overtake paused turns.
- **The progress chip is read-only.** It shows `done/total` and the next step, with the path in its tooltip, and is refreshed when a turn ends. It does not open the file viewer.
- **Verified live** against the dev stack:
  - With 8 busy loops on 16 cores, the CPU meter read 53% while `top` read 51%. The memory meter matched `free`.
  - After a SIGKILL of the API mid-turn, the restart stored the partial text, closed the turn as interrupted, scheduled the continue with the last turn's model, and fired it.
  - The settings page and the sidebar Paused badge were checked with a Playwright spec against a production build.
  - A live Claude Code subscription turn ran alongside a CPU workload using the production sampler, governor and CLI provider. At 41% measured CPU against a 20% limit, the governor froze Claude and Linux reported process state `T`. After the workload stopped and CPU fell below 18%, the governor resumed the same process. Claude then returned its five-hour usage limit, so completion of a model reply remains unverified.
- The CPU and memory resume thresholds have a floor of 1%, matching the scheduler. A margin equal to or greater than the limit previously prevented automatic recovery even at zero usage.
