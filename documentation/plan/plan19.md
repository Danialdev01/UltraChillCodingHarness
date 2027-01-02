# Plan 19 — An agent starts within 2 seconds

A message should reach a running agent within 2 seconds of being sent. It took about 5 in a new session. This plan combines two separate reviews, one by Claude Opus 5.6 and one by GPT-6.3 Astra, with a benchmark of the wait.

**Status, 1 January 2027:** done, not committed. Every benchmark case starts within 2 seconds.

## What "starts" means

| Point | What happened | Who controls it |
| --- | --- | --- |
| Turn opened | The server took the message and finished its checks (`turn.started`) | UCCH |
| **Agent started** | The CLI has the prompt and sent its first event | UCCH and the CLI |
| First word | The model answered | The provider |

**The 2-second limit is on "agent started".** UCCH cannot promise when a model says its first word. On this server, Haiku 5.5 took 0.7 to 1.0 s after getting the prompt. Larger models that think first take longer.

The limit does not cover:

- a turn queued because the server is at its agent, CPU or memory limit (the chat says so)
- a session that is compacted first, or research done before the agent
- a busy server, or an agent on another server

## What was wrong

Measured with `.optimization/bench/agent-start.sh`: real server, real database, this repository (2,848 files) in a worktree per session, and a stand-in CLI that takes 1.2 s to load. Milliseconds from send to agent started.

| Case | Before: typical | Before: worst | After: typical | After: worst |
| --- | --- | --- | --- | --- |
| The project's first session | 5,051 | 5,051 | 1,470 | 1,470 |
| Later new session, message typed for 3 s | 4,287 | 4,772 | 493 | 904 |
| Later new session, message pasted | 4,608 | 5,225 | 1,586 | 1,617 |
| Second message of a session | 1,761 | 1,913 | 484 | 505 |

These are small samples: 1 or 2 runs per case before, 1 or 3 after. Early starts used: none before (2 thrown away), all 10 after.

The reported 10 s was not reproduced with this benchmark. An earlier version of it showed 15 s for a first session, but most of that came from a fault in the stand-in CLI. The snapshot can explain 10 s by itself: its 5 s limit could pass twice.

1. **The first snapshot of a new worktree copied every file.** Before each turn, UCCH records the folder, so it can show what the turn changed. Each session kept its own copy of all files: 2 to 6 s and about 24 MB each. The step is stopped after 5 s. In a slow case it could run out of time once while the person typed and again after the send, and the turn then had no record at all: no list of changes and no checks.
2. **The agent started during typing was never used.** UCCH starts Claude Code while you type, but only uses it if the message asks for the same model. The browser always sent a model with the message and never with the draft. So each early start was thrown away: memory and CPU spent, nothing gained.
3. **The first message after a restart or a new sign-in waited for lists of models.** Sending checks that the person is signed in somewhere. That check also waited for each CLI to list its models: 0.7 to 1.7 s here with the real ones, and up to 20 s if one hangs.

## The two reviews compared

| Topic | Claude Opus 5.6 | GPT-6.3 Astra | In this plan |
| --- | --- | --- | --- |
| Early start | Found that the draft lacks the model | Listed the timers, not the cause | Opus's finding, confirmed: 0 used, 2 discarded |
| Snapshot | A cost to look at | A main cost, to be measured by stage | Astra was right about the place. Measuring showed it is the largest cause |
| Method | Targeted fixes | Baseline first, then rank | Baseline first, then targeted fixes |
| More early starts, or a pool of agents | Advised against | Advised against without memory figures | Not done: each takes 150 to 400 MB |
| Browser | Cold chat does too much | Same | Left to [plan 18](plan18.md), which measured and cut it |

Neither review found that the snapshot could time out twice, or that sending waited for lists of models.

## Design

### 1. One store of file contents per project

`turn-snapshot.ts`. Sessions of a project hold almost the same files. Their contents now go into one store, `.snapshots/<project>/base-<time>`, which git reads through its `alternates` file. A new session still reads every file, but writes only the ones not stored yet.

- The first snapshot of a session writes to the shared store. Later ones write to the session's own folder.
- The store has no index, refs or settings. The project's own `.git` is still never touched.
- A store that grows too large is replaced by a new one. The old one is deleted when no session uses it.
- A session on another server keeps its own copy, as its files are not on this disk. One moved to or from another server starts a fresh snapshot folder.

### 2. The first snapshot may finish

The snapshot made while typing gets 60 s, as nobody waits on it. The turn waits at most 5 s for its own, *including* any time in line behind the other one. So the two limits no longer add up.

The snapshot also runs ahead for every agent, not only Claude Code. It runs in new sessions too, as soon as the folder is ready.

### 3. The draft says what the message will

`project-chat.tsx`, `composer-sync.ts`. The draft carries the harness, model, effort and plan mode that a send would. Another window's choice of model is not changed by it.

Two windows on different models must not answer each other for ever. So a change of settings is only sent when this window's own settings changed, never because another window's draft arrived.

### 4. Sending waits only for the sign-in check

`providers.ts`. The same check now answers in two steps: who is signed in, then the models. Sending and the early start wait for the first step only.

### 5. Each part of the wait has a timer

`turn_phase_seconds` gains `snapshot`. `turn_start_seconds{provider,start}` is the wait this plan limits: from the message to the CLI's first event. Settings → Admin → Servers → *Agent turn time* shows it.

## To do

- [x] Benchmark that reproduces the wait
- [x] Shared store for snapshots, with tests for clean-up, size and moved sessions
- [x] Snapshot ahead of the message, for every agent and for new sessions
- [x] One 5 s limit on the turn's wait for its snapshot
- [x] Sending waits for the sign-in check, not for lists of models
- [x] Model, harness, effort and plan mode in the draft, with tests for two windows
- [x] Plan-mode messages use the early start
- [x] `turn_start_seconds` and the `snapshot` phase
- [x] Same benchmark after, all cases within 2 s
- [x] Type check, lint, unused-code check and tests
- [x] Documentation

## Checks

- Type check, lint, unused-code check and import check pass.
- All tests were run: 6,578 passed and 3 failed. Two ran out of time on the busy machine and pass alone. The third, `no "Loading…" text in components`, names five database files from commit `679b911` and was failing before this plan.
- In the real chat box, with the stand-in CLI, a typed message used the agent started for it.

## Limits to know about

- **A busy server can still take longer.** With the tests and a web build running beside it, one start took 4.8 s.
- **A very large repository can too.** Its first snapshot may reach the 5 s limit if the message comes before it has been read ahead.
- **The real Claude Code was timed only by itself**, not through UCCH: 0.5 to 0.8 s to load, without tools or a session to resume. The stand-in's 1.2 s is slower than that on purpose.

## Not done, and why

- **The senior developer's fork** was not available, so "twice as fast" is not confirmed. To compare, run the benchmark on a build of it.
- **A pool of ready agents.** It would hold 150 to 400 MB each, for work that may never come.
- **Skipping the snapshot when it is slow.** It is what "what changed" and the checks are built on.
- **Codex early start.** It is ready in about 0.3 s.
