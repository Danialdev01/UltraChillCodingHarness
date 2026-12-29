# 2. How it fits together

Previous: [Getting started](01-getting-started.md) · [Guide contents](README.md) · Next: [Agents and sessions](03-agents-and-sessions.md)

Two ideas explain most of the code:

1. **The server does all the work.** The browser shows state and sends requests. It never runs anything.
2. **Project activity is stored as events.** Tables such as `threads` are built from them.

## The running system

```mermaid
flowchart TB
  browser["Browser"]
  subgraph box["One container, one public port"]
    server["server<br/>Fastify: API, WebSocket, agents,<br/>terminals, preview proxy"]
    web["web<br/>Next.js pages"]
    collab["collab<br/>shared editing"]
    db[("PostgreSQL")]
    children["Child processes<br/>shells, git, agent CLIs,<br/>your dev servers"]
    files[("Project files")]
  end
  outside["Outside services<br/>AI providers, Git hosts"]

  browser -->|"API and /ws"| server
  browser -->|"preview address"| server
  server -->|"pages"| web
  server -->|"/collab"| collab
  server --> db
  collab --> db
  server --> children
  children --> files
  server --> files
  server --> outside
  children --> outside
```

Only the server is public. It passes page requests to `web` and editing connections to `collab`. [Architecture §1](../architecture.md#1-the-system-at-a-glance) has the full picture.

## The packages

An arrow means "depends on".

```mermaid
flowchart LR
  subgraph apps
    webapp["web"]
    server["server"]
    headless["headless"]
    desktop["desktop"]
  end
  subgraph packages
    protocol["protocol"]
    db["db"]
    agent["agent"]
    providers["providers"]
    browser["browser"]
    bridge["omp-bridge"]
    link["node-link"]
    sync["sync"]
    fs["workspace-fs"]
  end

  webapp --> protocol
  desktop --> sync
  server --> agent & providers & db & browser & link & sync & fs & protocol
  headless --> providers & link & sync & fs & protocol
  bridge --> providers & browser & protocol
  agent --> browser & protocol
  fs --> link & protocol
  db --> protocol
  providers --> protocol
  link --> protocol
```

| Folder | Holds |
|---|---|
| `apps/server` | the API, the event engine, reactors, terminals, the preview proxy and the collab service |
| `apps/web` | the interface |
| `apps/headless` | what runs on a [worker server](06-databases-and-servers.md#worker-servers) |
| `apps/desktop` | the desktop app, [UCCH Native](../native.md) |
| `packages/protocol` | the shapes both sides share: commands, events, roles, host names |
| `packages/db` | the database schema and migrations |
| `packages/agent` | the built-in agent loop and its tools |
| `packages/providers` | adapters for Claude Code, Codex, OMP and Antigravity |
| `packages/omp-bridge` | a tool server that lends UCCH's tools to the CLI agents |
| `packages/browser` | the headless browser agents share |
| `packages/node-link` | the connection between main and a worker server |
| `packages/sync` | file sync for desktop projects |
| `packages/workspace-fs` | file access that works for local and remote projects |

`packages/agent` must not import the database or Fastify. In the browser, import values from `@ucch/protocol/plain`, so that zod is not sent to every page.

## From a click to an update

Pressing Enter in the composer takes this path:

```mermaid
sequenceDiagram
  participant B as Browser
  participant W as ws.ts
  participant E as engine.ts
  participant D as decide.ts
  participant P as PostgreSQL
  participant R as Reactors

  B->>W: command (thread.send)
  W->>E: dispatch, after a permission check
  E->>P: load the current state
  E->>D: decide(state, command)
  D-->>E: events, or a refusal
  E->>P: one transaction: events and tables
  E-->>B: live update
  E-->>R: event, after the commit
  R->>R: do the work, such as running an agent
  R->>P: store what happened as more events
  R-->>B: live updates
```

What this means when you write code:

- **`decide()` has no side effects.** It does not read the database or the clock. Put rules there and test them with plain data.
- **Events and tables change together.** `applyProjection` in `engine.ts` runs in the same transaction as the insert into `events`.
- **Slow work belongs in a reactor.** It runs after the commit and records the real result as new events.
- **One project's commands run in order.** Different projects run in parallel.

### Not everything is an event

Members, notes, tasks, settings and database connections are ordinary tables behind REST routes. After a write, the server announces the change so that other tabs reload that data. `route-audit.ts` writes the matching line in the activity log.

Use a command when the change is part of a project's or session's history. Otherwise use a REST route.

## Live updates

Each browser tab has one WebSocket.

1. The tab swaps its sign-in cookie for a ticket that works once (`POST /api/ws-ticket`).
2. It opens `/ws` with the ticket and subscribes to topics, such as a project or a session.
3. The server replays recent events, then sends new ones.

In the browser, [`realtime.tsx`](../../apps/web/src/lib/realtime.tsx) holds the connection. [`realtime-cache.ts`](../../apps/web/src/lib/realtime-cache.ts) maps each event to the data that must reload. [`thread-store.ts`](../../apps/web/src/lib/thread-store.ts) keeps a session's messages, so a streamed word redraws only the end of the answer.

## The main tables

```mermaid
erDiagram
  users ||--o{ workspace_members : "belongs through"
  workspaces ||--o{ workspace_members : has
  workspaces ||--o{ projects : contains
  projects ||--o{ threads : has
  threads ||--o{ turns : has
  projects ||--o{ events : records
  threads |o--o{ events : records
  projects ||--o{ notes : has
  users ||--o{ project_tasks : writes
  workspaces ||--o{ database_connections : saves
```

This leaves most tables out. [Architecture §6](../architecture.md#6-data-model) lists them. The schema is [`schema.ts`](../../packages/db/src/schema.ts).

## Production

```mermaid
flowchart LR
  person["Browser"] -->|HTTPS| proxy["Traefik, run by Dokploy"]
  proxy -->|"app and preview addresses"| container["UCCH container, port 3000"]
  container --> volume[("/data volume<br/>projects, databases, secrets")]
  worker["Worker server, optional"] -->|"dials out over WebSocket"| proxy
```

Production is one container with one volume, so a backup of `/data` covers it. There is no separate container for each project. Everyone who can open a terminal shares the same system user, so give accounts only to people you trust. See [who can sign in](../../README.md#who-can-sign-in).

## Main files

| File | Role |
|---|---|
| [`apps/server/src/index.ts`](../../apps/server/src/index.ts) | starts the server and holds many routes |
| [`ws.ts`](../../apps/server/src/ws.ts) | the WebSocket gateway |
| [`engine.ts`](../../apps/server/src/engine.ts) | runs commands and updates tables |
| [`decide.ts`](../../apps/server/src/decide.ts) | the rules |
| [`eventstore.ts`](../../apps/server/src/eventstore.ts) | writes events with their sequence numbers |
| [`bus.ts`](../../apps/server/src/bus.ts) | hands events to sockets and reactors |
