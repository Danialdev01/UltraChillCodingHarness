# 6. Databases and servers

Previous: [Tasks, notes and knowledge](05-tasks-notes-knowledge.md) · [Guide contents](README.md) · Next: [Settings, API and administration](07-settings-api-admin.md)

"Server" has two meanings in the app:

- An **SSH server** is any machine you open a shell on. UCCH stores only how to reach it.
- A **worker server** is part of UCCH. It holds projects and runs agents.

## Database manager

### What it does

Save a connection to a PostgreSQL, MySQL or MariaDB server. The front page checks every connection and lists its databases. Each server, database and table then has its own row of tabs, much like phpMyAdmin.

![The orders table in the database manager, with its tabs, the grid and the list of tables on the right](../images/database-table.png)

### How it works

- Connections belong to the workspace. The password is encrypted and never sent back to the browser.
- Each request opens its own database connection and closes it afterwards.
- `db-manager/` has one adapter for PostgreSQL and one for MySQL behind a shared interface. What needs no adapter of its own (filters, batches, server pages, objects, operations) is in the files beside them, on one small session type. Table and column names are quoted. Values are bound or written as escaped literals; `filter-sql.ts` is the one place a filter becomes SQL.
- An edit is refused if the row changed since you loaded it. A paste or fill waits for **Save** and is written in one transaction.
- The grid in `components/data-grid` knows nothing about databases: it draws columns and rows and reports edits. `browse-tab.tsx` loads and saves. Query results use the same grid, read-only.
- Agents can use a saved connection. They may read freely, but SQL that may change data [asks a person first](03-agents-and-sessions.md#permission-requests).

This is not UCCH's own database. That one is described in [How it fits together](02-how-it-fits-together.md#the-main-tables).

## SSH servers

### What it does

**Terminal**, in the sidebar, opens shells on machines you reach over SSH, with their files beside them. An agent panel can work on the same machine.

![The Terminal section before any server is added](../images/ssh-hosts.png)

*This is the empty state. The guide's demo had no SSH server to connect to.*

### How it works

UCCH tests a connection before saving it and encrypts the password or key. It also remembers the machine's host key from the first connection, so a different machine at that address is refused. The agent asks before each command and file change unless you allow the whole conversation.

## Worker servers

### What it does

An administrator can add other machines to run workspaces, projects or sessions. People keep using the same site.

![The Servers page, listing only the main server](../images/worker-servers.png)

*Only the main server is shown. The warning appears because the demo ran over plain HTTP.*

### How it works

```mermaid
flowchart LR
  browser["Browser"] <--> main
  subgraph mainbox["Main"]
    main["UCCH server"] --- db[("Accounts, chats,<br/>notes, tasks")]
  end
  subgraph nodebox["Worker server"]
    node["apps/headless"] --- files[("Project files")]
    node --- procs["Agents, terminals, git"]
  end
  node -->|"opens one WebSocket to main"| main
```

- The worker connects to main, so it needs no open ports.
- It joins with a token that works once and expires after 15 minutes.
- The browser never talks to a worker. Main passes files, terminal output and agent events through.
- The database stays on main. Files and processes are on the worker.

When you write code that touches project files, go through `@ucch/workspace-fs` instead of `node:fs`. Otherwise it works only for projects on main.

[`nodes.md`](../nodes.md) covers installing, moving workspaces, second copies, failover and backups.

## Main files

| Area | Server | Web |
|---|---|---|
| Database manager | [`db-manager`](../../apps/server/src/db-manager), [`database-routes.ts`](../../apps/server/src/database-routes.ts) | [`components/database`](../../apps/web/src/components/database), [`components/data-grid`](../../apps/web/src/components/data-grid) |
| Agent database tools | [`agent-database.ts`](../../apps/server/src/agent-database.ts) | |
| SSH | [`ssh-hosts.ts`](../../apps/server/src/ssh-hosts.ts), [`ssh-routes.ts`](../../apps/server/src/ssh-routes.ts), [`remote-chat.ts`](../../apps/server/src/remote-chat.ts) | [`components/terminal`](../../apps/web/src/components/terminal) |
| Worker servers, main's side | [`nodes`](../../apps/server/src/nodes) | [`admin-servers-settings.tsx`](../../apps/web/src/components/admin-servers-settings.tsx) |
| Worker servers, worker's side | [`apps/headless`](../../apps/headless/src), [`packages/node-link`](../../packages/node-link/src) | |

## Tests

```bash
pnpm exec vitest run apps/server/src/db-manager apps/server/src/agent-database.test.ts
# Both engines for real, each on a throwaway server; without the URLs these are skipped
TEST_MYSQL_URL=mysql://user:pw@127.0.0.1:3307 TEST_PG_URL=postgresql://user:pw@127.0.0.1:5433 \
  pnpm exec vitest run apps/server/src/db-manager/engines.pg.test.ts
pnpm exec vitest run apps/server/src/ssh-routes.test.ts apps/server/src/nodes apps/headless packages/node-link
```

## Limits

- An agent must name a database connection exactly, for example `Northwind shop`. The `db:` reference that the `db_connections` tool prints does not work: `agent-database.ts` compares a UUID column with `LIKE`, and PostgreSQL rejects that.
- [`nodes.md`](../nodes.md#known-limitations) lists the limits of worker servers.
