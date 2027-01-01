# Feature inventory

What must keep working, where it lives, and what checks it. Server paths are under `apps/server/src`, web paths under `apps/web/src`.

| Feature | Entry points | Code | Checked by |
| --- | --- | --- | --- |
| Sign-in, sessions, devices, setup | `/api/auth/*`, `/api/setup`, `/api/account/*`, `/login`, `/register`, `/pair`, `/approve-device` | `auth.ts`, `setup-routes.ts`, `server-address.ts` | unit tests, `smoke:server`, `contract.mjs` (signed out) |
| Roles, invites, server admin | `/api/workspaces/*`, `/api/invites/*`, `/api/admin/*`, `/join`, `/invite` | `access`, `workspaces.ts`, `account-access` | unit tests, `contract.mjs` (owner, member) |
| App shell and first data | `/api/bootstrap`, `(app)/layout.tsx` | `index.ts` (bootstrap), `components/app-shell.tsx`, `lib/queries/bootstrap` | `contract.mjs`, `navigation.test.ts`, `perf.spec.ts` |
| Chats and agent turns | socket `/ws`, `/api/threads/*` | `ws.ts`, `engine.ts`, `agent.ts`, `components/project-chat.tsx` | `ws.test.ts`, `agent.test.ts`, `stream.spec.ts`, `session-stage.spec.ts` |
| Kept chats, instant navigation | `components/workspace-page.tsx`, `lib/session-stage.ts`, `lib/preload.ts` | same | `session-stage.test.ts`, `navigation.test.ts`, `session-stage.spec.ts` |
| Providers (Claude, Codex, OMP, Antigravity, OpenRouter) | child processes, `/api/providers`, `/api/models` | `packages/providers`, `packages/agent`, `packages/omp-bridge` | package tests with recorded fixtures; live calls unverified |
| Subagents, councils, reviews, runs, done gate | agent tools, `/api/tasks/*` | `subagents.ts`, `decide.ts`, `runs/`, `done-gate` | unit tests, `chaos.test.ts`, `council`, `review`, `subagent` specs |
| Tasks and schedules | `/api/tasks/*`, `/task` | `task-scheduler.ts`, `task-archive.ts` | unit tests |
| Projects, files, Git, uploads | `/api/projects/*`, `/api/git/*` | `git.ts`, `uploads.ts`, `packages/workspace-fs` | unit tests, `git-branch.spec.ts` |
| Terminals and SSH hosts | socket, `/api/ssh-hosts/*` | `terminals.ts`, `ssh-routes.ts` | unit tests |
| Previews, ports, publishing, Docker | `/api/projects/:hash/preview`, gateway | `port-watcher.ts`, `docker/`, `docker-gateway-main.ts`, `connect/` | unit tests; Docker itself unverified here |
| Notes, documentation, co-editing | collab service, `/shared/*` | `collab/`, `components/notes`, `components/diagrams` | unit tests, `coedit*.spec.ts`, `workspace-notes.spec.ts` |
| Knowledge, resources, Office files, search | `/api/workspaces/*` | `extract.ts`, `backup/`, `components/office` | unit tests |
| Databases | `/api/database-connections/*` | `db-manager/`, `components/database` | unit tests |
| Code index | agent tools | `code-index/` | unit tests, `code-index.spec.ts` |
| Servers, delegation, replication | node socket, `/api/nodes/*` | `nodes/`, `delegation/`, `packages/node-link`, `apps/headless` | `tests/nodes`, `*.pg.test.ts` |
| Desktop app and project sync | Electron, `/api/native/*`, `/api/project-imports/*` | `apps/desktop`, `packages/sync`, `sync/` | desktop and sync tests, `native-*.spec.ts`; packaged app unverified |
| Public API, keys, webhooks | `/api/v1/*`, `/api/webhooks/*` | `public-api/`, `api-keys.ts`, `webhooks.ts` | unit tests, `api-keys.spec.ts` |
| Usage, metrics, live-metrics URL | `/metrics`, `/<secret>/metric` | `metrics*.ts`, `usage-history.ts` | unit tests |
| Agent browser | agent tools | `packages/browser` | `manager.test.ts` (real Chromium) |
| Offline app | `/sw.js`, `/offline` | `app/sw.ts`, `lib/pwa.ts` | build with `NEXT_PUBLIC_PWA=1` |

## Rules that must hold

- Every request resolves its session and checks access; a cached or 304 answer is no exception.
- Thread events are gapless per thread; replay is ordered and sends each event once.
- A click paints its target or a matching skeleton in the same frame (`apps/web/CLAUDE.md`).
- The last 3 chats stay mounted (1 on a phone), with their drafts.
- `@ucch/protocol/plain` keeps zod out of the browser shell.
- One server process owns the engine; about 40 timers run in it. Most are sweeps.
