# 1. Getting started

[Guide contents](README.md) · Next: [How it fits together](02-how-it-fits-together.md)

By the end of this page the app runs on your computer and you have sent a prompt to an agent.

## Run the app

You need Node 22 or later and Docker.

```bash
corepack enable && pnpm dev:up
```

[`scripts/dev.sh`](../../scripts/dev.sh) creates `.env`, installs packages, starts PostgreSQL and MySQL in Docker, and runs the app. Database migrations run each time the server starts.

| Address | What it is |
|---|---|
| `http://localhost:3000` | the web app. Open this one. |
| `http://localhost:3001` | the server |

Ctrl-C stops the app. `pnpm dev:down` also stops the databases.

**Working inside a UCCH project?** Docker is not available there, and the shell inherits the host's settings. Create `.env`, then run `pnpm dev:nested` and open port 4001. Never run a bare `pnpm dev` there: it would use the host's data.

## Sign in

![The sign-in page, with a username and password form and a GitHub button](../images/sign-in.png)

The first start creates one account from `DEFAULT_USER_EMAIL` and `DEFAULT_USER_PASSWORD` in `.env`. The README lists the [default values](../../README.md#signing-in). Change the password before anyone else can reach the server.

## Connect an AI provider

Open **Settings → AI Provider**. The quickest start is the built-in harness, shown as **Custom**: add an OpenRouter key and it works. Claude Code, Codex and Antigravity need their command-line tool installed on the server and a sign-in.

![The AI Provider settings page, listing Claude Code, Codex, Custom and Antigravity](../images/ai-provider.png)

## Create a project

A new account has a **Personal** workspace. Create another from the menu at the top of the sidebar if you want one.

Choose **New project** and pick a source:

- **Git**: clone an existing repository.
- **New Repo**: create a repository on a connected Git host.
- **Empty**: start a repository with no remote.

![The New project dialog, with source, name, mode and framework choices](../images/new-project.png)

The project then appears in the sidebar and on the dashboard.

![The workspace dashboard with three projects and their token use](../images/workspace-dashboard.png)

Some dashboard values are placeholders: the Container column, **Todo due** and **Monitor preview**. The features behind them are not built.

## Send a prompt

Open the project, type a request and press Enter. Sessions work directly in the project's folder unless you turn on **Settings → Preferences → New branch for every session**. It is off by default. [Agents and sessions](03-agents-and-sessions.md#branches-and-worktrees) explains the difference.

## Check your setup

```bash
pnpm typecheck
pnpm lint
pnpm test
```

Your shell's own settings can make tests fail for the wrong reason. Inside a UCCH project, run them with a clean environment:

```bash
env -i PATH="$PATH" HOME="$HOME" LANG=C.UTF-8 pnpm exec vitest run <files>
```

## If something goes wrong

| Problem | Try |
|---|---|
| Every `POST` answers 403 | Set `PUBLIC_WEB_ORIGIN` in `.env` to the address in your browser. |
| Imports show the type `any` | Run `pnpm install`. |
| The first page takes long to open | Wait. `next dev` compiles each page on first use. |
| The computer runs out of memory | Close other dev servers. `next dev` reached about 3 GB while the screenshots for this guide were made. |
