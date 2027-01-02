# 5. Tasks, notes and knowledge

Previous: [Code, Git, terminal and preview](04-code-git-terminal-preview.md) · [Guide contents](README.md) · Next: [Databases and servers](06-databases-and-servers.md)

This is where people plan work and write things down. Agents read it too.

## Tasks

### What it does

A task starts as an idea in your **Inbox**. Give it a workspace, a project, a plan and an assignee, and it can move to the board.

![The task board with Planned, In progress, In review and Done columns](../images/tasks-board.png)

The assignee can be a person or an agent. For a person, **Start session** opens a session from the card.

While writing a task's plan, in **New task** or in the task's panel:

- Type `/` to pick one of your skills. The plan keeps it as `/skill-name`, and the agent gets that skill's instructions when the task runs. Naming it counts as permission to use it.
- Type `@` to tag a file or folder of the task's project. Choose the project first.

A task's **References** are cards: files you attach and files of the project. Put links in the plan's text; links added as references earlier still show as cards. A picture shows itself, and an attached PDF or Word file shows its first page. Click a file to see it in a sidebar. A YouTube, TikTok, Instagram or Facebook video plays in the sidebar too; any other link opens in a new tab. Short share links (`vm.tiktok.com`, `fb.watch`) open on their own site.

To set several tasks going at once, tick their checkboxes in the Planned column (Shift for a range, or the column's own checkbox for all). Then:

- **Schedule** sets when they start: at a date and time, now, or in a recurring window. An agent then opens a new session for each task and works on it. Tasks assigned to you are handed to the agent you choose; tasks that already have an agent keep it. They may be of different projects.
- **Run in one session** opens a single session for them now. They must be assigned to you and in the same project.

Tasks that run one after another are a queue, shown above the message box. It goes on by itself:

- When a task is finished, the next one starts. A dev server the agent left running is stopped; other commands it left running get up to 5 minutes.
- A failed task is marked, and the next one starts. After 2 failures in a row the queue stops, and so it does at a usage limit. Tasks not reached stay Planned.
- **Stop queue** lets the running task finish. The stop button of the message box cancels that task and ends the queue.
- After a server restart the queue carries on from the task it was on.

<img src="../images/phone-tasks-board.png" alt="The task board on a phone" width="300">

### How it works

```mermaid
stateDiagram-v2
  state "Inbox" as inbox
  state "Planned" as planned
  state "In progress" as progress
  state "In review" as review
  state "Done" as done

  [*] --> inbox: write an idea
  inbox --> planned: it has a workspace, project, plan and assignee
  planned --> progress: a person or agent starts
  progress --> review: the work is finished
  review --> done: a person accepts it
  progress --> done: its session is settled
  review --> done: its session is settled
```

A task can also be canceled.

Settling a session moves the tasks it ran from In progress or In review to Done. If the merge fails, or the session is discarded, they stay where they are.

When an agent has the task, [`task-pipeline.ts`](../../apps/server/src/task-pipeline.ts) runs two turns. The first does the work. The second checks it in a separate session, so that the checker does not judge its own reasoning.

- If the check fails, the task's status becomes `needs_input` and it waits for your answer.
- Agents never mark a task Done. Only a person can, by moving it or by settling its session.
- One agent task runs at a time in each project.
- Tool calls in these sessions run **without asking**, because nobody is waiting to answer.

`task-scheduler.ts` starts tasks that have a schedule. Tasks that have been Done for 7 days leave the board.

> Section 17 of [`spec.md`](../spec.md#17-tasks-board) describes an older board, with the columns Idea, Research, Ongoing and Verification. The stages above come from [`tasks.ts`](../../packages/protocol/src/tasks.ts), which the app uses.

## Projects page

**Projects**, below Tasks in the icon column, shows every project of the workspace as a board or a list. Drag a card between Plan, Ongoing, Production, Maintenance and Archive. A card's menu opens its details: type, description, goal and a link. Its progress bar counts the project's tasks.

Questions that wait for you, from any project, are at the top of the Tasks **Inbox**.

## Notes

### What it does

Each project has a tree of pages with a rich text editor. Several people can edit a page together.

In a session, open them with the book button in the top bar, next to the browser button. The list opens at the right, in the same place as the file tree.

![A note called Release checklist, with its page tree on the right](../images/note.png)

### How it works

```mermaid
flowchart LR
  a["Person A"] <-->|"live edits"| collab["collab service"]
  b["Person B"] <-->|"live edits"| collab
  collab -->|"saves after a short pause"| ydocs[("note_ydocs<br/>shared editing state")]
  collab --> notes[("notes<br/>content and search text")]
  api["API or agent edit"] -->|"applied to the open page"| collab
  notes <-->|"kept in step"| files[".agent/notes/*.md<br/>in the project"]
```

Notes are also Markdown files in the project's `.agent/notes` folder, so agents can read and edit them. When you edit those files by hand, keep the `ucch` block at the top and the fenced `ucch-node` blocks. They connect the file to its page.

## Diagrams

**Documentation → Diagrams** has one draw.io diagram of each kind: database, architecture, system flow and user flow. You edit it in draw.io, and it is saved a moment after you stop. In a session, hover **Diagrams** in the documentation sidebar and press the plus to add one. It stays in the list once you draw something.

Agents write Mermaid, and draw.io turns that into shapes. **Update with AI** has an agent redraw the diagram from the code. **Import Mermaid** replaces the drawing with the Mermaid file, for example after an agent in the chat changed it. **Undo import** brings the old drawing back.

The editor runs on the draw.io server set in **Settings → Admin → Integrations**, or on the public `embed.diagrams.net` when none is set.

The files are in `.agent/diagrams`: `.drawio` for the drawing and `.mmd` for the Mermaid source. `mermaid-repair.ts` fixes common mistakes in labels that a model wrote.

## Workspace knowledge

**Knowledge** holds what the whole workspace shares: notes, a graph of the links between them, search, and knowledge bases made from uploaded documents.

![The workspace's shared notes, with links to three pages](../images/knowledge.png)

Agents get a short index of this content and read an item only when a task needs it. [`workspace-knowledge.md`](../workspace-knowledge.md) explains the index, search and access rules.

## The `.agent` folder

UCCH keeps a project's information for agents in its repository:

| Path in the project | Holds | Edit by hand? |
|---|---|---|
| `.agent/index.md` | what the project is and how to work on it | yes |
| `.agent/notes/` | project notes | yes, keeping the `ucch` parts |
| `.agent/diagrams/` | Diagrams: `.drawio` drawings and `.mmd` Mermaid sources | yes |
| `.agent/commands.json` | the buttons in the header | yes |
| `.agent/todo.md` | a copy of the project's tasks | no, it is generated |
| `.agent/env.val` | encrypted environment variables; refer to one as `@{ENV-NAME}` | no, use the app |

## Main files

| Area | Server | Web |
|---|---|---|
| Tasks | [`tasks.ts`](../../apps/server/src/tasks.ts), [`tasks-routes.ts`](../../apps/server/src/tasks-routes.ts), [`task-pipeline.ts`](../../apps/server/src/task-pipeline.ts) | [`components/tasks`](../../apps/web/src/components/tasks) |
| Project notes | [`notes.ts`](../../apps/server/src/notes.ts), [`notes-routes.ts`](../../apps/server/src/notes-routes.ts), [`note-files.ts`](../../apps/server/src/note-files.ts) | [`components/notes`](../../apps/web/src/components/notes) |
| Workspace notes | [`workspace-notes-routes.ts`](../../apps/server/src/workspace-notes-routes.ts) | [`components/knowledge`](../../apps/web/src/components/knowledge) |
| Knowledge | [`knowledge.ts`](../../apps/server/src/knowledge.ts), [`knowledge-catalog.ts`](../../apps/server/src/knowledge-catalog.ts) | [`components/knowledge`](../../apps/web/src/components/knowledge) |
| Diagrams | [`diagrams.ts`](../../apps/server/src/diagrams.ts), [`mermaid-repair.ts`](../../apps/server/src/mermaid-repair.ts) | [`components/diagrams`](../../apps/web/src/components/diagrams) |

## Tests

```bash
pnpm exec vitest run apps/server/src/task-pipeline.test.ts apps/server/src/task-scheduler.test.ts
pnpm exec vitest run apps/server/src/notes.test.ts apps/server/src/note-files.test.ts apps/server/src/collab
```

## Limits

- The **References** tab in a project's documentation is a placeholder.
