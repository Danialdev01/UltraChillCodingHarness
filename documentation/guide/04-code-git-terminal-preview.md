# 4. Code, Git, terminal and preview

Previous: [Agents and sessions](03-agents-and-sessions.md) · [Guide contents](README.md) · Next: [Tasks, notes and knowledge](05-tasks-notes-knowledge.md)

These views share the session's page. Each one works on the session's own worktree when it has one, and on the project's folder when it does not.

## Files and editor

### What it does

The folder button in the header opens the file tree. Opening a file shows the editor, with Vim keys if you want them. Several people can edit the same file at once.

![The editor showing stock.js, with the file tree on the right](../images/editor.png)

### How it works

The file tree and saves use REST routes under `/api/projects/:hash/file`. The server checks that every path stays inside the project, including through symbolic links. A save can name the version you opened. If the file changed since, the server answers 409 and does not overwrite it.

Shared editing goes through the collab service, which writes the file back through the server.

## Git

### What it does

**Changes** lists the changed files and shows each diff. You can stage, commit, pull, push, merge and open pull requests.

![The Changes view: three changed files, a diff of page.js, and the commit form](../images/changes.png)

### How it works

The routes are under `/api/projects/:hash/git`. The server runs the real `git` program.

- Staging and committing are separate steps. Through the API, call `git/stage` before `git/commit`. A commit with nothing staged fails.
- Git operations on a project's repository take a lock, so two sessions cannot merge at the same moment.
- Commits do not run the repository's Git hooks.

## Terminal

### What it does

Each project has terminal tabs. The buttons in the header, such as **Start shop**, run commands from the project's `.agent/commands.json`.

![A terminal showing the project's commits and three passing tests](../images/terminal.png)

### How it works

The server starts a real shell with a pseudo-terminal. Keystrokes and output travel on the tab's WebSocket and skip the event engine, because typing must feel instant. Terminal output is not stored as events.

In production, terminals need `AGENT_ALLOW_HOST_SHELL=true`.

## Live preview

### What it does

Start your app in a terminal, open **Preview settings** and enter its port. UCCH gives the app an address of its own. Any member of the workspace can open it.

![The Preview dialog: port 5173 is listening, with a share address and an app address](../images/live-preview.png)

This is the demo shop at that address, with the badges the agent added:

![The demo shop in a live preview, with "Only 7 left" and "Sold out" badges](../images/preview-page.png)

### How it works

```mermaid
sequenceDiagram
  participant B as Browser
  participant M as Main address
  participant P as Preview address
  participant A as Your app

  B->>M: open /{project}/preview
  M->>M: check sign-in and workspace membership
  M-->>B: redirect, with a ticket that works once
  B->>P: open p{port}-{project}.ROOT_DOMAIN
  P-->>B: swap the ticket for a preview cookie
  B->>P: request a page
  P->>P: check the cookie and the saved port
  P->>A: pass the request on
  A-->>B: the page
```

- The app gets its own host name because most frameworks use addresses that start with `/`. Under a path such as `/project/3000/`, those would break.
- The sign-in cookie never reaches the previewed app.
- The proxy connects only to the port saved for that project.

[`hostname.ts`](../../packages/protocol/src/hostname.ts) decides where each host name goes. It runs before any sign-in check, so test it against bad input when you change it.

## Main files

| Area | Server | Web |
|---|---|---|
| Files | [`files.ts`](../../apps/server/src/files.ts), [`trees.ts`](../../apps/server/src/trees.ts) | [`code-editor.tsx`](../../apps/web/src/components/code-editor.tsx) |
| Shared editing | [`collab/server.ts`](../../apps/server/src/collab/server.ts) | [`code-editor.tsx`](../../apps/web/src/components/code-editor.tsx) |
| Search | [`search.ts`](../../apps/server/src/search.ts) | |
| Git | [`git.ts`](../../apps/server/src/git.ts), [`git-routes.ts`](../../apps/server/src/git-routes.ts), [`project-git.ts`](../../apps/server/src/project-git.ts) | [`components/git`](../../apps/web/src/components/git) |
| Terminal | [`terminals.ts`](../../apps/server/src/terminals.ts) | [`terminal-view.tsx`](../../apps/web/src/components/terminal-view.tsx) |
| Preview | [`preview.ts`](../../apps/server/src/preview.ts), [`preview-bindings.ts`](../../apps/server/src/preview-bindings.ts), [`port-watcher.ts`](../../apps/server/src/port-watcher.ts) | [`preview-dialog.tsx`](../../apps/web/src/components/preview-dialog.tsx) |

## Tests

```bash
pnpm exec vitest run apps/server/src/files.test.ts apps/server/src/project-git.test.ts apps/server/src/git-routes.test.ts
pnpm exec vitest run apps/server/src/terminals.test.ts apps/server/src/preview.test.ts packages/protocol/src/hostname.test.ts
```

## Limits

- A live preview works only while your app is running.
- **Published previews**, meaning a frozen copy of one commit at `pv-{hash}`, are not built. Only the host name rule exists.
- In production, previews need a wildcard DNS record and certificate. See [live previews](../../README.md#live-previews-optional-one-time).
- Vite 6 and later must allow the preview host: `server.allowedHosts: true`.

More detail: [spec §10 to §14](../spec.md#10-files-and-editor).
