# Developer guide

This guide is for developers who are new to the UCCH code. It shows what the app does on screen, then where that behaviour lives in the code.

![A session in UCCH: the agent has added low-stock badges to a small shop and its checks passed](../images/session-chat.png)

## Reading order

| Page | Read it to |
|---|---|
| [1. Getting started](01-getting-started.md) | run the app, sign in and create a first project |
| [2. How it fits together](02-how-it-fits-together.md) | learn the processes, the packages and the event flow. **Read this one before changing code.** |
| [3. Agents and sessions](03-agents-and-sessions.md) | follow a prompt from the composer to the agent and back |
| [4. Code, Git, terminal and preview](04-code-git-terminal-preview.md) | work on files, commits, shells and live previews |
| [5. Tasks, notes and knowledge](05-tasks-notes-knowledge.md) | work on planning and documentation features |
| [6. Databases and servers](06-databases-and-servers.md) | work on the database manager, SSH and worker servers |
| [7. Settings, API and administration](07-settings-api-admin.md) | work on accounts, roles, usage, the public API and webhooks |
| [8. Making a change](08-making-a-change.md) | add a route, a command, a column or a settings page, and test it |

Pages 3 to 7 have the same parts: what it does, how it works, main files, tests, and limits.

## Key terms

| Term | Meaning |
|---|---|
| **Workspace** | A team's container for projects, members, notes and connections. |
| **Project** | One codebase: a folder on the server with a Git repository. |
| **Session** | One conversation with an agent in a project. The code calls it a **thread**. |
| **Turn** | One prompt and everything the agent does to answer it. |
| **Harness** or **provider** | What runs the agent: the built-in loop (`native`), Claude Code, Codex, OMP or Antigravity. |
| **Command** | A request to change something, such as `thread.send`. |
| **Event** | A stored fact about what happened, such as `user.message`. |
| **Projection** | A table built from events, such as `threads`. |
| **Reactor** | Server code that acts after an event is stored, such as starting an agent. |
| **Worktree** | A second checkout of the same repository, on its own branch. |
| **Settle** | Finish a session: commit what is left, merge its branch, remove its worktree. |
| **Main** and **server** | The UCCH app itself, and another machine that holds workspaces for it. The code calls a server a **node**. |

## Where to look

| To change… | Start in |
|---|---|
| a rule about what is allowed | [`decide.ts`](../../apps/server/src/decide.ts) |
| the shape of a command or event | [`commands.ts`](../../packages/protocol/src/commands.ts), [`events.ts`](../../packages/protocol/src/events.ts) |
| how a turn runs | [`agent.ts`](../../apps/server/src/agent.ts) |
| the built-in agent's tools | [`packages/agent/src/tools`](../../packages/agent/src/tools) |
| how a CLI's output is read | [`packages/providers/src`](../../packages/providers/src) |
| a REST route | the matching `*-routes.ts` in [`apps/server/src`](../../apps/server/src), or `index.ts` |
| the database schema | [`schema.ts`](../../packages/db/src/schema.ts) |
| a page | [`apps/web/src/app/(app)`](<../../apps/web/src/app/(app)>) |
| the Orchestrator and its staff sessions | [`orchestrator/service.ts`](../../apps/server/src/orchestrator/service.ts) |
| the Projects page | [`project-board-routes.ts`](../../apps/server/src/project-board-routes.ts), [`components/projects`](../../apps/web/src/components/projects) |
| the sidebar or the list of settings pages | [`sections.ts`](../../apps/web/src/lib/sections.ts) |

## Other documents

This guide explains. These documents hold the detail:

- [`architecture.md`](../architecture.md): how the system is built, with every setting.
- [`spec.md`](../spec.md): how each feature behaves, and what is unfinished.
- [`reference.md`](../reference.md): every route, command, event and module.
- [`api.md`](../api.md): the public API and webhooks.
- [`nodes.md`](../nodes.md): installing and running worker servers.
- [`deploy.md`](../../deploy.md): deploying on Dokploy.

When this guide and the code disagree, trust the code and fix the guide.

## Updating the screenshots

The images are in [`documentation/images`](../images). They show invented data and a scripted AI model, in the light theme.

- Desktop images are 1440×900. Phone images are 390×844 at double density (780×1688 pixels).
- Use a separate database, `WORKSPACE_ROOT` and `CREDS_ROOT`, and turn `DEV_AUTH_BYPASS` off. Never photograph real accounts or projects.
- Hide the Next.js development button, or use a production build. A production build also needs far less memory than `next dev`.
- Keep each file under 300 KB.

| Image | Screen |
|---|---|
| `sign-in` | `/login` |
| `workspace-dashboard`, `new-project` | `/{workspace}`, and its New project dialog |
| `session-chat`, `permission-request` | `/{workspace}/p/{project}/{session}` |
| `changes`, `editor`, `terminal` | the same page, in the Changes, Files and Terminal views |
| `live-preview`, `preview-page` | the Preview settings dialog, and the previewed app |
| `tasks-board` | `/task/planned` |
| `note` | `/{workspace}/p/{project}/documentation` |
| `knowledge` | `/{workspace}/knowledge` |
| `database-table` | `/{workspace}/database/{connection}/{database}/{table}` |
| `ssh-hosts` | `/{workspace}/terminal` |
| `worker-servers`, `admin-users` | `/admin/servers`, `/admin/users` |
| `members` | `/{workspace}/workspace-settings/members` |
| `ai-provider`, `usage`, `api-access` | `/setting/{page}` |
| `phone-session-chat`, `phone-tasks-board`, `phone-settings` | the session, `/task/planned` and `/setting/preferences` |
