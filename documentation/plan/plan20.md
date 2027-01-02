# Plan 20: Projects page and project Orchestrators

Projects move to a board and list page of their own. Each project gets an Orchestrator: a session that plans, hands work to separate sessions, and keeps its own chat small.

**Status:** built. Not yet tried with a signed-in Claude Code or Codex: the development server had neither.

Still to check by hand, once signed in:

- [ ] One small job split across Claude Code and Codex, in a scratch project
- [ ] Ask an Orchestrator on each harness to edit a file; it must not be able to

## Decisions

Made by the person:

| Question | Answer |
| --- | --- |
| Where questions are answered | In the Orchestrator chat, or in the session that asked. `/task` Inbox lists what waits |
| Whose questions appear | Every session of the project, including ones a person started |
| Control over sessions a person started | Full: read, message, stop, redirect |
| Starting work | At once. It asks only when the request is unclear |
| Who answers questions, plans and permissions | Always the person |
| Finished work | Merged by itself when checks pass |
| Project cards | Type, description, goal, task progress, link tag, live session status |

Made while planning:

- One Orchestrator per project, shared by its members, made the first time it is opened.
- The Orchestrator is read-only. Full control does not include deleting a session or answering its questions.
- A session it creates (a **staff session**) is a normal session with a folder and branch of its own, whatever the person's "New branch for every session" says. It is not a `ucch_agent` subagent.
- It names a model, or only a size (`light`, `standard`, `deep`). `routeSubagent` picks the subscription by quota. OpenRouter needs the person's yes.
- At most 4 staff sessions work at once in a project. After 40 turns with no message from a person, it asks whether to go on.
- An automatic merge never pushes, even when the project pushes its base by itself.
- With no passing checks (none configured, or turned off) the person is asked before the merge.
- The Archive stage hides a project from the Orchestrator tab. It deletes and stops nothing.
- Left out: projects on a person's computer (`location = 'native'`), and quick-session workspaces.

## What Ghostex does, and what is taken from it

[Ghostex](https://github.com/maddada/Ghostex) calls it a coordinator. Its instructions are `server/src/coordinators/playbook.md`.

| Ghostex | Here |
| --- | --- |
| The coordinator only plans and sends messages; workers write code | Same, and enforced by read-only turns |
| A worker thread starts from a brief that stands alone | `orchestrator_start` |
| Workers report; finished turns alone wake nobody | `staff_report`; a turn that ends without one is reported as such |
| One question, in one place | One question, shown in two places, answered once |
| Picks the account with the most room | Existing quota-aware routing |
| Never merges without a yes or a standing rule | Merges when checks pass, as the person chose |

## Data

- `projects`: `stage`, `stage_position`, `project_type`, `description`, `goal`, `link_label`, `link_url`.
- `threads`: `role`, `orchestrator_thread_id`, `staff_state`, `staff_report`. One active Orchestrator per project (partial unique index).

`staff_state`: `working` → `reported` → `checking` → `merging` → `merged`, or `blocked`. It is saved on the session's row, not as events.

## Tools

The Orchestrator has these, with `ucch_session_read` and `ucch_message`, and not `ucch_agent`:

| Tool | What it does |
| --- | --- |
| `orchestrator_start` | Starts a staff session from a title and brief; optional task, model or size, effort, expected files |
| `orchestrator_sessions` | The project's sessions: state, model, branch, what waits on the person |
| `orchestrator_overlaps` | Files changed by more than one unmerged session |
| `orchestrator_stop` | Stops a session's turn |
| `orchestrator_models` | Harnesses, models and quota left |
| `orchestrator_tasks` | The project's tasks from the Tasks board |

A staff session has `staff_report` (`done` or `blocked`, with a summary). Work merges only after `done`.

## To do

### Phase 1: data
- [x] Schema, migration, protocol (`project-board.ts`, `orchestrator.ts`), `decide.ts`, `engine.ts`

### Phase 2: Projects page
- [x] `project-board-routes.ts`: read the board, save a card
- [x] `/{ws}/projects`: board, list, search, type filter, details dialog, card menu
- [x] Projects icon below Tasks

### Phase 3: Orchestrator and tools
- [x] `apps/server/src/orchestrator/`: service, guide, reports, routes
- [x] Bridge and native tools, offered by role and checked again on the server
- [x] Read-only Orchestrator turns, also when started early
- [x] Agent messages held while the recipient has an unanswered question or plan
- [x] Turn limit of 40 for Orchestrator messages; others keep the chain limit of 8

### Phase 4: checks, merging, conflicts
- [x] `orchestrator/service.ts`: wait for checks, merge one at a time, no push
- [x] Conflicts go back to the session, twice, then to the person
- [x] Carries on after a restart

### Phase 5: questions in both places
- [x] `enquiries.ts`; the first answer wins
- [x] Cards above the Orchestrator's message box
- [x] "Waiting for you" in `/task` Inbox, counted in its badge

### Phase 6: sidebar and chat
- [x] Orchestrator tab in place of Projects; staff hidden from Sessions
- [x] Crown tag; staff sessions link back

### Phase 7: documentation
- [x] spec, architecture, agent reference, API, guide, `.agent/index.md`

### Phase 8: small gaps
Opening a session's Changes view is what merges it. For a staff session that was refused with an error, and blocked work could not be merged by hand at all.
- [x] Looking at a staff session's changes merges nothing and shows no error
- [x] **Merge into {branch}** on blocked work: the person's word is enough, even after failed checks; never pushed; merged once however often it is pressed
- [x] Settling a staff session never pushes, and the Orchestrator hears of it (found while testing: it pushed in projects that push by themselves)
- [x] Tests for these, and for a saved "projects" tab opening as Sessions
- [x] The agent test that failed once waits for the turn's cleanup
- [x] No "Loading…" text in the database dropdowns
- [x] The whole test suite run after the last code change. Two cases of `runs/chaos.test.ts` failed under load and pass alone: it polls every 25 ms for a wait that can be shorter. Older than this plan, and not changed

## Risks

- **Wrong work can pass checks and merge.** Each merge is its own commit, is never pushed, and is reported in the chat.
- **More sessions use quota faster.** Limited to 4 at once, and routed by quota.
- **Read-only depends on the harness.** One that cannot hold to it is not offered for Orchestrators (Antigravity).
