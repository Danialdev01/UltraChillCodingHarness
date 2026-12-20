# Plan 15 — Faster subagents and commands, and runs that last for hours

Subagents feel slow, and the commands they run take a long time. The question was whether adding a GPU would help. **It would not.** This plan records why, where the time actually goes, and the changes that should make agents and their commands faster.

The second half of this plan, [Long-running runs](#long-running-runs-the-5x), covers why one agent cannot yet work for hours without a person stepping in, and the four changes that should get it there: a Run above turns, a feature list that only the harness changes, runs that survive restarts and limits, and a separate evaluator.

## Verdict on a GPU

**Skip it** for agent speed. A GPU would not speed up either half of a subagent's time:

- **Model time.** Each agent step is a round trip to Anthropic, OpenAI or OpenRouter, and the model runs on the vendor's GPUs. A GPU in the UCCH server does not shorten that.
- **Command time.** `pnpm install`, `tsc`, Oxlint, Vitest, `next build` and git run on the CPU and disk. None of them use a GPU.

A GPU becomes worth having only for:

- Running models locally (Ollama, vLLM) in place of the APIs. A consumer card running an open model is usually slower and weaker than the API, so this is worth it only for privacy or cost reasons.
- Video rendering (the proposed workflow in [AI integration](../ref/ai-integration.md)) and ML projects that a person runs in their own workspace.

[Plan 14](plan14.md)'s personal-device nodes already report GPU metrics. A person who has a GPU can place that kind of work on their own machine, so the hosted server does not need one (see Phase 4).

## What was measured (2026-12-20, this container)


| Reading                                                     | Value                                                                                                  |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| CPU                                                         | 6 cores, no cgroup CPU limit (`cpu.max` = `max`)                                                       |
| Memory                                                      | 11 GiB, 8.1 GiB available                                                                              |
| GPU                                                         | none (no `/dev/nvidia*`)                                                                               |
| Load average (1 / 5 / 15 min)                               | 5.25 / 6.46 / 5.91, so the CPU is close to fully used                                                  |
| Largest CPU user                                            | the UCCH server (`server.mjs`) at about 67% of a core, then the `claude` CLI processes and OMP bridges |
| `pnpm lint` (Oxlint, whole repo)                            | 12 s, passed                                                                                           |
| `pnpm typecheck` (13 packages, `--workspace-concurrency=2`) | 13 s, passed. The `tsc` cache was warm, so a cold run is slower.                                       |
| `vitest run --changed HEAD`                                 | **not measured**: the run was stopped before it finished. This is the first measurement Phase 0 needs. |


Lint and typecheck are cheap when they pass. The time goes elsewhere.

## Where the time goes

1. **Model round trips.** Each step waits on the vendor. More steps per task, or a larger model than the task needs, add up quickly. Choosing a model per subagent is already covered by [plan12](plan12.md) and is not repeated here.
2. **Too much running on 6 cores at once.** The scheduler allows `AGENT_MAX_CONCURRENT_TOTAL` = 5 CLI turns ([config.ts](../../apps/server/src/config.ts)). The default was sized for memory, at about 400 MB per process, not for CPU. The CPU governor from plan6 (`setAdmissionGate` in [turn-scheduler.ts](../../apps/server/src/turn-scheduler.ts)) only holds back new turns. Commands that already-running turns start are never queued. So five sessions that each start a typecheck and a Vitest run share 6 cores, and every run slows down.
3. **The done gate's failure path** ([done-gate.ts](../../apps/server/src/done-gate.ts)). When every check passes, the gate costs one run of each check. When a check fails:
   - If pnpm stopped at the first failing package, the check runs again with `bail=false`.
   - The tree the turn started from is laid out in `.agent/cache/done-gate/` (`read-tree`, `checkout-index --all`, then a setup script that links `node_modules`).
   - The same check runs again in that copy for comparison.
   - All of this can repeat for up to 2 repair rounds, with a budget of up to 1,750 s.
   
     The comparison copies are remembered only per turn (a `WeakMap` keyed by the turn's signal). Two sessions or subagents that start from the same commit each lay out and check the same copy.
4. **Every subagent runs the gate.** A parent that starts three code-editing subagents gets three gate runs plus its own, all on the same tree.
5. **Checks that cover more than the change.** `pnpm typecheck` checks every package, and `pnpm lint` lints the whole repository, whichever files changed.

## Changes, ranked by expected effect


| #   | Change                                                                                                                               | Effect                                                    | Effort |
| --- | ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------- | ------ |
| 1   | Measure first: split each turn's time into model wait, tool commands and the done gate                                               | Shows which of the changes below matter                   | S      |
| 2   | One queue for gate checks across the server, limited to about `cores / 2` at a time and run at lower priority (`nice`/`ionice`)      | Checks stop crowding each other and the API               | M      |
| 3   | Admit new turns by CPU as well as memory: a default concurrency based on core count, with the CPU governor's hold-back on by default | Fewer turns sharing a full CPU                            | S      |
| 4   | Keep comparison results on disk, keyed by base commit and check command, and share them across turns and sessions                    | The failure path costs one check run, not one per turn    | M      |
| 5   | Gate a subagent's edits once, in the parent, rather than in every subagent                                                           | Up to N times fewer gate runs per task                    | M      |
| 6   | Scope checks to the change: typecheck only the affected packages (`pnpm --filter "...[{base}]"`), lint only the changed files        | Faster on a large monorepo                                | S      |
| 7   | More cores (8 to 16) and NVMe disk for the hosted server                                                                             | Every build, test and install gets faster                 | Ops    |
| 8   | Place GPU work (local models, video) on a personal-device node that has a GPU                                                        | Lets a person use their own GPU without one on the server | M      |


## Implementation checklist

### Phase 0: measure (do first)

- [x] Record each turn's time in model waits, in tool commands and in the done gate. Record the done gate's time per check, and for both runs (now and the comparison copy). Store these as turn events beside plan12's metrics.
- [x] Record the CPU load when a turn is admitted and when a gate check starts.
- [ ] Measure a cold and a warm `vitest run --changed` on this repository, with a clean environment (`env -i PATH="$PATH" HOME="$HOME" LANG=C.UTF-8`), while the server is otherwise idle.
- [x] Add these figures to Settings → Admin → Servers and to the live-metrics JSON (`documentation/metrics.md`).
- [ ] Gather a week of real sessions, then decide which of Phases 1 to 3 go first.

### Phase 1: stop crowding the CPU

- [x] Add a server-wide semaphore for done-gate checks (`GATE_MAX_PARALLEL`, default `max(1, floor(cores / 2))`). Show a waiting check in the turn's progress as "checks queued (n ahead)".
- [x] Run gate checks and comparison-copy setup through `nice -n 10` and `ionice -c 3` where they are available, on main and on headless nodes alike.
- [x] Derive the default `AGENT_MAX_CONCURRENT_TOTAL` from both memory and cores, roughly `min(memory budget, cores - 1)`, and update the comment in `config.ts`. An explicit setting still wins.
- [x] Turn the CPU governor's admission gate on by default, holding new turns at a sustained 85% CPU. Show the wait reason `cpu` in the thread, as `memory` is shown today.
- [x] Tests: semaphore ordering and cancellation, check-queue position in progress events, and the derived defaults in `config.test.ts`.

### Phase 2: a cheaper done gate

- [x] Save comparison outcomes on disk under `.agent/cache/done-gate/results/`, keyed by `(base commit, shadow tree, check command, cwd, everyPackage, paths if {base})`, with a size cap and a 24 h expiry. Keep the per-turn map as a first layer.
- [x] When a second turn needs the same comparison copy while the first is still building it, have it wait for that build instead of making another.
- [x] Give subagent turns a parent-gated mode. A subagent that edits code skips the gate and reports its paths, and the parent's gate covers the union of those paths. Subagents running alone (no parent turn running) keep their own gate.
- [x] Add optional placeholders `{changed}` (changed files) and `{changedPackages}` (pnpm filter) for check commands. Then use them in this repository's `.agent/commands.json`:
  - Lint: `oxlint {changed}`, falling back to `pnpm lint` when the lint config itself changed.
  - Typecheck: `pnpm -r --filter "...[{base}]" typecheck`.
- [x] Skip the gate's second run (`bail=false`) when the failing package is one the turn changed, because its errors are then attributable without it.
- [x] Tests in `done-gate.test.ts`: result-cache hit and miss, waiting on a copy another turn is building, parent-gated subagents, and placeholder expansion with paths that contain spaces.

### Phase 3: hardware and placement (ops)

- [ ] Size the hosted server at 8 to 16 cores and NVMe storage before adding more people. Re-measure Phase 0 afterwards.
- [ ] Keep `pnpm` store and `node_modules` on the fastest disk. Check that the comparison copies link `node_modules` rather than copy them (the setup script does today; keep it that way).
- [ ] Document recommended sizing in `documentation/native.md` / `nodes.md`: cores matter for agents, a GPU does not.

### Phase 4: GPU work on personal devices (optional, later)

- [ ] Let a project mark commands or a run button as `"gpu": true`, so they are placed on a personal-device node that reports a GPU (plan 14 metrics).
- [ ] Allow a local-model provider (Ollama or an OpenAI-compatible endpoint) on such a node for people who want local inference. It stays an opt-in provider and is never the default for subagents.

## Long-running runs (the 5x)

### The problem, measured

The Plan 14 session of 2026-12-20 (`1e3faff0`, exported to `.agent/session/attachments/b7f1e3c3/`) had 27 checklist items and 7 subagents. It needed a person about every 35 minutes. Nothing in it was limited by the model. Each stop was caused by the harness:


| Cause                                           | What happened                                                                                                       | Fixed by        |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | --------------- |
| Usage limit, no other account                   | Turns 4–9 each failed within about 10 s with "try again at 6:00 AM" until the person switched to Claude by hand     | L3b             |
| Server restarts (3)                             | 4 subagents marked failed with "Interrupted by server restart; not automatically restarted", and one answer cut off | L3a, L3d        |
| CPU freezes (36, about 81 min)                  | Turns frozen for up to 9 min; 6 of 7 subagents queued                                                               | Phases 1–2, L3c |
| Done gate on the whole tree                     | `--changed HEAD` with 76 dirty files ran 5,283 tests; the agent was sent to fix an unrelated test                   | Phase 2, L5d    |
| Items marked `[~] skipped`                      | The agent cleared the gate's open-items check by skipping Windows, GPU and signing items                            | L2              |
| The turn ended with "I'll resume automatically" | Correct, but nothing showed that a run was still in progress                                                        | L1              |


Anthropic's published harnesses keep one agent working for **3 h 50 min to 6 h** on a single goal ([harness design](https://anthropic.com/engineering/harness-design-long-running-apps)). They use the same ingredients each time:

- A long-lived goal kept outside the context window.
- A feature list the agent may not rewrite.
- A fresh session per unit of work that starts by reading its state.
- A skeptical evaluator that is not the agent that wrote the code.

**Target:** a 5x longer autonomous span, from about 35 min to about 3 h, measured as described under [Verification](#verification).

### L1. A Run above turns

**What.** A *Run* is a goal with a budget that outlives any single turn, CLI session or server process. Today the unit of work is the turn, and a turn ends when the model says it is done. With a Run, the server decides whether to start another session. It does so while features remain open, no question is waiting for the person, the budget is not spent, and the last sessions made progress.

**Storage.** Add migration `0093_runs.sql` with a `runs` table, projected from events like every other table:


| Column                                                | Meaning                                                                                        |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `id`, `thread_id`, `project_id`, `created_by_user_id` | The owner thread is the session the person started the run from                                |
| `goal`                                                | The person's words, unchanged                                                                  |
| `status`                                              | `planning`, `running`, `waiting`, `paused`, `done`, `failed`, `stopped`                        |
| `wait_reason`, `resume_at`                            | `question`, `limit`, `cpu`, `restart`, `budget`, `no_progress`, `needs_person`                 |
| `budget` (jsonb)                                      | `{ maxHours, maxUsd, maxSessions }`. Defaults are 4 h, the project's spend cap and 40 sessions |
| `spent` (jsonb)                                       | Wall time, cost and sessions so far, updated at each `run.session_ended`                       |
| `session_index`, `last_progress_at`, `context_policy` | See below                                                                                      |


New events in `@ucch/protocol`:

- `run.started`
- `run.session_started { index, turnId }`
- `run.session_ended { index, outcome, featuresPassed, checkpoint }`
- `run.waiting { reason, resumeAt? }`
- `run.resumed`
- `run.finished { status, summary }`

They go into the owner thread's stream, so they replay, export and appear in the transcript like the rest.

**The outer loop.** A `RunDriver` (`apps/server/src/runs/driver.ts`) listens for the owner thread's turn end, the same point the done gate already hooks into. It then decides, in this order:

1. If the person pressed stop, or a question or decision card is open, the run waits for the person.
2. If the budget is spent, the run waits with reason `budget` and posts one card offering to extend it.
3. If every feature passes and the end-of-run evaluation (L5) passes, the run finishes as `done`.
4. If a usage limit is open with no account to move to, the run waits until `resumesAt` (L3b).
5. If the last 2 sessions flipped no feature to passing and left the diff unchanged, the run waits with reason `no_progress`. This guards against loops that spend without moving.
6. Otherwise it starts the next session.

Starting a session reuses the restart machinery that already exists: `scheduleContinue` gains a reason `run` beside `cpu | memory | restart` ([agent.ts:1939](../../apps/server/src/agent.ts:1939)), and the resume is armed with `#armResume` ([agent.ts:2639](../../apps/server/src/agent.ts:2639)). Because `rearmResumes` ([agent.ts:2656](../../apps/server/src/agent.ts:2656)) re-arms pending resumes at boot, a run whose next session was scheduled survives a restart with no extra code.

**Idempotent sessions.** Append `run.session_started` in the same transaction that queues the turn. At boot, a session that started but never ended is continued by restart recovery ([restart-recovery.ts](../../apps/server/src/restart-recovery.ts)) under the same index. A new index is never opened for it, so a crash cannot start a second copy of the same work. This is the core idea of durable execution: record each step, and after a crash continue from the first step that did not finish ([DBOS](https://docs.dbos.dev/ai/ai-quickstart)).

**Why not adopt DBOS, Temporal or Inngest.** They replay deterministic workflow code, while a UCCH step is a whole agent session that is never deterministic. DBOS does not support streaming inside a workflow. All three also add a second log beside the event store, and DBOS's queue polling would compete with the API for the 20-connection pool. The event store already provides an ordered per-stream log, an advisory lock per stream, and projections. UCCH borrows the pattern, not the library.

**Fresh context or compaction.** Anthropic found compaction alone "isn't sufficient" on older models, which needed resets. Opus 4.5 and later work well with compaction ([effective harnesses](https://anthropic.com/engineering/effective-harnesses-for-long-running-agents), [context engineering](https://anthropic.com/research/effective-context-engineering-for-ai-agents)). `context_policy` therefore takes three values:

- `compact`: keep the CLI session and let it compact at the threshold.
- `reset`: start a new CLI session each time, with the handoff brief that model changes already write.
- `auto` (default): keep the session until it reaches half the compaction threshold, then reset at the next session boundary. Resetting between features costs less than compacting in the middle of one.

**The session start routine.** Each session's first message is generated by the harness, not left to `.agent/index.md`:

1. State the goal and the run's budget left.
2. Point to the feature list (L2), the progress file and `git log --oneline -20`.
3. Run the project's smoke command, a `.agent/commands.json` entry with `"smoke": true`. If it fails, fixing it comes first.
4. Name the highest-priority open feature and ask for that one only. Anthropic reports that doing one feature per session is what keeps an agent from declaring the whole job done early.

**Checkpoints without commits.** UCCH never commits for the person. Anthropic's harness commits after every session; UCCH writes the work tree to a hidden ref instead: `git stash create`, then `git update-ref refs/ucch/runs/<runId>/<index> <sha>`. The branch, index and work tree are untouched. Each session's end records its checkpoint, so the person can diff or roll back to any session from the Git view. Hidden refs are pruned when the run is deleted, or 30 days after it ends.

**Interface.**

- A "Keep going until done" toggle in the composer, or `/run <goal>`, starts a run. A Tasks board card can start one with its description as the goal.
- A run card in the composer column, beside the planning, pause and progress cards, shows:
  - the goal and features passed out of the total;
  - time and cost against the budget;
  - the current state and wait reason, with the resume time;
  - Pause, Stop and Extend budget.
- Runs are opt-in. An ordinary message behaves as it does today.

### L2. A feature list only the harness changes

**What.** A run's progress is measured against a list of features with acceptance steps. The agent can read the list and propose changes, but only the harness and the evaluator (L5) can mark a feature passing. Anthropic's harness keeps a JSON list of more than 200 features where only `passes` may change, with the rule "It is unacceptable to remove or edit tests". This is what stops an agent from counting a job as finished early. The `[~] skipped` items in the Plan 14 session are the same failure in another form.

**Source of truth.** The `run_features` table is the source of truth (migration 0092, keyed by `(run_id, feature_id)`). The harness writes a read-only rendering to `.agent/runs/<runId>/features.json` after every change, because agents read files more reliably than they call tools. If a session edits that file, the harness restores it at turn end and adds a note to the turn: "features.json is written by the harness; use run\_feature\_\* tools."

```jsonc
{
  "id": "f-012",
  "title": "Desktop sign-in pairs a device",
  "category": "ui",               // ui | api | infra | docs | platform
  "priority": 2,
  "steps": ["Open /pair?device=abc", "Sign in", "See the device under Settings → Account"],
  "acceptance": {
    "commands": ["pnpm exec vitest run apps/server/src/nodes/device-routes.test.ts"],
    "browser": true                // the evaluator must check it in a browser
  },
  "requires": [],                  // capabilities: "windows", "gpu", "signing", "docker"
  "status": "open",                // open | in_progress | submitted | passing | failing | needs_person
  "attempts": 0,
  "evidence": null,                // set by the evaluator: { by, at, checkpoint, verdictId }
  "notes": []
}
```

**Creating the list.** The first session of a run is a planning session. The planner expands the goal into features with steps and acceptance, and calls `run_features_propose`. The person sees the list as a diff card and approves or edits it. A run may skip approval, but this is off by default. The list can also be imported:

- from a plan's `- [ ]` checklist, for example `documentation/plan/plan14.md`;
- from cards on the Tasks board.

**Tools** (a new `runs` group in [registry.ts](../../packages/agent/src/registry.ts), deferred like the others, and exposed to Claude and Codex through the existing MCP bridge):


| Tool                                   | Effect                                                                                                       |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `run_status`                           | The goal, budget left, and features by status                                                                |
| `run_feature_claim(id)`                | `in_progress`. Records the checkpoint the work starts from, used by the evaluator's diff                     |
| `run_feature_submit(id, summary)`      | `submitted`. Queues the evaluator (L5)                                                                       |
| `run_feature_note(id, text)`           | Adds a note; never changes status                                                                            |
| `run_feature_block(id, reason, needs)` | `needs_person`, with what is missing                                                                         |
| `run_features_propose(changes)`        | Adds, edits or removes features. Edits to steps or acceptance, and every removal, need the person's approval |


No tool sets `passing`.

**What can't be verified here.** A feature whose `requires` names a capability that no node of the project has goes to `needs_person` without being attempted. Plan 14's device nodes report their capabilities. The harness collects every `needs_person` item into **one** card, shown when only such items remain, never one card per item.

**The done gate.** For a thread that belongs to a run, `openItems` ([done-gate.ts:109](../../apps/server/src/done-gate.ts:109)) is replaced by the run's features that are not passing. In progress files, `[~] skipped` counts as open in run threads and as settled elsewhere, as it does today. Outside runs the gate reports how many items were skipped, so the person can see them.

### L3. Runs that survive restarts, limits and CPU pressure

**L3a. Resume subagents after a restart.** Today `recover()` ([agent-messaging.ts:206](../../apps/server/src/agent-messaging.ts:206)) gives every running background subagent `agent.subagent_finished` with status `failed`. Instead:

1. Add `attempts` and `resumed_at` to `agent_runs`.
2. Pass background runs that are still running through the same policy as main sessions: `MAX_RESTART_CONTINUES` = 3 within `RESTART_WINDOW_MS` ([restart-recovery.ts](../../apps/server/src/restart-recovery.ts)). Continue each one with `scheduleContinue(childThreadId, "restart")`.
3. The child keeps its CLI session id, so Claude's `--resume` or Codex's `resume` restores its context. Its prompt points it to its own progress file, `.agent/progress/<childId>.md`.
4. The parent receives `agent.subagent_resumed` instead of a failure. A child is reported failed only after the attempt cap, as main sessions already are.
5. A foreground subagent is resumed when its parent turn resumes, because the parent's tool call is what restarts it.

The handoff code that already recreates subagents on a provider change (`subagentsToRecreate` in [handoff-subagents.ts](../../apps/server/src/handoff-subagents.ts)) covers the same ground, and should share its "which children were still running" query with this change.

**L3b. Wait for limits instead of retrying into them.**

1. `#handOffOnLimit` returns early for subagents (`if (!row || row.parentThreadId) return;` at [agent.ts:2523](../../apps/server/src/agent.ts:2523)). Give subagents the same chain: the person's other account of that provider, then the workspace fallback. A subagent never shows its own card. When the chain is exhausted, it reports to its parent's run.
2. When no account is left, append `run.waiting { reason: "limit", resumeAt: resetsAt }`, and pause message delivery for the thread with the existing `AgentMessaging.pause` ([agent-messaging.ts:165](../../apps/server/src/agent-messaging.ts:165)). Arm the resume at `resetsAt` plus up to 60 s of random delay, so many runs don't all start at once.
3. Before `deliver` starts a turn for incoming messages, check `limitStillOpen` on the target thread. If the limit is still open, keep the messages queued.
4. The single card offers the switch to another provider at once, for example Codex to Claude, rather than after six failures.

In the Plan 14 session this would have saved six failed turns and a manual switch, and the run would have resumed by itself at 06:00.

**L3c. CPU freezes pause; they do not end the run.** The governor stops a turn frozen for 10 minutes ([resource-governor.ts:207](../../apps/server/src/resource-governor.ts:207)). For a freeze caused by CPU, end it with `scheduleContinue(threadId, "cpu")` and `run.waiting { reason: "cpu" }`, not as a failure. Memory keeps its hard stop. Phase 1's CPU-aware admission makes these freezes rare. This change makes the ones left harmless.

**L3d. Restart cleanly, and record why.**

- On SIGTERM, stop admitting turns and give running turns up to 20 s to reach a tool boundary. Then append `run.waiting { reason: "restart" }` for every running run.
- At boot, record why the previous process exited in a `server.booted` event:
  - the exit code or signal;
  - the cgroup's `memory.events` `oom_kill` count, compared with the last boot.

  None of the three restarts in the Plan 14 session could be explained afterwards.

**L3e. A test that kills the server mid-run.** Add `apps/server/src/runs/chaos.test.ts`. It uses the fake harness from the turn tests, a run of 3 features and a real Postgres. It closes the server and boots a new one on the same database at random points:

- in the middle of a turn;
- in the middle of a done-gate check;
- while a subagent runs;
- between two sessions;
- while waiting for a limit.

It asserts that:

- the run finishes;
- no session index starts twice;
- no passing feature goes back to open;
- every subagent finishes with a result rather than "interrupted".

It runs in CI with 20 seeds. A nightly job repeats it with a real small model on a toy repository, to measure autonomous span.

### L5. A separate evaluator

**What.** A feature becomes passing only when an evaluator says so. The evaluator is a separate agent session with its own context that did not write the code. Anthropic's harness uses a skeptical evaluator with Playwright and hard per-criterion thresholds, and keeps an end-of-run evaluation even on models that no longer need sprints. Research agrees on two points ([arXiv 2607.25152](https://arxiv.org/pdf/2607.25152), [Agent-as-a-Judge](https://arxiv.org/html/2410.10934v2), [arXiv 2609.02246](https://arxiv.org/pdf/2609.02246)):

- A model grading its own work is biased toward passing it.
- LLM judges reward tidy code and miss defects that only show up at runtime.

So the evaluator's verdict must rest on evidence from things it actually ran.

**L5a. The evaluator session.** A child thread of kind `evaluator` is started by the RunDriver, not by the agent, when a feature is submitted. It is:

- **Read-only on code.** Claude runs in `plan` permission mode with Edit and Write disallowed; Codex runs with `--sandbox read-only`. Shell is allowed so it can run tests, but not to edit files.
- **Equipped with the browser tools** (`browser_open`, `browser_act`, `browser_snapshot`, `browser_screenshot`, `browser_record`) against the project's preview, for features with `acceptance.browser`.
- **From another model family where possible:** Codex evaluates Claude's work and the other way round. A study across vendors found no measurable same-family bias ([arXiv 2608.21747](https://arxiv.org/pdf/2608.21747)), so this is a preference, not a rule. Without a second provider, the same model is used with a fresh context.
- **Given:** the feature entry, the diff from its claim checkpoint to now, its contract (L5c), and the run's smoke command.

**L5b. A structured verdict, grounded in evidence.** The evaluator ends by calling `run_feature_verdict`:

```jsonc
{
  "featureId": "f-012",
  "verdict": "fail",
  "criteria": [
    { "name": "functionality", "score": 2, "threshold": 4, "evidence": ["out_7f3a…", ".agent/session/shots/pair-2.png"] },
    { "name": "no regressions", "score": 5, "threshold": 4, "evidence": ["out_91c2…"] }
  ],
  "repro": "After sign-in the device list is empty until reload."
}
```

- A criterion below its threshold fails the feature.
- The harness **rejects a pass verdict whose evidence does not resolve** to a captured command output (Plan 12's `out_…` ids, with exit code 0) or to a screenshot or recording from this session.
- A fail goes back to the generator as the next session's first message, repro included. The feature's `attempts` goes up.
- After 3 failed attempts the feature goes to `needs_person`, so the run does not loop on it.

Verdicts are stored as `agentDeliberations` rows of a new kind, `evaluation`, beside `peer_review` and `council` ([schema.ts:1933](../../packages/db/src/schema.ts:1933)). The transcript already knows how to show those.

**L5c. Contracts before work (optional per feature).** For features in the `ui` and `api` categories, the generator writes `.agent/runs/<runId>/contracts/<featureId>.md` after claiming the feature. The contract says what done looks like and how to test it. The evaluator approves or amends it once, before any code is written. This is the "sprint contract" from Anthropic's harness. Agreeing on the test before the work removes most later arguments about whether something is done. Small features skip it.

**L5d. Cheap checks first, scoped to the change.** The evaluator runs only after the done gate passes, because a failing typecheck needs no model to judge it. The gate itself:

- Compares against the turn's starting checkpoint, not `HEAD`. In the Plan 14 session `--changed HEAD` meant 76 dirty files and 5,283 tests.
- Uses Phase 2's `{changed}` and `{changedPackages}` placeholders.
- Reports failures that already failed at the checkpoint, or that sit only in files the turn did not touch, as information, not as work to fix. The browser recording test the agent was sent to fix at 02:06 was one of these.

**When it runs.**

- Per feature, for `ui` features and those with `acceptance.browser`.
- Otherwise in one batch at the end of the run, with one end-of-run pass over every feature that checks for regressions.
- Per-run setting: `evaluate: "per_feature" | "end" | "both"`.

Evaluator cost counts against the run's budget.

### Implementation checklist (long-running runs)

#### Phase 5: durable runs first (L3, no new concepts)

- [x] L3a: resume background subagents after a restart. Add `attempts` and `resumed_at` to `agent_runs`, use the restart-continue cap, and add a new `agent.subagent_resumed` event. Tests in `agent-messaging.test.ts` and `restart-recovery.test.ts`.
- [x] L3b: give subagents the limit hand-off chain; pause message delivery while a limit is open; arm the resume at `resetsAt` with random delay; one card that offers another provider. Tests in `handoff-subagents.test.ts`.
- [x] L3c: end CPU-frozen turns with `scheduleContinue(…, "cpu")`, not a failure. Test in `resource-governor.test.ts`.
- [x] L3d: drain on SIGTERM; add a `server.booted` event with the exit reason and the OOM count. (`boot-record.ts` writes the exit marker and logs `server.booted` as a structured log line, not a domain event; `AgentTurnReactor.drain` is tested in `agent.test.ts`.)

#### Phase 6: the Run and its feature list (L1, L2)

- [x] Migration `0093_runs.sql`: `runs`, `run_features`; projections and protocol events. (0092 was taken by `agent_run_resume`.) Events and commands are in `packages/protocol/src/runs.ts`, `events.ts` and `commands.ts`; the projection is `apps/server/src/runs/projection.ts`. Two commands beyond start/pause/resume/stop/extend: `run.features_decide` approves or declines a proposal, and `run.feature_settle` lets the person resolve a `needs_person` feature.
- [x] `RunDriver` with the decision order above, the `run` continue reason, the no-progress guard, budgets, and the hidden-ref checkpoints (`apps/server/src/runs/driver.ts`, `checkpoint.ts`). Notes:
  - The evaluation is the pluggable `RunEvaluator` (`runs/evaluator.ts`). Until Phase 7, `HarnessEvaluator` runs a feature's `acceptance.commands` through the done gate's queue. A feature with `acceptance.browser` or no commands stays `submitted` until the Phase 7 evaluator decides it.
  - Wall time is the sum of session times.
  - `maxUsd` defaults to none, because there is no project spend cap yet; spend is summed from `agent.turn_completed` costs.
  - `git stash create` leaves untracked files out of the checkpoint, so the no-progress guard compares a tree fingerprint written through a temporary index, which includes them.
  - Refs of runs ended 30 days ago are pruned by a daily sweep, and refs of deleted threads with it. The sweep only visits projects that still have runs.
- [x] The session start routine, the `"smoke": true` command flag, and the `context_policy` setting (`runs/session-start.ts`). `auto` clears the context when the last turn's reading is past half of the force-compaction ratio.
- [x] The `runs` tool group; rendering and restoring `features.json`; planner proposal, with import from plan checklists and the Tasks board. The tools are native in `packages/agent/src/tools/runs.ts` and reach Claude Code and Codex through the bridge (`UCCH_BRIDGE_RUNS`). They are offered only in a run's thread. `run_feature_submit` waits up to 60 s for the harness's verdict. No tool can set `passing`. Capabilities: `windows`, `gpu` and `signing` count as missing unless a node of the project reports them.
- [x] Gate: run features replace `openItems`; `[~] skipped` is open in run threads. The run items are the features this session claimed and has not submitted, not every non-passing feature, so that the gate does not push a session onto other features (one feature a session). Outside runs, the gate reports how many items are skipped.
- [x] Web: the composer toggle, `/run`, the run card, the approval diff card, and the single `needs_person` card. The run is folded on the client from the thread's events (`apps/web/src/lib/run-state.ts`, mirroring `runs/projection.ts`; correct under newest-first backfill). "Keep going until done" is in the composer's + menu with a chip, and it and `/run <goal>` dispatch `run.start`. The cards are in `components/run-card.tsx`, in the composer column. Run events the transcript would otherwise drop show as one-line rules (`ChatMessage.runNote`). Limits: a run whose `run.started` has left the 1,000-event window is drawn with its goal unknown and marked "earlier history not loaded", because there is no run snapshot route. The approval card approves or declines as proposed and does not edit `changes`. Not yet checked in a browser.
- [x] L3e: `runs/chaos.test.ts` in CI with 20 seeds. It runs on PGlite, or on `UCCH_TEST_DATABASE_URL`; `UCCH_CHAOS_SEEDS` and `UCCH_CHAOS_SEED` change the seeds. The kill points are mid-turn, mid-evaluation (the harness's acceptance check, the run's gate), between sessions, and during a limit's wait, plus random kills. Not covered: a background subagent across the kill. Its resume is tested in `agent-messaging.test.ts` and `restart-recovery.test.ts`, but the fake CLI does not stand up the subagent runner, so "every subagent finishes with a result" is not asserted here.

#### Phase 7: the evaluator (L5)

- [x] Evaluator child threads: read-only sandbox per harness, browser tools, a cross-family preference. `AgentEvaluator` (`runs/agent-evaluator.ts`) wraps `HarnessEvaluator`: the acceptance commands run first, and a failing one fails the feature with no model asked (L5d). Then the RunDriver starts a managed child of the run's thread (`SubagentRunner.startManaged` with `evaluator: true`), recorded as a deliberation of kind `evaluation`. Notes:
  - When: under `end` (the default), on submission for `ui` features and those with `acceptance.browser`, and one end-of-run batch over every feature; `per_feature`, every feature on submission and no agent at the end; `both`, both. A feature the harness cannot decide (no command) is always judged on submission.
  - Read-only: the thread is `readOnly` but not sealed. Claude Code runs as a plan draft does, in `default` permission mode with Edit, Write and NotebookEdit disallowed (`CLAUDE_PLAN_HELD_BACK`), not in the CLI's own `plan` mode, which would stop for ExitPlanMode; Codex runs with `--sandbox read-only`. Its shell commands are allowed without asking (`allowAllFor`), so on Claude Code a shell command could still write; Codex's sandbox prevents it. A native (OpenRouter) evaluator gets the `readonly` preset, with no shell; it gathers evidence with `run_evidence_command`.
  - The browser tools and the preview only when the feature has `acceptance.browser` (`RunDriver.evaluatorSession`).
  - Model: `pickModels` as for a reviewer, so another vendor's model when the person has that provider ready, else the generator's own model with a fresh context.
  - Given: the feature entry, `git diff` from its claim checkpoint to now plus untracked files, its contract, the smoke command, and the harness's acceptance runs as citable `out_…` ids.
  - One nudge when it ends without a verdict; then the feature stays `submitted` (verdict `none`), and is not asked again until it is submitted again or the server restarts.
  - Cost: `agent.evaluation_recorded.costUsd` is added to `runs.spent.costUsd` by the projection, so the budget check sees it.
- [x] `run_feature_verdict` with evidence that must resolve, thresholds, the 3-attempt cap, and `agentDeliberations` kind `evaluation` (`runs/verdict.ts`). Scores are 0–5, and a threshold under 3 is raised to 3. A criterion below its threshold fails the feature, even when the verdict says pass. A pass must cite, for every criterion, an `out_…` id of this evaluator's session that exited 0, or a file under `.agent/session/{shots,videos,motion,designs}/` written since the evaluation began; anything else is refused back to the evaluator so it can gather evidence. Plan 12's captured outputs record no exit code, so the evaluator runs commands through a second evaluator-only tool, `run_evidence_command`, which runs them in the check queue and stores the output with its exit code (migration `0094_evaluator.sql`: `tool_outputs.exit_code`). Both tools are offered only in evaluator sessions (native `RegistryOptions.evaluator`, bridge `UCCH_BRIDGE_EVALUATOR`). A fail goes back as the next session's first message with the repro; after 3 failed attempts the feature goes to `needs_person`. `kind` is plain text, so `evaluation` needed no migration of its own. Events: `agent.evaluation_started`, `agent.evaluation_recorded` (one per feature, with `final` on the last), `agent.evaluation_overridden`.
- [x] Contracts for `ui` and `api` features. Small ones skip it: a single step, at most one acceptance command, and no browser check (`needsContract`). The claim's answer and the session start message tell the generator to write `.agent/runs/<runId>/contracts/<featureId>.md` and call the new `run_feature_contract`, which waits for a short evaluator pass that approves it or answers with an amended contract in a `ucch-contract` block. The harness writes the amended version, since the evaluator writes nothing, and an evaluator note marks it agreed, so it is reviewed once. Nothing yet refuses a submit when the contract was never written.
- [x] Gate compared against the turn's start checkpoint, with failures outside the change reported as information.
- [x] Record every time the person overrides a verdict, to tune the evaluator prompt and its thresholds. A `run.feature_settle` that goes against the evaluator's last verdict on that feature (passing what it failed, or reopening what it passed) appends `agent.evaluation_overridden` and is kept on the evaluation's row under `result.overrides[featureId]`. The **False passes** metric below counts the overrides with `verdict: "pass"`: `select count(*) from agent_deliberations, jsonb_each(result->'overrides') o where kind = 'evaluation' and o.value->>'verdict' = 'pass'`. Not shown in Settings → Admin yet.

#### Phase 8: measure the 5x

- [ ] Nightly real-model run on a toy repository with 10–15 features, recording the metrics below.
- [ ] Repeat the Plan 14 checklist as a run once Phases 5–7 land, and compare with the 2026-12-20 session.

## Not doing

- **A GPU on the hosted server.** It does not shorten model waits or JS tooling, and costs much more than extra cores.
- **Turning the done gate off.** It catches real errors before a turn ends. This plan makes it cheaper rather than removing it. A person can still turn it off per project in Manage → Preferences.
- **Smaller models for every subagent.** Choosing a model per subagent is covered by plan12.
- **A workflow engine (DBOS, Temporal, Inngest) for runs.** See L1: the event store already gives durable steps, and agent sessions are not deterministic enough to replay.
- **Committing on the person's branch after each session.** Checkpoints go to hidden refs; the person still commits from the Git view.
- **Runs as the default for every message.** Runs are opt-in, because they spend without asking.

## Verification

- Phase 0 numbers before and after each phase: median and p90 turn duration, gate time per turn, time checks spend queued, and load average.
- Gate first-pass rate (from plan13) must not drop. A cheaper gate that misses errors is a regression.
- Run five sessions at once on this repository, each editing code, and compare total wall-clock time and the server's API latency with the semaphore on and off.

For long-running runs, recorded per run and shown in Settings → Admin → Servers:


| Metric                         | Definition                                                                                                                   | Baseline (2026-12-20) | Target                  |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- | --------------------- | ----------------------- |
| **Autonomous span**            | Median wall time from the person's message to the next point where they had to act: a card, a manual switch, a retry, a stop | about 35 min          | about 3 h               |
| **Features per intervention**  | Features flipped to passing, divided by the person's actions during the run                                                  | not recorded          | 5 or more               |
| **Wasted turns**               | Turns that failed on a limit already known to be open                                                                        | 6 in one session      | 0                       |
| **Subagents lost to restarts** | Children that finish "interrupted"                                                                                           | 4 in one session      | 0 below the attempt cap |
| **False passes**               | Features the evaluator passed that the person later reopened                                                                 | —                     | under 5%                |


A false-pass rate that goes up while the span grows is a regression, not a win.

## Risks

- **A narrower check misses an error** that only a full run would find. For example, a type change in a shared package breaks a dependent package. Mitigation: `...[{base}]` includes dependents, and a full run happens when config or lockfiles change.
- **A shared comparison result becomes stale** when the base tree had uncommitted work. Mitigation: the shadow tree hash is part of the key.
- **Parent-gated subagents** leave a subagent's own mistakes to be fixed by the parent. Mitigation: the report names which subagent's paths each error is in.
- **A run spends with nobody watching.** Mitigation: opt-in only, a budget in hours, dollars and sessions, the no-progress guard after 2 sessions, the run card always visible, and Stop takes effect at the next tool boundary.
- **The agent games the feature list.** It might edit `features.json`, weaken a test, or narrow a contract. Mitigation: the file is restored at turn end; steps and acceptance change only with the person's approval; the evaluator sees the whole diff, tests included.
- **The evaluator is too lenient or too strict.** Mitigation: pass verdicts must cite evidence that resolves; the 3-attempt cap; every override by the person is recorded and used to tune its prompt and thresholds.
- **A resumed subagent repeats a side effect**, such as a second migration or a duplicate message. Mitigation: it resumes its own CLI session and progress file; message ids are idempotent; the chaos test checks for duplicates.
- **Hidden refs pile up.** Mitigation: pruned with the run, or 30 days after it ends.

## Sources

- [Effective harnesses for long-running agents](https://anthropic.com/engineering/effective-harnesses-for-long-running-agents) (Anthropic): initializer and coding agents, the JSON feature list, one feature per session, the start routine.
- [Harness design for long-running apps](https://anthropic.com/engineering/harness-design-long-running-apps) (Anthropic): planner, generator and evaluator; sprint contracts; runs of 6 h and 3 h 50 min.
- [Effective context engineering for AI agents](https://anthropic.com/research/effective-context-engineering-for-ai-agents) and [context management](https://www.anthropic.com/news/context-management) (Anthropic): compaction, resets, memory.
- [DBOS AI quickstart](https://docs.dbos.dev/ai/ai-quickstart) and [durable execution for AI agents compared](https://hackernoon.com/durable-execution-for-ai-agents-langgraph-dbos-inngest-and-temporal-compared): checkpoint per step, resume from the first incomplete one.
- Evaluator research: [self-evaluation bias in agent loops (arXiv 2607.25152)](https://arxiv.org/pdf/2607.25152), [Agent-as-a-Judge (arXiv 2410.10934)](https://arxiv.org/html/2410.10934v2), [LLM-as-a-Judge is not an oracle (arXiv 2609.02246)](https://arxiv.org/pdf/2609.02246), [architecture as capability equalizer (arXiv 2608.21747)](https://arxiv.org/pdf/2608.21747).
- [METR: measuring AI ability to complete long tasks](https://metr.org/blog/2025-03-19-measuring-ai-ability-to-complete-long-tasks/).
