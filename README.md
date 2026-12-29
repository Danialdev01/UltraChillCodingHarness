# UCCH — Ultra Chill Coding Harness

UCCH is a coding workspace you host yourself and use from a browser. Open a Git repository, ask an AI agent to work on it, review the changes, commit them, and share a live preview of the running app.

It works with any stack, and has ready-made setups for Laravel, Next.js, React, ASP.NET Core and Rust. It is deployed as one container, for example on a VPS with Dokploy.

![A session in UCCH: the agent has added low-stock badges to a small shop, and its checks passed](documentation/images/session-chat.png)

**New to the code? Start with the [developer guide](documentation/guide/README.md).** It shows each feature, how it works and where its code is.

## Contents

- [What it does](#what-it-does)
- [Quick start](#quick-start)
- [How it works](#how-it-works)
- [Running it locally](#running-it-locally)
- [Deploying on Dokploy](#deploying-on-dokploy)
- [Use the OMP bridge in your own Claude Code](#use-the-omp-bridge-in-your-own-claude-code)
- [Layout](#layout)
- [Documentation map](#further-reading)

## What it does


| Area                                                                                   | You can                                                                                                                  |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| [Agents and sessions](documentation/guide/03-agents-and-sessions.md)                   | work with the built-in agent, Claude Code, Codex, OMP or Antigravity, several at once, and approve risky steps           |
| [Code, Git, terminal and preview](documentation/guide/04-code-git-terminal-preview.md) | edit files together, review diffs, commit, open pull requests, run shells, and share the running app with your workspace |
| [Tasks, notes and knowledge](documentation/guide/05-tasks-notes-knowledge.md)          | plan work on a board, assign tasks to people or agents, and keep notes and diagrams that agents read                     |
| [Databases and servers](documentation/guide/06-databases-and-servers.md)               | manage PostgreSQL and MySQL databases, open SSH servers, and run work on more machines                                   |
| [Settings, API and administration](documentation/guide/07-settings-api-admin.md)       | manage people, roles and usage, and control UCCH from another application                                                |




&nbsp;


| Review changes                                                                      | Approve risky steps                                                                  |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| ![The Changes view with a diff and a commit form](documentation/images/changes.png) | ![An agent asking to run an SQL update](documentation/images/permission-request.png) |
| **Plan work**                                                                       | **Keep project diagrams**                                                            |
| ![The task board](documentation/images/tasks-board.png)                             | ![An entity diagram beside its source](documentation/images/diagram.png)             |


The screenshots show invented data and a scripted AI model.

## Quick start

You need Node 22 or later and Docker.

```bash
corepack enable && pnpm dev:up
```

Open [http://localhost:3000](http://localhost:3000) and sign in with the [default account](#signing-in). Then add an AI provider under **Settings → AI Provider** and create a project. [Getting started](documentation/guide/01-getting-started.md) goes through each step, and [Running it locally](#running-it-locally) has the details.

---

## How it works

### The shape of the system

```mermaid
flowchart LR
  browser["Browser"] -->|"HTTPS and WebSocket"| server
  browser -->|"p{port}-{hash}.ROOT_DOMAIN"| server
  subgraph box["One container (s6-overlay), port 3000, volume /data"]
    server["server (Fastify)<br/>API, /ws, agents,<br/>terminals, preview proxy"]
    web["web (Next.js)"]
    collab["collab (Hocuspocus)"]
    pg[("PostgreSQL,<br/>and MariaDB with ENABLE_MYSQL")]
    children["Child processes<br/>shells, git, claude, codex, omp,<br/>dev servers"]
  end
  server -->|"pages"| web
  server -->|"/collab"| collab
  server --> pg
  collab --> pg
  server --> children
```

**The server is the execution boundary.** Every terminal, git command, file read and agent turn happens on the server or in a child of it, inside the one container, as its unprivileged `node` user. The browser renders events and diffs; it never executes anything and holds no independent model of the world. Details: [`documentation/architecture.md`](documentation/architecture.md).

### From a request to merged code

```mermaid
flowchart LR
  ask["Ask for a change"] --> agent["The agent edits<br/>and runs checks"]
  agent -->|"risky step"| approve["You approve or refuse"]
  approve --> agent
  agent --> review["Review the diff<br/>and the live preview"]
  review -->|"not right yet"| ask
  review --> commit["Commit"]
  commit --> settle["Settle the session:<br/>merge its branch"]
  settle --> push["Push"]
```

A session has a branch of its own only when **Settings → Preferences → New branch for every session** is on. Otherwise it works directly in the project's folder, and there is nothing to settle.

### Workspaces, projects, sub-agents

Work is organised as **user → workspaces → projects → sub-agents**. A workspace is a company or team container; you switch between them from the dropdown at the top of the sidebar, and create new ones from the same menu. Every account gets a "Personal" workspace on first sign-in, so the switcher is never empty.

Projects are created *into* a workspace, and the server enforces that boundary: you can create one only where your role allows it. Owners, admins and members can by default; viewers cannot.

### Everything is an event

The browser never writes state directly. It sends a **command**; the server decides what actually happened and appends **events**:

```
Command  →  decide(state, command) → Event[]     ← pure function, no I/O
         →  ONE transaction: update read model, append events
         →  commit, then publish to subscribers
         →  reactors perform side effects → more events
```

The `events` table is the single source of truth; every other table is a projection that could be rebuilt by replaying it. Three consequences worth knowing:

- **`decide()` is pure** — no database, clock, or randomness. Every rule about what the system will and won't do lives in one exhaustively testable function.
- **Intent is separable from outcome.** A decision records `container.state_changed: creating`; the reactor records what actually resulted. Both are in the log.
- **Threads can be resumed and replayed**, because everything the model saw — system prompts, context injections, tool calls, results — is in the log. Forking a conversation is planned, not built.

### Talking to the server

One authenticated WebSocket carries commands up and events down. Authentication happens once at the upgrade, but **authorization is per-command**: holding a valid socket is not permission to call everything on it.

Because a browser can't set headers on a WebSocket handshake, the client exchanges its session cookie for a **short-lived, single-use ticket** over HTTPS and spends that on the upgrade. A long-lived token in a query string would leak into proxy logs and `Referer` headers; a ticket that's worthless once spent doesn't.

### Why URLs look like `p3000-a1b2c3d4e5f6.ucch.example.com`

When you run `php artisan serve` in a project, that port becomes publicly reachable at its own subdomain:


| URL                      | What it is                                               |
| ------------------------ | -------------------------------------------------------- |
| `ucch.example.com`       | the web app                                              |
| `p3000-{projectHash}...` | port 3000 of that project's app                          |
| `pv-{previewHash}...`    | reserved for published previews, which are not built yet |


The obvious alternative — `/{hash}/port:3000/...` — breaks every target framework. Laravel emits `/build/app.css`, Vite emits `/@vite/client`, Next.js emits `/_next/static/...`; all absolute, all missing the prefix. HMR sockets are built from `location.origin`, and SPA routers destroy the prefix on the first client-side navigation. Making that work needs an HTML-rewriting proxy plus per-framework base-path hacks, and still leaks. Subdomains remove the problem entirely, and isolate cookies per project as a bonus.

The path form still works — it 302s to the subdomain.

### Live preview of a running dev server

Open a project, start its dev server in the built-in terminal (`php artisan serve --port=8001`, `npm run dev`, anything that binds a port), then open **Preview settings** in the session details and enter the port. You get two addresses:

- **Share:** `https://ucch.example.com/{hash}/preview` — the entry point. It checks that you are a member of the project's workspace and forwards you on; `/{hash}/preview/dashboard` lands on the app's `/dashboard`.
- **App origin:** `https://p8001-{hash}.ucch.example.com` — where the app is actually served, and what it sees as its own origin.

Only members of the project's workspace can open it: the entry point mints a single-use ticket, and the preview host swaps it for its own cookie (the session cookie never leaves the root domain). The proxy only ever connects to the port stored on the project — the hostname is checked against it, so a preview cookie for one project cannot reach any other port on the host. HTTP and WebSocket upgrades are both proxied, so Vite HMR works; Vite 6 and later must allow the hostname (`server.allowedHosts: true` in `vite.config`).

Locally the address is `http://p8001-{hash}.ucch.localhost:3001` — `*.ucch.localhost` resolves to 127.0.0.1 on Linux, and `PUBLIC_PREVIEW_PORT=3001` puts the server's port on the URL because nothing sits in front of it.

### What the agent can and cannot do

Agents run on one of five harnesses: the built-in loop (`packages/agent`, over OpenRouter or AnonRouter), Claude Code, Codex, OMP, or Antigravity (chat only). With **New branch for every session** turned on, each session works in its own git worktree on a `ucch/{hash}` branch, so `main` and other sessions are not touched. It is off by default. The built-in loop's tools (`read_file`, `edit_file`, `glob`, `grep`, `bash`, …) are confined to the project directory: no symlinks out, no writes into `.git`, commands as argv arrays. There is deliberately **no push tool**: agents can commit; only a person pushes. Per-turn checkpoints and revert are specified in the protocol but not built yet ([`spec.md` Open work](documentation/spec.md#open-work)).

### Research

The **+** menu in the chat has a **Research** toggle. While it is on, each message runs a research turn instead of a coding one: the same loop, with a different prompt and a different tool set, in a fixed order of escalation.

1. **Find** — `research_search` is [Perplexity Sonar](https://openrouter.ai/perplexity/sonar) through OpenRouter, billed to your own key like any other model. One call returns an answer, the URLs it drew on, and a line on each.
2. **Read** — `research_read` is a [Crawl4AI](https://github.com/unclecode/crawl4ai) server: a headless-browser crawler that returns a page as markdown, fast enough to run on several URLs at once. Every URL goes through it first.
3. **Browse** — `research_browse` is a [Browser Use](https://browser-use.com) agent, a model driving a real browser. `research_read` escalates to it on its own when the crawler hits a bot check, a login wall or a 403, and the model can send it directly to a page that needs clicking through.

Set `CRAWL4AI_URL` and `BROWSER_USE_API_KEY` to enable the second and third steps (`docker run -d -p 11235:11235 --shm-size=1g unclecode/crawl4ai` is the crawler); without them the tools say what is missing rather than failing obscurely.

On the native harness the research *is* the turn. On **Claude Code or Codex** — which bring their own tools — a research message runs in two phases under one turn: the pipeline runs first on OpenRouter, using the default model from Settings (or the server's `DEFAULT_MODEL`), and writes a brief; the CLI is then given your message with the brief appended as source material. The brief is recorded as a `context.injected` event and the phase's cost is folded into the turn's usage. The toggle works on any thread, including one that has been running under a CLI for a while.

### Documentation

Beside Research in the **+** menu (or `/documentation`) is **Documentation**: a mode for creating, editing and reading documents — mostly PDF, DOCX and DOC. Only one mode is on at a time.

The model writes content and the templates own layout. A new document is Markdown with `type:` in its front matter (`report`, `spec`, `api-reference`, `proposal`, `runbook`, `memo`). Each type is a preset over one Typst template in `packages/agent/doc-kit/templates/base.typ`, so the model never sets margins, fonts or colours. The turn gets typed tools instead of a shell:


| tool                       | does                                                                                                                                            |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `doc_read`                 | text, headings, tables and figures of a .pdf/.docx/.doc, with paragraph anchors                                                                 |
| `doc_inspect`              | renders pages (or pulls out embedded figures) and asks a vision model (`DOC_VISION_MODEL`) a question, or reviews layout against a fixed rubric |
| `doc_edit`                 | in-place .docx edits that keep the document's styles; PDF forms, pages and metadata                                                             |
| `doc_render`               | Markdown → Pandoc → Typst → PDF (or .docx/.html); `mermaid`,`dot`and \`\`\`\`vega-lite\` fences become figures                                  |
| `doc_diagram`, `doc_chart` | one diagram or chart to SVG/PNG, cached by content                                                                                              |
| `doc_check`                | the deterministic checks: page budget, embedded fonts, links, overflow, captions, outline                                                       |
| `doc_skill`                | loads one of the skills in `doc-kit/skills/` (planning, style, rendering, diagrams, charts, layout QA, citations, accessibility, editing)       |


A new document runs render → `doc_check` → `doc_inspect` → patch → re-render, with at most two review rounds. Three failed renders of one file stop the repair loop. On **Claude Code or Codex**, the message is handed over with the same rules and the scripts' paths, for the CLI to run with its own shell.

The toolchain is in the server image. To run it locally you need pandoc ≥ 3, typst, poppler-utils, LibreOffice, graphviz, `@mermaid-js/mermaid-cli`, and a Python with the kit's packages:

```bash
python3 -m venv ~/.ucch-doc-venv
~/.ucch-doc-venv/bin/pip install python-docx==1.1.2 pypdf==5.1.0 pdfplumber==0.11.4 vl-convert-python==1.7.0
# then set DOC_PYTHON to that venv's absolute path, e.g. /home/you/.ucch-doc-venv/bin/python, in .env
```

Running `DOC_PYTHON=… pnpm test` also runs the scripts' own tests, which are skipped without it.

### Code index

Every project gets a code index, so an agent finds code with fewer tokens and fewer greps ([`plan7.md`](documentation/plan/plan7.md)). The index is [codebase-memory-mcp](https://github.com/DeusData/codebase-memory-mcp) (CBM): a static binary that parses the code with tree-sitter into a symbol and call graph in SQLite. All four harnesses get the same seven read-only tools. They run beside `grep` and `read`, never instead of them:


| tool                | does                                                                                                                                            |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `code_search`       | symbols by name or pattern, and text in the code: `file:line`, kind, qualified name, signature                                                  |
| `code_symbol`       | one symbol's source, with its callers and callees                                                                                               |
| `code_outline`      | a file's or folder's symbols, without reading it                                                                                                |
| `code_trace`        | the call or data-flow path from or to a symbol (depth ≤ 5)                                                                                      |
| `code_architecture` | the project's map: entry points, modules, communities                                                                                           |
| `code_impact`       | the callers (and tests) a change to these files or symbols reaches                                                                              |
| `code_links`        | in a project workspace, the links between its projects: which screen of the mobile app calls `GET /users/{id}`, and which API handler serves it |


- **One client, the server.** The server is CBM's only client. It runs one MCP session and one daemon, private to `CODE_INDEX_ROOT`, with an explicit environment: no credentials, no real home, and a `curl` stub that keeps CBM's update check on the machine. Agents never talk to CBM. Native gets the tools from its registry, Claude Code and Codex through the OMP bridge, and OMP as host tools. The server answers every call.
- **Isolation.** A session sees only its own workspace's projects. A `project` argument is a project *name* from that workspace. Every path in an answer must be inside that project, and every cross-project link must have both ends in the workspace.
- **What is indexed.** Each project's main checkout, never a session worktree. Files the session has changed are marked in the answers ("read the file for current code"), and `code_search` also greps those files. The index never hides the agent's own edits.
- **When.** A project is indexed when it is cloned. It is reindexed when its default branch moves (a check every 5 minutes, and after a session settles), or when someone presses **Reindex**. A failed reindex leaves the previous index serving.
- **Settings.** **Workspace settings → Harness subscription → Code index** has the switches (index this workspace, link its projects), each project's state and a Reindex button, plus the **Project links** panel. Switching a workspace's index off deletes its indexes. **Settings → Admin → Usage &amp; resources → Code index** has the server's switch, the memory, file, time and concurrency limits, the mode, the per-harness switches, the disk use and the job queue. The session header shows whether the index is ready.
- **Measuring it.** The usage report compares turns with and without the tools per harness: tokens, tool calls, Read/Grep/Glob calls, errors and cost. `npx tsx scripts/code-index-ab.ts run` runs a fixed task set both ways (see its header).

The image pins the binary (`CBM_VERSION`, `CBM_SHA256`). Locally, put `codebase-memory-mcp` on the `PATH`, or set `CODE_INDEX_BIN`, and set `CODE_INDEX_ROOT` to a directory you own. Without the binary, the feature reports "unavailable" and nothing else changes.

---

## Running it locally

### Requirements

Node 22+, Docker. pnpm comes through corepack. For the agent's document generation, `pandoc` and `typst` on PATH (the server image installs both; locally, `sudo pacman -S pandoc-cli typst`, `brew install pandoc typst`, or your distribution's equivalent).

### One line

```bash
corepack enable && pnpm dev:up
```

([`scripts/dev.sh`](scripts/dev.sh)) does, in order:

1. creates `.env` from `.env.development.example` if there isn't one, with a fresh `SECRET_KEY` and `DATABASE_URL` pointing at the dev database;
2. `pnpm install`;
3. starts PostgreSQL on `localhost:55432` and a dev MySQL on `localhost:53306` (user/password `dev`) from [`docker-compose.dev.yml`](docker-compose.dev.yml) and waits until they are healthy (if you already have the older `ucch-pg-dev` container, it starts that one instead of the compose PostgreSQL, so your data stays);
4. runs the API server (:3001) and the web UI (:3000) with hot reload. Migrations apply on server boot.

Open [**http://localhost:3000**](http://localhost:3000). Ctrl-C stops the app; `pnpm dev:down` stops the database too.

**Inside a UCCH project container** (no Docker, the host owns 3000/3002/3100, and the shell inherits the host's production settings), use `pnpm dev:nested` instead ([`scripts/dev-nested.sh`](scripts/dev-nested.sh)): it drops the inherited variables, loads `.env`, and runs the server on :4001 serving the UI from `next dev` on :4000, with collab on :4002. Preview port 4001.

The defaults in `.env.development.example` are for local work; `.env.example` is the production file for Dokploy. To run the two services in separate terminals instead, use `pnpm --filter @ucch/server dev` and `pnpm --filter @ucch/web dev`.

### Signing in

The server seeds a default account on first boot:


|              |                               |
| ------------ | ----------------------------- |
| **Email**    | `admin@example.com`           |
| **Password** | `ucch-dev-password`           |


Set by `DEFAULT_USER_EMAIL` / `DEFAULT_USER_PASSWORD`. The account is only created when that email is unused, so restarting never resets a password you have changed — and **changing it in `.env` later has no effect.** Change the password under **Settings → Account** before exposing the server.

There are three ways to authenticate, and the server refuses to start unless at least one is configured, somebody has a password, or its first setup is still to be done — a server nobody can enter is a startup error, not a runtime surprise:

- **Password** — the seeded account above
- **GitHub OAuth** — the "Continue with GitHub" button, once `GITHUB_CLIENT_ID`/`SECRET` are set
- **`DEV_AUTH_BYPASS=true`** — skips authentication entirely and treats every request as a fixed local user. Handy for protocol work; the server **refuses to start** with it enabled when `NODE_ENV=production`, because an unauthenticated harness holding a Docker socket is a root shell on the host.

### Local wildcard domains

`*.ucch.localhost` resolves to `127.0.0.1` automatically on Linux, so live-preview subdomains work locally with no `/etc/hosts` entries (`PUBLIC_PREVIEW_PORT=3001`).

### Checks

```bash
pnpm test                        # every unit test (vitest, from the root)
pnpm typecheck                   # every package
pnpm lint                        # oxlint, @cloudflare/oxlint-config (oxlint.config.ts)
```

For an end-to-end check against the built image, see `scripts/smoke-container.sh`.

### About previews

Three different things share the word "preview":

- **Previewing your work on UCCH itself** — that's the local run above.
- **The live preview** (`p{port}-{hash}.ucch.example.com`) of a dev server you started in a project's terminal — described above, and working.
- **Published previews** (`pv-{hash}.ucch.example.com`), where UCCH builds a project from a specific commit into a frozen copy you can share. Not implemented yet; see [`documentation/spec.md` Open work](documentation/spec.md#open-work).

---

## Deploying on Dokploy

UCCH deploys as **one container**: a Dokploy **Application** that Dokploy builds from the [`Dockerfile`](Dockerfile), with one port, one volume and one click to deploy. Inside it, [s6-overlay](https://github.com/just-containers/s6-overlay) starts and supervises:


| Service    | What it is                                                                                                                                                                                  | Where            |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| `server`   | API, WebSocket, terminals, agent workers, **and the public port**: it serves `/api` and `/ws` itself and streams everything else to the UI ([`web-proxy.ts`](apps/server/src/web-proxy.ts)) | `0.0.0.0:3000`   |
| `web`      | Next.js UI (standalone build)                                                                                                                                                               | `127.0.0.1:3100` |
| `postgres` | PostgreSQL 16: the harness's own data (database `ucch`) and a `dev` user for your projects. Skipped when `DATABASE_URL` is set                                                              | `127.0.0.1:5432` |
| `mysql`    | MariaDB for projects' MySQL dev databases, **only with `ENABLE_MYSQL=true`**                                                                                                                | `127.0.0.1:3306` |


Everything stateful lives under **`/data`**: `postgres/`, `mysql/`, `workspaces/` (project files), `creds/` (CLI logins), `secrets/` (generated passwords and keys) and `backups/`. You don't generate passwords, wire services together or write Traefik config.

### 1. Before you start

- An **x86\_64** VPS with Dokploy installed (`curl -sSL https://dokploy.com/install.sh | sh`), ports 80 and 443 open. 2 vCPU / 4 GB RAM is comfortable (the build compiles Next.js). ARM hosts are not supported: the image downloads amd64 builds of pandoc, typst, s6-overlay and OMP, and the build stops early on anything else.
- A domain for UCCH, e.g. `ucch.example.com`, with a DNS **A record** pointing at the VPS. For live previews also add `*.ucch.example.com` (see [Live previews](#live-previews-optional-one-time)). On Cloudflare, set both to **DNS only** (grey cloud).
- This repository on GitHub (or any Git URL Dokploy can reach).

### 2. Deploy

1. **Projects → Create Project** → `ucch`.
2. Inside it: **Create Service → Application**. **Provider**: this repository, branch `main`. **Build Type**: **Dockerfile**, path `Dockerfile`, context `.`. The last stage, `app`, is the default; leave **Docker Build Stage** empty or set it to `app`.
Optional **Build-time Arguments**, compiled into the image (changing one needs a rebuild, not a restart): `NEXT_PUBLIC_TLDRAW_LICENSE_KEY` (tldraw's licence, for the notes whiteboard and the Design board; required on an https domain, where tldraw hides the board a few seconds after it opens without one. tldraw.dev offers a free hobby key for non-commercial use), `BUILD_ID` (any build name, e.g. a commit sha: open tabs offer to reload when it changes), `NEXT_PUBLIC_PWA=1` (the service worker).
3. **Environment**: paste [`.env.example`](.env.example). Nothing in it is required: a new server asks for its domain and first account in the browser. To decide them here instead, set **`ROOT_DOMAIN`**, `DEFAULT_USER_EMAIL` and `DEFAULT_USER_PASSWORD`.
4. **Domains**: add your domain, e.g. `ucch.example.com` → container port **3000**, HTTPS on, certificate Let's Encrypt.
5. **Advanced → Volumes**: a volume mounted at **`/data`**.
6. **Advanced → Swarm Settings → Update Config**: set **`Order` to `stop-first`**. **This matters**: the default start-first rollout would run two containers, so two PostgreSQL servers, on one data directory, and corrupt it.
7. **Deploy**. The first build takes \~10 minutes; later ones reuse BuildKit's cache. Turn on **Auto Deploy** (or add Dokploy's webhook to the GitHub repository) to deploy on every push to `main`.

`docker build .` builds the same image anywhere else.

The image also carries [OMP](https://omp.sh) (oh-my-pi), the agent that is taking over the "Custom" provider ([`documentation/architecture.md` §7](documentation/architecture.md#7-agent-providers)). It is the pinned release binary in `/opt/omp`, checked against its SHA-256, with its native modules unpacked once at build time (`PI_NATIVES_DIR`); the build arguments `OMP_VERSION` and `OMP_SHA256` move the pin together. It adds about 390 MB and is off until `OMP_ENABLED=true`.

#### Alternative: a prebuilt image from CI

To keep builds off the VPS, [`image.yml`](.github/workflows/image.yml) builds the image on every commit to `main` that passes CI ([`ci.yml`](.github/workflows/ci.yml)) and pushes it as `ghcr.io/<owner>/ucch:<sha>` and `:main` (the owner in lower case). Run **Actions → Image → Run workflow** once so the first image exists, then:

- In step 2, choose **Provider: Docker**, image `ghcr.io/<owner>/ucch:main`, with registry credentials: **Registry URL** `ghcr.io`, your GitHub username, and a [personal access token](https://github.com/settings/tokens) with only `read:packages`. Build-time arguments become the repository variable `NEXT_PUBLIC_TLDRAW_LICENSE_KEY`; `BUILD_ID` is set to the commit.
- Copy the application's deploy webhook (**Deployments → Webhook**) into the GitHub Actions secret **`DOKPLOY_DEPLOY_WEBHOOK`**, so every pushed image is deployed. Without it the image is pushed and you press **Deploy**.
- To roll back, point the application at an older `ghcr.io/<owner>/ucch:<sha>`.

Check it:

```bash
curl -s https://ucch.example.com/health                                 # {"status":"ok",...,"db":"ok","web":"ok"}
curl -o /dev/null -w '%{http_code}\n' https://ucch.example.com/api/me   # 401 (server reached, no session)
```

Database migrations run automatically every time the server starts.

### 3. First sign-in

Open your domain. A new server with no `ROOT_DOMAIN` shows its setup page. Enter:

- the **setup code** from the end of the server's log (**Logs** in Dokploy, or `docker logs <container>`). It changes on every restart.
- your **domain** or subdomain. UCCH checks that it reaches this server, for the app and for live previews, and lets you save it either way.
- the **email and password** of the first admin.

Change the domain later under **Settings → Admin → Integrations → Server address**. `ROOT_DOMAIN` or `PUBLIC_WEB_ORIGIN` in the environment always wins over the saved one, and makes that setting read-only. **Locked out by a wrong domain?** Set `ROOT_DOMAIN` (and `PUBLIC_SCHEME=https`) and restart.

A server that already has accounts never shows the setup page.

**With `ROOT_DOMAIN` set**, there is no setup page. Open `https://<ROOT_DOMAIN>` and sign in with `DEFAULT_USER_EMAIL` (default `admin@<ROOT_DOMAIN>`) and `DEFAULT_USER_PASSWORD`. If you left the password blank, one was generated. Read it from the container's terminal in Dokploy (or `docker exec <container> …`):

```bash
cat /data/secrets/default_user_password
```

The account is created on the first boot only, so changing these variables later does not reset it. Then add your OpenRouter key under **Settings → AI Provider**.

Optional GitHub sign-in: create an OAuth App with callback `https://<ROOT_DOMAIN>/api/auth/github/callback`, set `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`, and list who may sign in with `GITHUB_ALLOWED_USERS` (logins) and/or `GITHUB_ALLOWED_ORGS` (organisations), then redeploy. With neither set, GitHub sign-in only admits accounts that already exist — every account gets a shell, so new sign-ups are closed by default.

### Generated secrets

On every start, [`init-secrets`](deploy/s6/scripts/init-secrets) makes sure `secret_key`, `postgres_password`, `dev_db_password` and `default_user_password` exist in `/data/secrets` (the last one not on a new server that is set up in the browser). It only writes a file that is missing, so restarts keep the values the database was initialised with. A variable of the same name in the Environment tab takes precedence; use that only to carry over an existing install. **Without `secret_key`, stored API keys can't be decrypted**, so it is in every backup.

### Who can sign in

**Only give accounts to people you trust with the server itself.** The terminal, the agent's `bash` and the preview dev servers run in the container as its unprivileged `node` user. They cannot read the databases' files or `/data/secrets` (the server reads its secrets as root, then drops to `node`), but anyone who can open a terminal can read every other user's workspace and CLI credentials under `/data`. Keep `GITHUB_ALLOWED_USERS` / `GITHUB_ALLOWED_ORGS` tight. Isolating users from each other needs a separate UID or container per project, which isn't built yet.

### Development databases

Your projects (their terminals, dev servers and agents run inside the container) reach the databases on loopback. Use the `dev` user, never the harness's own `ucch` database. The `dev` user can't even connect to it.


| Engine                           | Host        | Port | User  | Password                 | Default DB |
| -------------------------------- | ----------- | ---- | ----- | ------------------------ | ---------- |
| PostgreSQL                       | `127.0.0.1` | 5432 | `dev` | in each project's `.env` | `dev`      |
| MySQL (with `ENABLE_MYSQL=true`) | `127.0.0.1` | 3306 | `dev` | same                     | `dev`      |


The `dev` user may create as many databases as you like on both servers; add them in the UI under **Database → New connection**. Nothing is published outside the container; `psql` and `mysql` clients are installed for the terminal. To use database servers of your own instead, set `DEV_POSTGRES_URL` / `DEV_MYSQL_URL` (and `DATABASE_URL` for the harness itself); the embedded engines then stay off.

### Scaling

**One container, one replica.** Live terminals, project files, the event bus behind every WebSocket, the background workers and the database all live in it. Scale it vertically: give the VPS (or the application, under **Advanced → Resources**) more CPU and RAM. Agent turns are mostly waiting on model APIs, so one container handles many concurrent sessions. Tune the embedded PostgreSQL, or move it out with `DATABASE_URL`.

**Container limits.** In Dokploy → **Advanced → Resources**: memory limit **7168 MB**, memory reservation **4096 MB**, no CPU limit (and memory + swap equal to the memory limit, if your Dokploy version shows it). The kernel then kills inside the container rather than the VPS's own services, and what it kills first is what the settings below mark.

**Runtime settings.** Each has a default for an 8 GB VPS and is set in the application's environment:


| Variable                                                                     | Default                             | What it is                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SERVER_HEAP_MB` / `WEB_HEAP_MB`                                             | `1536` / `1024`                     | The server's and the web app's heap limits, given to `node` as `--max-old-space-size` (never through `NODE_OPTIONS`, which would reach users' shells). About twice the peak under load; set too low, the process restarts in a loop.                                                                                                                                                                                                                                |
| `COLLAB_HEAP_MB` / `COLLAB_MAX_DOCS`                                         | `512` / `200`                       | The collab service's heap limit, and how many documents it holds open at once; past that, opening another is refused until one unloads (30 s after its last editor leaves).                                                                                                                                                                                                                                                                                         |
| `COLLAB_PORT`                                                                | `3002`                              | The collab service's loopback port. The server passes `/collab` to it, at `COLLAB_UPSTREAM` (`http://127.0.0.1:3002`).                                                                                                                                                                                                                                                                                                                                              |
| `DB_POOL_MAX`                                                                | `20`                                | Database connections the server opens at most.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `ENGINE_MAX_PARALLEL`                                                        | `8`                                 | Commands handled at once, each on a different project. At most `DB_POOL_MAX − 4`, or the server refuses to start.                                                                                                                                                                                                                                                                                                                                                   |
| `LOG_LEVEL`                                                                  | `info` (`debug` outside production) | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent`.                                                                                                                                                                                                                                                                                                                                                                                                     |
| `LOG_SLOW_MS`                                                                | `1000`                              | Requests are not logged one by one: only those slower than this, and every 5xx. `/metrics` counts them all.                                                                                                                                                                                                                                                                                                                                                         |
| `CHILD_OOM_ADJ` / `CHILD_NICE`                                               | `800` / `10`                        | What everything the server starts for someone (CLIs, the agent's tool calls, dev servers) runs with: an `oom_score_adj` (higher is killed sooner) and a `nice` value, plus the lowest best-effort I/O priority. Terminals, and so what you run in them, get at most `500` and `5`. The server and PostgreSQL keep `0`, so a runaway dev server is killed first. Without `choom`, `nice` or `ionice` children run at the server's own priority, and the log says so. |
| `PG_SHARED_BUFFERS`                                                          | `512MB`                             | On a 2–4 GB VPS, `256MB`.                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `PG_EFFECTIVE_CACHE_SIZE`                                                    | `3GB`                               | A planner hint; on a 2–4 GB VPS, `768MB`.                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `PG_WORK_MEM`                                                                | `8MB`                               | Per sort or hash, per connection.                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `PG_MAINTENANCE_WORK_MEM`                                                    | `128MB`                             | Index builds and vacuum.                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `PG_MAX_CONNECTIONS`                                                         | `200`                               | Shared with the projects' dev servers.                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `PG_RANDOM_PAGE_COST` / `PG_EFFECTIVE_IO_CONCURRENCY`                        | `1.1` / `200`                       | For an SSD.                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `PG_JIT`                                                                     | `off`                               | Short queries pay JIT's start-up for nothing.                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `PG_WAL_COMPRESSION` / `PG_MAX_WAL_SIZE` / `PG_CHECKPOINT_COMPLETION_TARGET` | `on` / `2GB` / `0.9`                | Fewer, smoother checkpoints.                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `PG_IDLE_IN_TRANSACTION_TIMEOUT`                                             | `5min`                              | A transaction left open this long (a stuck dev server's) is ended.                                                                                                                                                                                                                                                                                                                                                                                                  |
| `RUNTIMES_ROOT`                                                              | `runtimes` beside `CREDS_ROOT`      | Where per-project PHP, Composer, Node, Bun, .NET and Rust versions are downloaded and linked.                                                                                                                                                                                                                                                                                                                                                                       |
| `RUNTIMES_AUTO_INSTALL`                                                      | `true`                              | Download the version a project's `.agent/runtimes.json` asks for when it is missing (and PHP at boot). Off, only the Environment tab's Install downloads.                                                                                                                                                                                                                                                                                                           |
| `FRAMEWORK_SCAFFOLD`                                                         | `on`                                | Let the New Project dialog generate a framework's starter (`composer create-project`, `create-next-app`, `dotnet new`, `cargo init`, …). Set `off` without outbound registry access.                                                                                                                                                                                                                                                                                |
| `PEER_REVIEW_MAX_COST_USD`                                                   | `2.00`                              | The most one `@reviewer` run may spend across its reviewers; past it the run is stopped and its card says so.                                                                                                                                                                                                                                                                                                                                                       |
| `COUNCIL_MAX_COST_USD`                                                       | `5.00`                              | The most one `@council` may spend across its members and rounds.                                                                                                                                                                                                                                                                                                                                                                                                    |


**Alerts.** The server watches itself and logs at error when the container has used more than 85% of its memory limit for 2 minutes, the event loop's p99 has been above 200 ms or the engine queue's wait p99 above 500 ms for a minute, or the kernel OOM-killed a process. Set `ALERT_WEBHOOK_URL` to also have each POSTed as JSON, the message in `text`, to [ntfy](https://ntfy.sh) or a Slack-compatible webhook. Each condition alerts at most once per 15 minutes. It also alerts when an agent or run needs a person (its provider is still down after every automatic try, it got stuck again, or it made no progress), when restarts left sessions stopped, and when the server restarted after a crash. These name no session, only its link, and come at most once per session every 15 minutes. Prometheus and Grafana scraping `/metrics` stay optional.

**CPU and memory limits.** Workspace Settings → **Server resources** shows the server's CPU and memory, read every few seconds (CPU from the cgroup's `cpu.stat` over its `cpu.max` quota, or `/proc/stat`; memory without reclaimable cache), and sets a server-wide limit for each. With the limits on, the server pauses agents rather than running out. Over the CPU limit for the sustain time (default 30 s), the newest running agent is frozen (its process group stopped; a native turn waits at its next step), one per sample, never the last one running. Agents thaw, oldest first, once CPU is below the limit by the resume margin. Over the memory limit, new turns wait; if it stays over, the newest turn is stopped safely and continued on its own session once there is room. Paused sessions read **Paused** in the sidebar and can be resumed at once from the chat. Who may change the limits: the accounts in `SERVER_ADMIN_EMAILS` (comma-separated), or, unset, any workspace owner or admin. `AGENT_MEMORY_PAUSE_PERCENT`, when set, stays a ceiling on the memory limit.

**After a crash.** A running turn saves what it has streamed every 5 s (`threads.inflight`). On the next start, each turn the crash cut off keeps that text as a partial message, is closed as interrupted, and continues on its own session a few seconds later, spaced apart and through the same limits. A thread cut off three times within 30 minutes is not continued again automatically. Long tasks also keep a spec and todo list in `.agent/progress/<session>.md`, which the agent ticks as it goes and reads first after a restart, a pause or a model switch.

**Seeing where the time goes.** `/metrics` reports the server's own numbers in the Prometheus text format: event-loop delay, memory and GC, the engine queue, WebSocket connections, subscriptions and frames, HTTP latency by route, requests to the web app by kind (`document`, `rsc`, `rsc_prefetch`, `static`) with Next's latency, `/api/bootstrap` calls from server renders and from browsers, Postgres connections, and every 15 s the container's memory and CPU by service (`server`, `web`, `postgres`, `mysqld`) and by kind of process the server started (`claude`, `shell`, `git`, `other` for dev servers, …) beside the cgroup's own figures and OOM kills. Browsers add what people actually waited for, by page template (`web_vital_seconds`, `web_vital_cls`): LCP, INP, CLS and TTFB, a link click to the new page painted (`nav-skeleton`) and to its skeletons gone (`nav-content`), a streamed token to its paint (`frame-to-paint`) and a terminal key to its echo (`keystroke-to-echo`). Only those numbers are kept, never who sent them; the image's build argument `NEXT_PUBLIC_VITALS_SAMPLE_RATE` (0–1, default 1) is the share of page loads that report. `LOG_RESOURCE_SAMPLES=true` also logs each of those samples. Without `METRICS_TOKEN` it answers only from inside the container (`docker exec <container> curl -s localhost:3000/metrics`); with it, any caller presenting `Authorization: Bearer <token>`. The embedded PostgreSQL loads `pg_stat_statements` and logs every statement slower than `PG_LOG_MIN_DURATION_MS` (default `500`; `-1` turns the log off) to the container's log. `bash scripts/pg-top.sh` prints the top 20 statements by total time and by calls (`--reset` zeroes the counts first, so reset, do the thing, then read). With `DATABASE_URL` pointing at a server of your own, enable the same once by hand: start that server with `shared_preload_libraries=pg_stat_statements` (plus, optionally, `pg_stat_statements.track=top`, `track_io_timing=on` and `log_min_duration_statement=500`), restart it, then as a superuser, in the harness's database:

```sql
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
GRANT pg_read_all_stats TO <the harness's role>;
```

and point the script at it with `PG_TOP_PSQL='psql <that DATABASE_URL>' bash scripts/pg-top.sh`.

### Docker for agents (optional)

Agents and terminals can run `docker` and `docker compose` on the host through the **Docker gateway** (see [architecture §8.5](documentation/architecture.md)). It labels every container with the project and session that started it, refuses privileged containers and mounts outside the project, and caps each one at 2 GB / 2 CPUs by default. You see and control them under **Settings → Admin → Usage → Docker containers**. `docker-compose.yml` already runs it. On Dokploy, add two more services:

1. **`docker-proxy`**: image `tecnativa/docker-socket-proxy`, mount `/var/run/docker.sock:/var/run/docker.sock:ro`, and set the environment from `docker-compose.yml`.
2. **`docker-gateway`**: this repository's Dockerfile, with the command `node --enable-source-maps /app/server/dist/docker-gateway.mjs` and the environment `DOCKER_PROXY_URL=tcp://docker-proxy:2375`. Mount the UCCH application's data volume at `/data` **read-only**: the gateway reads its secret from it, finds the volume's host path, and locks every container that mounts it.
3. On the UCCH application, set `DOCKER_GATEWAY_URL=tcp://docker-gateway:2375`. Use the gateway service's hostname on the shared network. The secret is generated into `/data/secrets` on first start.

Without these, the usage page shows Docker as not connected and nothing else changes.

### Research crawler (optional)

Run [Crawl4AI](https://github.com/unclecode/crawl4ai) as its own Dokploy service (image `unclecode/crawl4ai`) and set `CRAWL4AI_URL` (and `CRAWL4AI_API_TOKEN`). `BROWSER_USE_API_KEY` adds the escalation agent.

### Live previews (optional, one-time)

A project's running dev server is shown at `https://p{port}-{hash}.<ROOT_DOMAIN>`, served by the same container. That needs the `*.<ROOT_DOMAIN>` DNS record and a **wildcard certificate**, which Let's Encrypt only issues through a DNS challenge. Everything else works without this step.

On Cloudflare, the `*.<ROOT_DOMAIN>` record **must be DNS only (grey cloud)**. Cloudflare's free Universal SSL certificate covers `*.<zone>`, one level deep, so a proxied `p8000-{hash}.ucch.<zone>` has no certificate at the edge. The browser then fails with `SSL_ERROR_NO_CYPHER_OVERLAP` before the request reaches UCCH.

With Cloudflare:

1. Cloudflare → **My Profile → API Tokens → Create Token → Edit zone DNS**, limited to your zone.
2. Dokploy → **Settings → Web Server → Traefik → Environment**: add `CF_DNS_API_TOKEN=<token>`.
3. Same place, **File System → `traefik.yml`**: next to the existing `letsencrypt` resolver add
   ```yaml
         certificatesResolvers:
           letsencrypt-dns:
             acme:
               email: you@example.com
               storage: /etc/dokploy/traefik/dynamic/acme-dns.json
               dnsChallenge:
                 provider: cloudflare
   ```
4. Route the preview hosts to the application. If your Dokploy version accepts a wildcard domain, add `*.<ROOT_DOMAIN>` → port 3000 with the `letsencrypt-dns` resolver. Otherwise add a file under **File System → `dynamic/`**, e.g. `ucch-previews.yml`, with the application's service name from its **General** tab:
   ```yaml
         http:
           routers:
             ucch-previews:
               rule: HostRegexp(`^p[0-9]+-[a-z0-9]{12}\.ucch\.example\.com$`)
               entryPoints: [websecure]
               service: ucch-previews
               tls:
                 certResolver: letsencrypt-dns
                 domains:
                   - main: ucch.example.com
                     sans: ["*.ucch.example.com"]
           services:
             ucch-previews:
               loadBalancer:
                 servers:
                   - url: http://<application service name>:3000
   ```
5. **Restart Traefik**. After a minute: `curl -vI https://anything.ucch.example.com 2>&1 | grep -i issuer` shows Let's Encrypt.

Other DNS providers work the same way with their own [Traefik provider name](https://doc.traefik.io/traefik/https/acme/#providers) and token variable.

### Day-to-day

- **Update**: push to `main` and Dokploy rebuilds and redeploys (with Auto Deploy on; otherwise press **Deploy**). To go back, revert the commit on `main` (or point the application at an older branch or tag) and deploy. The container gets `SIGTERM`; s6 stops the server first, with up to 60 s to finish and record in-flight work, then the UI and the databases.
- **Logs**: the application's **Logs** tab; every line is prefixed by its service.
- **Backups**: `docker exec <container> ucch-backup` writes a consistent `pg_dump` of the harness's database (and `dev`) plus `secret_key` to `/data/backups/<timestamp>/`, keeping the newest `BACKUP_KEEP` (7). Schedule it in Dokploy (**Schedules**) and copy `/data/backups` and `/data/workspaces` off the box. `/data/creds` holds per-user Claude/Codex CLI logins; don't copy it off the box. Restore with `ucch-restore /data/backups/<timestamp>`.
- **Security**: anyone who can sign in gets a shell inside the container (`AGENT_ALLOW_HOST_SHELL=true`). Only give accounts to people you trust. The Docker socket is deliberately not mounted.

### Migrating from the multi-container stack

The old multi-container Compose stack (separate `secrets`, `postgres`, `mysql`, `server` and `web` containers) moves over like this:

1. **Dump the old database**: `docker exec <old postgres> pg_dump -U ucch -Fc ucch > ucch.dump`.
2. **Carry `SECRET_KEY` over**: `docker exec <old server> cat /run/ucch-secrets/secret_key` and set it as `SECRET_KEY` in the new application's environment. **Without it, every stored API key and database connection is unreadable.**
3. Deploy the new application (above), then copy the dump in and restore it: `docker cp ucch.dump <container>:/data/ucch.dump && docker exec <container> ucch-restore /data/ucch.dump`.
4. Copy the old `workspaces` and `creds` volumes into `/data/workspaces` and `/data/creds` (`docker cp`, or a one-off container mounting both volumes); `init-dirs` gives them to `node` on the next start.
5. In your projects' `.env` files, the dev database host changes from `postgres` / `mysql` to `127.0.0.1`. Set `ENABLE_MYSQL=true` if any project uses MySQL, and dump and restore those databases the same way.
6. **Rollback**: nothing above touches the old volumes. Redeploy the old Compose service to go back.

### Try the production image locally

```bash
docker compose up -d --build                     # http://localhost:3000
docker compose exec ucch cat /data/secrets/default_user_password
bash scripts/smoke-container.sh                  # the end-to-end checks a deploy should pass
```

Stop with `docker compose down` (add `-v` to wipe all data).

---

## Use the OMP bridge in your own Claude Code

`packages/omp-bridge` is the MCP server UCCH gives its Claude Code and Codex turns. It lends them OMP's tools: `omp_task` subagents, `omp_symbols` / `omp_rename` code intelligence, `omp_codemod`, `omp_debug`, `omp_review`, memory and handoff briefs ([`documentation/reference.md`](documentation/reference.md#ucchomp-bridge-packagesomp-bridgesrc)). It runs just as well in a personal Claude Code session on this machine, outside UCCH.

**Needs:** `omp` (18.14.1, the version UCCH pins) on the `PATH` and an OpenRouter key. Every call is billed to that key, and Claude Code itself stays on your subscription.

1. Build the bridge. This writes one self-contained file, `packages/omp-bridge/dist/omp-bridge.mjs`:
   ```bash
         pnpm --filter @ucch/omp-bridge build
   ```
2. Name the two models the tools use, in an OMP overlay. Most tools run on `smol`; `omp_debug` runs on `default`. Any OpenRouter ids will do:
   ```bash
         mkdir -p ~/.config/ucch
         cat > ~/.config/ucch/omp-bridge.yml <<'YAML'
         modelRoles:
           default: openrouter/anthropic/claude-sonnet-4.5
           smol: openrouter/google/gemini-3.8-flash
         YAML
   ```
3. Add it to Claude Code, for every project (`-s user`). Run this from the repository root so `$PWD` is right. The `--` ends Claude's options; `-e` would take the words after it otherwise.
   ```bash
         claude mcp add -s user omp \
           -e OPENROUTER_API_KEY=sk-or-... \
           -e UCCH_OMP_OVERLAY="$HOME/.config/ucch/omp-bridge.yml" \
           -- node "$PWD/packages/omp-bridge/dist/omp-bridge.mjs"
   ```

Start `claude` in a project and `/mcp` lists `omp`. The bridge works in the directory Claude Code was started in. Claude Code asks before each `omp_*` call unless you allow it.


| Variable                  | Default                    | What it does                                                                                                                                                                                                                     |
| ------------------------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPENROUTER_API_KEY`      | none (required)            | The key every call is billed to. It is the only credential the bridge's `omp` gets: any other key in the environment is dropped, and a call that would still see one is refused.                                                 |
| `UCCH_OMP_OVERLAY`        | none                       | An OMP config overlay passed with `--config`. It must name `modelRoles` `default` and `smol` unless your own OMP config already does.                                                                                            |
| `UCCH_OMP_BIN`            | `omp` on the `PATH`        | Which `omp` to run.                                                                                                                                                                                                              |
| `UCCH_OMP_AGENT_DIR`      | OMP's own (`~/.omp/agent`) | `PI_CODING_AGENT_DIR` for the calls.                                                                                                                                                                                             |
| `UCCH_WORKTREE`           | Claude Code's directory    | Where the calls run.                                                                                                                                                                                                             |
| `UCCH_OMP_TRUSTED`        | off                        | `1` turns on the language server and debugger (`omp_symbols`, `omp_rename`, `omp_debug`, and `lsp` in subagents). Set it only for repositories you trust: a repository's own LSP and debug-adapter config is a command OMP runs. |
| `UCCH_OMP_MEMORY`         | off                        | `1` offers `omp_recall` / `omp_retain`. It needs mnemopi memory in the overlay ([`spec.md` §8](documentation/spec.md#8-context-compaction-handoff-and-memory)).                                                                  |
| `UCCH_OMP_WEB_SEARCH`     | off                        | `1` lets a scout use OMP's `web_search`. It needs a search provider set up in OMP.                                                                                                                                               |
| `UCCH_BRIDGE_MAX_SECONDS` | `300`                      | `--max-time` for each call.                                                                                                                                                                                                      |
| `UCCH_BRIDGE_MAX_CALLS`   | `12`                       | Calls per bridge process. In a personal session that is per Claude Code session.                                                                                                                                                 |


Outside UCCH there is no scheduler to take a slot from: `UCCH_SCHEDULER_SOCK` stays unset, and only the call budget applies.

Whatever your overlay and OMP config say, each call adds its own overlay last (`packages/omp-bridge/src/guard.ts`). It denies OMP's subagents every tool the call did not ask for, so a `reviewer` gets no `bash`. It also turns off web search unless the call asked for it, OMP's tool-QA reports to qa.omp.sh, and telemetry export. And it stops OMP loading the repository's own skills, commands and MCP servers, or any other agent's config, Claude Code's included. Without that last part, a call would find this same `omp` server in your Claude Code config.

---

## Layout

```
apps/server            Fastify API, /ws gateway, event engine, reactors, terminals, preview proxy, collab service
apps/web               Next.js UI (Tailwind v4 + shadcn/ui)
apps/headless          the worker server: runs projects and agents on another machine
apps/desktop           UCCH Native, the desktop app
packages/protocol      zod schemas: commands, events, RPC frames, hostnames, roles, permissions
packages/db            Drizzle schema + migrations
packages/agent         the built-in agent loop, tool registry, tools, document kit
packages/providers     Claude Code, Codex, OMP and Antigravity adapters, process host
packages/omp-bridge    MCP server lending OMP's tools to Claude Code and Codex
packages/browser       the headless browser that agents share
packages/node-link     the connection between main and a worker server
packages/sync          file sync for desktop projects
packages/workspace-fs  file access for local and remote projects
deploy/                the single container's s6 services, init and backup scripts
scripts/               dev setup, load-test kit, OMP spike tooling, smoke test
tests/                 tests that span several packages
documentation/         the developer guide, architecture, specification and reference
```

## Further reading

**Start here**

- [Developer guide](documentation/guide/README.md): what each feature does, how it works and where its code is.
- [Architecture](documentation/architecture.md): the stack, structure, data model and every setting.
- [Specification](documentation/spec.md): every feature in detail, and what is unfinished.
- [Reference](documentation/reference.md): routes, commands, events and modules.
- [Solutions](documentation/solutions.md): problems met, and how they were solved.

**Using and running UCCH**

- [Public API and webhooks](documentation/api.md)
- [Worker servers](documentation/nodes.md): installing, placement, backups and failover.
- [Desktop app](documentation/native.md) and [remote access](documentation/connect.md) (remote access is turned off for now)
- [Deployment runbook](deploy.md)
- [Live metrics](documentation/metrics.md)

**Single subjects**

- [Agent coordination](documentation/agent-coordination.md): agents and messages across harnesses.
- [Workspace knowledge](documentation/workspace-knowledge.md): shared notes, search and what agents can read.
- [Agent browser](documentation/agent-browser.md) and [agent storage](documentation/agent-storage.md)
- [Subsystem notes](documentation/agent-reference.md): written for agents, useful to people too.
- [Code index comparison](documentation/code-index-comparison.md) and [type checking](documentation/type-checking.md)
