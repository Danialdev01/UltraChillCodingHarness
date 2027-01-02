# 3. Agents and sessions

Previous: [How it fits together](02-how-it-fits-together.md) · [Guide contents](README.md) · Next: [Code, Git, terminal and preview](04-code-git-terminal-preview.md)

## What it does

A **session** is a conversation with an agent about one project. The agent can read and edit files and run commands. You see its answer as it is written, with each tool call and changed file.

![A session: the request, the agent's answer, and a note that its checks passed](../images/session-chat.png)

You can choose the harness, model and reasoning effort for each prompt. While the agent works you can stop it or send it more instructions.

The same page works on a phone:

<img src="../images/phone-session-chat.png" alt="The same session on a phone" width="300">

## How a turn runs

A **turn** is one prompt and all the work it causes.

```mermaid
sequenceDiagram
  participant You
  participant E as Engine
  participant A as agent.ts
  participant S as Turn scheduler
  participant H as Harness

  You->>E: thread.send
  E->>E: store user.message, mark the thread queued
  E-->>A: user.message
  A->>S: ask for a slot
  alt all slots are busy
    S-->>You: agent.queued, with your place in line
  end
  S-->>A: slot granted
  A->>H: start, with the prompt and project context
  loop until the agent finishes
    H-->>A: text, tool calls and results
    A-->>You: the same events, live
  end
  A->>E: agent.turn_completed or agent.turn_failed
  E-->>You: the session is idle, or shows an error
```

Every harness is translated into the same events, so the chat has one set of components. The harness is what differs:

| Harness | Id | How it runs |
|---|---|---|
| Built-in | `native` | inside the server, through OpenRouter or AnonRouter |
| Claude Code | `claude` | a child process |
| Codex | `codex` | a child process |
| OMP | `omp` | a child process, when `OMP_ENABLED` is on |
| Antigravity | `antigravity` | a child process; it runs chat turns only, not tasks |

## Permission requests

The person's **agent permission mode** decides when an agent must ask:

| Mode | The agent asks before |
|---|---|
| Strict | every edit and command |
| Normal (default) | commands that can destroy work or reach outside the project |
| Allow all | nothing |

One rule ignores the mode: SQL that may change data always asks.

![A card showing an SQL update the agent wants to run, with Deny and Run SQL buttons](../images/permission-request.png)

```mermaid
stateDiagram-v2
  [*] --> Checked: the agent calls a tool
  Checked --> Runs: the mode allows it
  Checked --> Waiting: a person must decide
  Waiting --> Runs: allowed
  Waiting --> Refused: denied, or the turn was stopped
  Runs --> [*]: the result goes to the agent
  Refused --> [*]: the reason goes to the agent
```

The request and the answer are the events `agent.permission_requested` and `agent.permission_resolved`. The answer arrives as the command `thread.permission_reply`. The rules are in [`permissions.ts`](../../packages/protocol/src/permissions.ts).

With the built-in harness, a database request nobody answers fails after about 3 minutes, and the turn continues without it.

## Branches and worktrees

By default, a session works directly in the project's folder. Two sessions in one project then share the same files.

Turn on **Settings → Preferences → New branch for every session** to separate them. Each new session then gets a branch named `ucch/{hash}` and a worktree of its own. The setting belongs to the person, and open sessions keep what they have.

```mermaid
flowchart LR
  main["main<br/>project folder"] -->|"new session"| tree["ucch/{hash}<br/>its own worktree"]
  tree --> work["The agent edits,<br/>you review"]
  work --> settle{"Settle"}
  settle -->|"merges cleanly"| merged["Merged into the base branch,<br/>worktree removed"]
  settle -->|"conflict"| keep["Nothing is removed,<br/>conflicting files are listed"]
  merged --> main
```

Opening a session's **Changes** merges its work too, and the session carries on from there. Settling commits whatever is left, merges it and removes the worktree. The conversation is kept.

When both sides changed the same lines, nothing is merged. Pick **Fix with AI** to have the session's agent resolve it, or **Save as a new branch** to keep the work under a name of its own. The `ucch/…` names are not shown in the app and are never pushed.

### Projects on a computer

A project made in the desktop app can live in a folder on the person's computer. Its sessions work in that folder, with no merge step, unless the person has "New branch for every session" on. The lead server keeps the chat, and sends prompts to the computer. See [UCCH Native](../native.md#projects-on-this-computer).

The sidebar shows a cloud or laptop icon for each project and session, with a green or red dot for whether that machine is online ([`place-badge.tsx`](../../apps/web/src/components/place-badge.tsx)).

## The life of a session

```mermaid
stateDiagram-v2
  [*] --> idle: thread.create
  idle --> queued: thread.send
  queued --> running: a slot is free
  queued --> idle: cancelled while waiting
  running --> idle: turn completed
  running --> error: turn failed
  running --> cancelling: thread.cancel
  cancelling --> idle: the agent has stopped
  error --> queued: thread.send
```

This leaves out `paused`, which the server uses when it holds a turn to protect itself from running out of memory.

If the sidebar misses the end of a turn, it reads the sessions again by itself. A reload is not needed.

## The Orchestrator

Each project has an **Orchestrator**, in its own tab beside Sessions. Use it to hand out a larger piece of work without following every chat.

1. Open the **Orchestrator** tab and click a project.
2. Describe the work. It splits it into jobs and starts a **staff session** for each, in its own folder and branch.
3. Answer the questions that appear above its message box. They come from every session of the project, and you can also answer in the session itself. The first answer counts.
4. Finished work is merged into the project's branch on this server once the project's checks pass. It is not pushed.
5. Work that is blocked, for example because its checks fail, stays unmerged. To merge it anyway, open the session's **Changes** and choose **Merge into** its branch.

```mermaid
flowchart LR
  you([You]) -->|work, answers| boss[Orchestrator<br/>read-only]
  boss -->|brief| a[Staff session]
  boss -->|brief| b[Staff session]
  a -->|report| checks{Checks pass?}
  b -->|report| checks
  checks -->|yes| base[(Project branch)]
  checks -->|no, or conflict| a
  a -.->|question| you
```

Staff sessions are ordinary sessions. They are listed under their Orchestrator, not in the Sessions tab. The server side is [`orchestrator/service.ts`](../../apps/server/src/orchestrator/service.ts).

## Main files

| File | Role |
|---|---|
| [`agent.ts`](../../apps/server/src/agent.ts) | runs turns for every harness. It is large, so search it. |
| [`turn-scheduler.ts`](../../apps/server/src/turn-scheduler.ts) | limits how many turns run at once |
| [`worktrees.ts`](../../apps/server/src/worktrees.ts) | creates a session's branch and worktree |
| [`session-lifecycle.ts`](../../apps/server/src/session-lifecycle.ts) | settles and removes sessions |
| [`resource-governor.ts`](../../apps/server/src/resource-governor.ts) | pauses turns when the server is short of memory |
| [`packages/agent/src/loop.ts`](../../packages/agent/src/loop.ts) | the built-in agent loop |
| [`packages/providers/src/claude.ts`](../../packages/providers/src/claude.ts) | reads Claude Code's output. The other CLIs have files beside it. |
| [`project-chat.tsx`](../../apps/web/src/components/project-chat.tsx), [`chat-message.tsx`](../../apps/web/src/components/chat-message.tsx) | draw the conversation |
| [`permission-prompt.tsx`](../../apps/web/src/components/permission-prompt.tsx) | draws the permission card |

## Tests

```bash
pnpm exec vitest run apps/server/src/agent.test.ts apps/server/src/turn-scheduler.test.ts
pnpm exec vitest run packages/agent packages/providers packages/protocol/src/permissions.test.ts
```

To run turns without paying for a model, use `scripts/load/mock-openrouter.mjs` for the built-in harness or `scripts/load/fake-claude.mjs` for Claude Code. Each file's header explains how.

## Limits

- Reverting to an earlier turn and copying a conversation into a new session (fork) are defined in the protocol but do not work.
- Agents have no push tool. A person pushes.

More detail: [spec §4](../spec.md#4-sessions-and-chat) and [architecture §7](../architecture.md#7-agent-providers).
