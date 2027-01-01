# Copying UCCH's implementation for a second-brain app

This document explains how UCCH is built, so a second app can be built the same way: a personal **second brain** for daily todos, finance, a knowledge base, CRM, passwords and secrets, shopping, reminders, team management, email and a personal AI agent ("Hermes + SharePoint + todo manager").

The second brain is meant to be a **separate application**: its own repository, its own container, its own database. It copies UCCH's stack and patterns and talks to UCCH over authenticated HTTP and WebSocket. It does not import UCCH's packages at run time. §15 describes the proposed link between the two.

Most sections have three parts:

- **What UCCH does**: how the mechanism works today.
- **Files to copy or study**: the paths in this repository, relative to its root.
- **For the second brain**: what to keep, change or drop.

Companion documents: [`architecture.md`](../architecture.md) (the whole system), [`spec.md`](../spec.md) (features end to end), [`solutions.md`](../solutions.md) (why things are the way they are), [`reference.md`](../reference.md) (routes, frames, events), [`type-checking.md`](../type-checking.md), [`workspace-knowledge.md`](../workspace-knowledge.md), [`agent-coordination.md`](../agent-coordination.md), and [`deploy.md`](../../deploy.md).

---

## 0. The target at a glance

```mermaid
flowchart TB
  browser["Browser<br/>Next.js UI · Tiptap · TanStack Query"]
  subgraph sb["second-brain container (s6-overlay), port 3000, volume /data"]
    api["server (Fastify)<br/>REST · /ws gateway · agent · schedulers"]
    web["web (Next.js standalone, loopback)"]
    collab["collab (Hocuspocus, loopback)"]
    pg[("PostgreSQL 16")]
  end
  ucch["UCCH<br/>(separate container)"]
  ext["OpenRouter · email (IMAP/SMTP, Resend)<br/>bank exports · calendar"]

  browser -- "HTTPS /api, WSS /ws, WSS /collab" --> api
  api -- "everything else, streamed" --> web
  api -- "/collab upgrade" --> collab
  collab -- "loopback authorize / saved" --> api
  api --> pg
  collab --> pg
  api -- "service token: knowledge, tasks, MCP" --> ucch
  ucch -- "MCP / webhooks" --> api
  api --> ext
```

The shape is the same as UCCH (architecture §1). The parts that only exist for coding are left out: terminals, worktrees, previews, the code index, OMP and the doc toolchain.

---

## 1. Stack to copy

| Layer                | UCCH uses                                                                                                        | For the second brain                                  |
| -------------------- | ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Runtime              | Node.js ≥ 22, `node:22-bookworm-slim`                                                                         | keep                                                  |
| Package manager      | pnpm 10 workspaces (`packageManager` pinned in `package.json`)                                               | keep                                                  |
| Language             | TypeScript 7, type-checked with tsc-rs, `tsc` as the backup                                                    | keep (§3)                                            |
| API                  | Fastify 5, `ws` 8, zod 3                                                                                       | keep                                                  |
| Database             | PostgreSQL 16, Drizzle ORM + drizzle-kit, migrations on boot                                                     | keep                                                  |
| Co-editing           | Yjs + Hocuspocus 4                                                                                               | keep for knowledge pages, meeting notes, shared lists |
| Web                  | Next.js 16 (App Router, `--webpack`), React 19                                                                 | keep                                                  |
| Styling              | Tailwind v4, shadcn/ui (`base-nova`) on `@base-ui/react`, lucide icons                                       | keep (§11)                                           |
| Data fetching        | TanStack Query 5, persisted to IndexedDB                                                                         | keep                                                  |
| Rich text            | Tiptap 3 + `@tiptap/markdown`, `marked` on the server                                                        | keep (§10)                                           |
| Code editor          | CodeMirror 6                                                                                                     | optional (a secrets/env editor, raw Markdown)         |
| Whiteboard, diagrams | tldraw, Mermaid                                                                                                  | optional                                              |
| Command palette      | cmdk                                                                                                             | keep                                                  |
| PWA                  | Serwist                                                                                                          | keep: a second brain is used from a phone             |
| Bundling             | esbuild for the server bundles                                                                                   | keep                                                  |
| Tests                | vitest 4, Playwright                                                                                             | keep                                                  |
| Supervision          | s6-overlay                                                                                                       | keep                                                  |
| Drop                 | node-pty, ssh2, `@parcel/watcher`, playwright-core browser, codebase-memory-mcp, OMP, pandoc/Typst/LibreOffice | not needed unless a feature asks for them             |

---

## 2. Monorepo layout and package boundaries

**What UCCH does.** One pnpm workspace (`pnpm-workspace.yaml`: `apps/*`, `packages/*`). The dependency direction is a package edge, not a convention: `protocol` ← `db` ← `agent` / `providers` ← `server`, and `protocol` ← `web`. `packages/agent` cannot import the database or Fastify, because it doesn't depend on them. `@ucch/protocol/plain` is a zod-free subset, so the browser gets values and types without shipping zod on every page.

**Files to copy or study.**

- `package.json`: root scripts (`dev`, `dev:up`, `typecheck`, `typecheck:tsc`, `test`, `db:generate`, `db:migrate`), `packageManager`, `engines`.
- `pnpm-workspace.yaml`: workspace globs, `onlyBuiltDependencies` (esbuild, sharp, tsc-rs), overrides.
- `tsconfig.base.json`: ES2023, `NodeNext`, `strict`, `noUncheckedIndexedAccess`, `noImplicitOverride`, `isolatedModules`, `verbatimModuleSyntax`, `skipLibCheck`, `types: ["node"]`.
- `vitest.config.ts`: one root config, tests live beside the code.
- `packages/protocol/src/`: the shared zod schemas (commands, events, roles, permissions).

**For the second brain.** Suggested layout:

```
apps/server            Fastify API, /ws gateway, schedulers, collab entry (dist/collab.mjs)
apps/web               Next.js UI
packages/protocol      zod schemas: module records, events, roles, permissions; a /plain subset
packages/db            Drizzle schema, migrations, bootstrap
packages/agent         the personal agent loop, tool registry, domain tools (no DB imports)
packages/integrations  email (IMAP/SMTP), bank import parsers, calendar, the UCCH client
```

Keep the rule that `packages/agent` never touches the database. Tools get their capabilities injected (§12), which keeps the agent testable and keeps the security boundary in the server.

---

## 3. Type checking with tsc-rs

**What UCCH does.** tsc-rs (a Rust port of the TypeScript 7 checker, pinned at `0.8.0` in the root `devDependencies`) checks every package. It only type-checks. It emits nothing, and esbuild and Next do the builds. `typescript@^7` stays installed as the backup and for Next's own check.

`scripts/typecheck.sh` runs `tsc-rs --noEmit`. Its result is final when it is a checker's answer: exit 0, or exit 1/2 with a `error TS####` line. Any other outcome means tsc-rs itself broke, and the script reruns the check with `tsc --noEmit`. That covers 127 (not installed), 101 (a Rust panic), 128 and up (a signal), and 1/2 with no error named. So a broken tsc-rs never blocks a check and never lets one pass. `UCCH_TYPECHECKER=tsc` skips tsc-rs. `tests/typecheck-fallback.test.ts` covers each case.

Each package has:

```json
"typecheck": "bash ../../scripts/typecheck.sh",
"typecheck:tsc": "tsc --noEmit"
```

`apps/web` puts `next typegen &&` in front of both, because route types are generated. CI runs both `pnpm typecheck` and `pnpm typecheck:tsc`, so an error tsc-rs misses while exiting normally is still caught. Measured speed-up: about 2–3× per package ([`type-checking.md`](../type-checking.md)).

**Files to copy or study.** `scripts/typecheck.sh`, `scripts/compare-typecheckers.sh` (run it before bumping tsc-rs, and every package must report `same`), `tests/typecheck-fallback.test.ts`, `documentation/type-checking.md`, and each package's `package.json`.

**For the second brain.** Copy as is. Things to remember from the TypeScript 7 notes:

- `types` defaults to `[]`, so list `node` in the base config.
- Side-effect imports such as `import "./x.css"` are checked.
- There is no JS compiler API.
- Next 16 needs `--webpack` if you keep `@serwist/next`, `resolve.extensionAlias` (`.js` → `.ts` in the protocol package) or the bundle analyzer.

---

## 4. The Dockerfile and the single container

**What UCCH does.** One image, one container, one public port (3000), one volume (`/data`). The `Dockerfile` stages are:

| Stage            | What it does                                                                                                                                                                                                                                                                                         |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `base`         | `node:22-bookworm-slim`, `corepack enable`, `PNPM_STORE_DIR`                                                                                                                                                                                                                                   |
| `deps`         | copies **only** `package.json` / lockfile / every workspace `package.json`, so a code change doesn't invalidate the dependency layer                                                                                                                                                       |
| `web-build`    | `pnpm install --filter @ucch/web...` with a BuildKit cache mount for the store; `next build --webpack`; stamps a build id into `/app/build-id`; `scripts/precompress.mjs` writes `.br`/`.gz` copies of `.next/static`; fails the build if a file the standalone trace needs is missing |
| `server-build` | `pnpm install --filter @ucch/server...`; `node build.mjs` (esbuild); `pnpm --prod deploy --legacy` so only production dependencies ship; copies migrations beside the bundle                                                                                                                   |
| `toolchain`    | apt packages and pinned downloads, each **checksum-verified** (`sha256sum -c`) and **version-asserted** (`test "$(tool --version)" = …`)                                                                                                                                            |
| `app`          | s6-overlay, PostgreSQL 16 from PGDG (`create_main_cluster = false`, so the package never creates a database), the built web and server, `deploy/s6/` → `/etc/s6-overlay/`, `HEALTHCHECK` on `/health`                                                                                     |

Debian is used in every stage rather than Alpine, because `node_modules` are copied between stages and native prebuilt binaries have to agree on libc.

There is deliberately **no `VOLUME /data`**. With no mount configured it would give every new container an empty anonymous volume, and a redeploy would quietly start from nothing. Instead `deploy/s6/scripts/init-dirs` refuses to start unless `/data` is a real mount (`ALLOW_EPHEMERAL_DATA=true` overrides) and writes a `.ucch-volume` marker.

The s6 service tree (`deploy/s6/s6-rc.d/`):

| Service          | Type    | Depends on             | Notes                                                                                                                                                      |
| ---------------- | ------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `init-dirs`    | oneshot | –                     | checks the mount, creates `/data/*`, sets owners and modes                                                                                               |
| `init-secrets` | oneshot | init-dirs              | creates any missing `secret_key`, database passwords, default user password in `/data/secrets` (root-only, mode 400); an env var of the same name wins |
| `postgres`     | longrun | init-secrets           | `127.0.0.1:5432`, tuned by `PG_*`; skipped when `DATABASE_URL` is set                                                                                |
| `web`          | longrun | init-dirs              | Next standalone on `127.0.0.1:3100`                                                                                                                      |
| `server`       | longrun | postgres, web          | `0.0.0.0:3000`                                                                                                                                           |
| `collab`       | longrun | postgres, init-secrets | Hocuspocus on `127.0.0.1:3002`                                                                                                                           |

Each `run` script reads its secrets from files as root, builds `DATABASE_URL`, then drops to the unprivileged `node` user with `setpriv`. It passes the heap limit as a `node --max-old-space-size=…` flag, not `NODE_OPTIONS`, so the limit doesn't leak into child processes. `S6_KILL_GRACETIME` / `S6_SERVICES_GRACETIME` give the server a minute to drain on shutdown.

**Files to copy or study.**

- `Dockerfile`
- `.dockerignore`
- `docker-compose.yml`: the production image run locally; `deploy.replicas: 1`, `stop_grace_period: 75s`, environment passed explicitly instead of `env_file` (the repo's `.env` is the development one), and Traefik labels in comments.
- `docker-compose.dev.yml` and `scripts/dev.sh`: development databases on unusual ports, a `.env` created with a fresh `SECRET_KEY`, and hot reload.
- `deploy/s6/`: the service tree, `scripts/init-dirs`, `scripts/init-secrets`, and each service's `run`.
- `deploy/postgres-init.sh`, `deploy/secrets.sh`
- `deploy/bin/`: `ucch-backup`, `ucch-restore` (§5).
- `scripts/smoke-container.sh`: runs the image on a throwaway volume and checks health, sign-in, static caching, the WebSocket, that `node` can't read the secrets, a graceful stop, and data surviving a restart.

**For the second brain.** Copy the structure and drop most of `toolchain`. Keep `curl`, `ca-certificates`, `git` if you want it, and the Postgres client for backups. Keep the checksum rule for anything you download. Keep the `/data` mount guard, generated secrets and the stop-first rule: never run two containers on one Postgres data directory. If the personal agent shells out to anything, give it its own user (see §13).

---

## 5. The auto-update pipeline

**What UCCH does.** Nothing in the app updates itself. "It updates automatically" is a chain of small, separate steps:

```mermaid
sequenceDiagram
  participant Dev as git push (main)
  participant CI as ci.yml
  participant Img as image.yml
  participant GHCR
  participant Dok as Dokploy
  participant C as container
  participant Tab as open browser tab

  Dev->>CI: install --frozen-lockfile, typecheck, typecheck:tsc, test, web build, bundle budget
  CI-->>Img: workflow_run (success on main)
  Img->>GHCR: build target app, BUILD_ID=<sha>, push :<sha> and :main
  Img->>Dok: POST DOKPLOY_DEPLOY_WEBHOOK (if set)
  Dok->>C: stop old (drain 60 s), start new (stop-first)
  C->>C: init-dirs, init-secrets, postgres, migrations on boot
  C-->>Dok: /health 200 {build: <sha>}
  Tab->>C: ws "ready" frame / bootstrap carries buildId
  Tab->>Tab: buildId ≠ NEXT_PUBLIC_BUILD_ID → update toast
  Tab->>Tab: user clicks → SKIP_WAITING → reload on controllerchange
```

- **Two ways to build.** Dokploy can build from the `Dockerfile` itself (Build Type: Dockerfile, plus Auto Deploy on push, per `deploy.md`), or pull the image that `image.yml` pushed. Either way, the web build stamps a build id. Without a `BUILD_ID` argument the id is the UTC time, so every deploy is still distinct.
- **Stop-first** (`deploy.md` step 6). A start-first rollout would run two Postgres servers on one data directory.
- **Migrations on boot.** `packages/db/src/bootstrap.ts` (`runMigrations`) runs drizzle's migrator on its own connection before the server listens. A deploy is a schema upgrade.
- **The build is observable.** `/health` returns `{status, version, build, db, web}`, 200 or 503. If `build` doesn't change after a deploy, the new version isn't live.
- **Open tabs.** `apps/web/src/lib/app-update.ts` (`reportServerBuild`, `reportWaitingWorker`, `updateAvailable`, `takeUpdate`) learns about a newer build three ways: the socket's `ready` frame (`lib/client.ts`), `/api/bootstrap`, and a waiting service worker (`lib/pwa.ts`). Each is compared against `NEXT_PUBLIC_BUILD_ID`. `components/update-toast.tsx` asks, and nothing reloads by itself. `takeUpdate` sends `SKIP_WAITING` to the waiting worker and reloads on `controllerchange`, with a 3 s fallback.
- **Caches follow the build.** The persisted TanStack cache uses the build id as its `buster` (§8), so a new build never reads an old cache shape.
- **CLI tools without a restart.** `apps/server/src/host-path.ts` (`refreshHostPath`) re-reads a login shell's PATH, so a CLI installed later works without restarting.
- **Backups.** `ucch-backup` runs `pg_dump -Fc` and copies `secret_key`. It writes to a hidden folder and renames it once the backup is whole, keeping `BACKUP_KEEP` (7). `ucch-restore` refuses a backup whose key doesn't match. Schedule it daily in Dokploy.

**Files to copy or study.** `.github/workflows/ci.yml`, `.github/workflows/image.yml`, `deploy.md`, `packages/db/src/bootstrap.ts`, `apps/web/src/lib/app-update.ts`, `apps/web/src/components/update-toast.tsx`, `apps/web/src/lib/pwa.ts`, `apps/web/src/app/sw.ts`, `deploy/bin/ucch-backup`, `deploy/bin/ucch-restore`.

**For the second brain.** Copy all of it. The second brain holds finance records and secrets, so backups are not optional. Consider encrypting the dump before it leaves `/data`, and test `restore` in `smoke-container.sh`.

---

## 6. One public port

**What UCCH does.** The Fastify server owns `:3000`. `apps/server/src/web-proxy.ts` (`WebProxy`) keeps `/api/*`, `/ws`, `/health` and `/metrics` on Fastify. It serves `/_next/static/*` straight from disk with immutable caching, picking the `.br`/`.gz` copies by `Accept-Encoding`, and serves `/sw.js`. Every other request streams to Next on loopback, unbuffered. `/collab` upgrades are piped byte for byte to the collab process (§9). `TRUSTED_PROXIES` decides whose `X-Forwarded-For` counts. UCCH also intercepts `p{port}-{hash}.ROOT_DOMAIN` for dev-server previews (`preview.ts`).

**Files to copy or study.** `apps/server/src/web-proxy.ts`, `apps/web/scripts/precompress.mjs`, `apps/server/src/http-guards.ts`.

**For the second brain.** Copy the proxy and drop previews. One origin means cookies, CSP and the WebSocket all share one host, and Traefik only needs one router.

---

## 7. Server core: two kinds of state

**What UCCH does.**

1. **Event-sourced activity** (agent threads and turns). The browser never writes state. It sends a **command** over the WebSocket. The command is a zod object with a literal `type`, combined into `Command = z.discriminatedUnion(...)` in `packages/protocol/src/commands.ts`. Then:
   - `OrchestrationEngine` (`apps/server/src/engine.ts`) runs one project's commands in order and different projects' commands in parallel (`KeyedWorker`).
   - `decide(state, command, ctx)` (`apps/server/src/decide.ts`) is **pure**: no database, clock or randomness. Ids and time come from `DecisionContext`. It returns events, `passthrough`, or `fail(code)`.
   - `EventStore.append` (`eventstore.ts`) appends the events and updates the projection tables **in one transaction**, then publishes on the bus after the commit.
   - **Reactors** do the side effects and record what actually happened as new events. The decision records intent, the reactor records the outcome.
   - Transient events (token deltas, presence) are streamed but never stored (`isTransient` in `packages/protocol/src/events.ts`).
2. **Plain REST over tables** (everything organisational). Each successful write is described by `apps/server/src/route-audit.ts` (`describeRoute` → action, target, summary, resource). An `onResponse` hook writes the activity log and publishes `{type: "resource.changed", resource}` to the user and project topics, so other tabs refetch.

**Files to copy or study.** `apps/server/src/decide.ts` (and its table tests), `engine.ts`, `eventstore.ts`, `bus.ts`, `route-audit.ts`, `audit.ts`, `packages/protocol/src/commands.ts`, `packages/protocol/src/events.ts`, `packages/db/src/schema.ts`.

**For the second brain.** Use **REST + `resource.changed`** for most modules: todos, CRM, shopping, reminders, team, settings. It is simpler and the realtime story is the same. Use the **event log** where history matters:

- the personal agent's conversations and turns (copy it whole);
- optionally the finance ledger, where transactions are append-only facts and balances are projections; a pure `decide` makes rules like "a transfer must balance" testable as a table.

Keep `decide` pure and keep projections in the append transaction. Those two rules are what make the model trustworthy.

---

## 8. Live updates (realtime)

**What UCCH does.**

*Server* (`apps/server/src/ws.ts`, `WebSocketGateway`):

- The browser trades its session cookie for a **single-use, short-lived ticket** (`POST /api/ws-ticket`) and opens `/ws?ticket=…`. Browsers can't set headers on a WebSocket handshake, and a long-lived token in a URL leaks into logs.
- **One socket per tab** carries commands, topic subscriptions (`user`, `workspace`, `project`, `thread`), presence and pings.
- Subscribing to a thread replays its recent events as one batched frame, then live pushes follow.
- `delta-coalescer.ts` merges token deltas for 40 ms (`STREAM_FLUSH_MS`).
- `revalidate()` re-checks subscriptions when membership changes, and a revoked session gets a `revoked` frame.
- `bus.ts` is in-process pub/sub. One instance is enough. Going to several replicas means swapping it for Postgres `LISTEN/NOTIFY` or Redis behind the same interface.

*Client* (`apps/web/src/lib/`):

- `realtime.tsx`: `RealtimeProvider` opens one `UcchClient` socket (`client.ts`) per tab and renders `CacheBridge`, `ConnectionBanner` and toasts. Hooks: `useRealtime`, `useProjectEvents`, `usePresence`, `usePresenceLocation`, `useLiveResource`, `isOwnChange`.
- `realtime-cache.ts`: **the single place** that maps an incoming event to the query keys it invalidates, or the rows it patches in place (`cacheEffect`). `cacheSink` batches by key family. Normal keys refetch after 200 ms of quiet (`BURST_MS`). Deferred keys refetch once per 3 s window plus up to 2 s of jitter (`HERD_MS`, `HERD_JITTER_MS`), so a hundred tabs don't refetch in the same millisecond.
- `thread-store.ts`: `ThreadStore` keeps durable events (sorted, de-duplicated, windowed) apart from the streaming tail, and notifies at most once per frame. A token re-renders only the tail.
- `query-client.tsx`: TanStack Query with `staleTime` 30 s and `gcTime` 24 h, persisted to IndexedDB (`idb-keyval`) per user. Only queries with `meta: { persist: true }` are stored. `maxAge` is 7 days and `buster` is the build id. `clearUserCache` runs on sign-out.
- `use-invalidate.ts`: after a mutation, invalidate queries; never call `router.refresh()`.

**Files to copy or study.** The files above, plus `apps/server/src/presence.ts`.

**For the second brain.** Copy the whole loop: REST write → `resource.changed` → `cacheEffect` → invalidate. This is what makes a todo ticked on the phone appear on the laptop at once. Read plan8's P1 finding before copying persistence: authenticated data can outlive the session in IndexedDB and the service worker cache. For finance and secrets, **don't** mark queries `persist`, and clear on sign-out *and* on session revocation.

---

## 9. Collaboration (Yjs + Hocuspocus)

**What UCCH does.** Co-editing runs as a **second process**: `apps/server/src/collab.ts`, bundled by `apps/server/build.mjs` to `dist/collab.mjs` and supervised by s6.

- **Transport.** The browser connects to `/collab` on the main origin. The API's `collab-link.ts` (`CollabLink.handleUpgrade`) opens a raw TCP connection to `127.0.0.1:3002`, replays the request and pipes both ways, answering 502 if the service is down. The collab service is never public.
- **Auth.** The client gets a ws-ticket and passes it as the Hocuspocus token, requesting a new one on each reconnect. `onAuthenticate` sends it to `POST /api/internal/collab/authorize`, which redeems it, checks access and returns `{userId, readOnly}`. Loopback-only internal routes also require a shared-secret header (`x-ucch-collab`, derived by HMAC from `SECRET_KEY` in `collab/secret.ts`).
- **Document names** are parsed strictly (`collab/documents.ts`): `note:{noteId}` with field `default` (the Tiptap fragment), and `file:{projectId}:{worktreeId}:{path}` with field `text` (a `Y.Text`).
- **Persistence** (`collab/server.ts`, `collab/note-documents.ts`):
  - `onLoadDocument` loads `note_ydocs.state`. If there is none, it seeds once from `notes.content`, using insert-on-conflict-do-nothing so two loads can't seed twice.
  - `onStoreDocument` (debounced 2 s, at most 10 s) skips unchanged state vectors. Otherwise it projects the Yjs fragment back to ProseMirror JSON (`collab/prosemirror-y.ts`, schema-free, tested against y-tiptap) and writes `notes.content`, the search text and `note_ydocs` in one transaction. Then it announces the save, so lists and search refresh over `/ws`.
- **Limits.** `COLLAB_MAX_DOCS` (200) refuses new documents when full. A document stays open 30 s after its last client leaves. SIGTERM flushes pending stores.
- **Writes from outside** (an agent or a Markdown import) go through `/internal/notes/:id/content` into the open document, so nobody's edit is overwritten. Disk changes to an open file are merged with `collab/file-merge.ts` (`rebase`).
- **Presence.** Yjs awareness inside the editor, with caret colours from `personColor` (accepted only as `oklch(...)`, because the value lands in a style attribute). Page-level "who's here" goes over `/ws` (`presence.changed`).

**Files to copy or study.** `apps/server/src/collab.ts`, `apps/server/src/collab/` (all of it), `apps/server/src/collab-link.ts`, `apps/web/src/lib/collab.ts` (`useCollabDocument`, `useCollabUser`), `apps/web/src/lib/note-collab.ts`, `note_ydocs` in `packages/db/src/schema.ts`, `deploy/s6/s6-rc.d/collab/`.

**For the second brain.** Copy it for knowledge pages, meeting notes, shared shopping lists and team documents. Use one document-name prefix per kind (`page:`, `list:`, `contact-note:`) and parse them as strictly as `documents.ts` does. Records with a few fields, such as a todo or a transaction, don't need Yjs: REST plus `resource.changed` and a per-field conflict check (`apps/server/src/field-guard.ts`) is enough.

---

## 10. Tiptap integration

**What UCCH does.**

- **Lazy loading.** `apps/web/src/components/notes/note-editor.tsx` (`NoteEditor`) is a `dynamic(..., { ssr: false, loading: <NotePageSkeleton/> })` around `note-editor-impl.tsx`. Tiptap is never in the first-load bundle.
- **The schema in one place.** `components/notes/extensions/index.ts` exports `buildExtensions(slash, blockHandle, collab?, wikiLinks?)`. It uses StarterKit (history off when collaborating, because Yjs owns undo), CodeBlockLowlight, Placeholder, TaskList/TaskItem, TableKit, Highlight, `Markdown` from `@tiptap/markdown`, Collaboration and CollaborationCaret, plus the custom extensions:

| File in `components/notes/extensions/`          | Adds                                                              |
| ------------------------------------------------- | ----------------------------------------------------------------- |
| `wiki-link.tsx`                                 | inline `[[link]]` with a picker; stores target id and title     |
| `page-link.tsx`                                 | a Notion-style page block whose title and icon come from the tree |
| `tag-highlight.ts`                              | `#tag` as a decoration; the text stays plain                    |
| `slash-command.tsx`                             | the `/` menu, on `@tiptap/suggestion`                         |
| `block-handle.tsx`, `block-selection.ts`      | a gutter `+` and drag handle, block selection                   |
| `bubble-menu.tsx`                               | the selection toolbar                                             |
| `callout.tsx`, `details.tsx`, `columns.tsx` | layout blocks                                                     |
| `note-image.tsx`, `embed.tsx`                 | images, iframes for pasted links                                  |
| `mermaid.tsx`, `drawio.tsx`, `tldraw.tsx`   | diagrams and a whiteboard (tldraw is a second dynamic import)     |
| `text-color.tsx`                                | a text colour mark that uses theme tokens                         |

- **The Yjs binding.** `Collaboration.configure({ document: provider.document, field: "default" })`. The server writes back through its own ProseMirror ↔ Yjs converter (§9), so the database row always has readable JSON for search and export.
- **Markdown both ways.** The client uses `editor.getMarkdown()` and Markdown paste/import. The server uses `apps/server/src/note-markdown.ts` (with `marked`) to keep `.agent/notes/` in sync both ways (`agent-notes.ts`), which is how agents read and write the same pages people edit.
- **Links and tags are indexed** on every save (`note_links`, `note_tags`), so backlinks and a graph view are queries, not scans.

**Files to copy or study.** `apps/web/src/components/notes/` (the editor and `extensions/`), `apps/server/src/note-markdown.ts`, `notes.ts`, `notes-routes.ts`, `agent-notes.ts`, `knowledge-graph.ts`.

**For the second brain.** Tiptap is the shared surface for the knowledge base, CRM contact notes, meeting notes, journal entries and email drafts. Copy `buildExtensions` and the lazy wrapper, then add domain nodes in the same style (an inline atom with an id attribute and a picker, like `wiki-link.tsx`):

- `@task` mention: a live todo chip that ticks from the page;
- `@contact` mention: links a CRM record;
- an amount or transaction chip: renders from the ledger and is never stored as text;
- a reminder or date chip: creates a reminder;
- `[[page]]` links that are shareable with UCCH later (§15).

Index each mention on save like `note_links`, so "every page that mentions this contact" is a query.

---

## 11. Design system

**What UCCH does.**

- **Tokens, not colours.** `apps/web/src/app/globals.css` maps CSS variables to Tailwind colours in an `@theme inline` block: `--color-accent-strong`, `--color-sunken`, `--color-danger`, `--color-success`, `--color-focus-ring`, `--color-text-subtle`, font families, `--text-2xs`, and shadows such as `--shadow-raised`. The palette sits between `@generated theme-tokens` markers.
- **A colour engine.** `apps/web/src/lib/color-engine.ts` does the OKLCH maths (`generateTokens`, `seedToAccent`, `ROLE_L`, `SEMANTIC_HUES`, `contrastChecks`). `apps/web/scripts/gen-theme-css.ts` rewrites the generated block (`lib/theme-css.ts`), and `color-engine.test.ts` fails if the CSS and the engine disagree. The design rules are written in the header comments of `color-engine.ts` and `lib/theme.ts`.
- **Light, dark, system, custom.** `lib/theme.ts` stores the *choice* (mode, a seed or three custom colours, `highContrast` for 7:1 text), not hex values. Every variable is `light-dark(<light>, <dark>)`. The `data-theme-mode` attribute on `<html>` sets `color-scheme`, so System follows the OS with no JavaScript. `THEME_SCRIPT` runs inline in `app/layout.tsx` from a cookie or localStorage, so the first paint is already themed. `components/theme-provider.tsx` handles changes after load. `/dev/themes` (dev only) shows 50 random seeds in both modes for judging by eye.
- **The lint keeps it honest.** `apps/web/src/lib/ui-color-lint.test.ts` greps every component and fails on:

  1. Tailwind palette classes (`bg-red-500`);
  2. raw hex, `rgb`, `hsl` or `oklch` colours;
  3. alpha on a text token (`text-foreground/50`);
  4. opacity fades on text outside disabled or loading states;
  5. `outline-none` without a replacement focus style.

  Each allowlisted exception states its reason.
- **Components.** shadcn/ui (`apps/web/components.json`: style `base-nova`, CSS variables, `iconLibrary: lucide`) generated onto `@base-ui/react` primitives in `components/ui/`.
- **Fonts** via `next/font`: Inter (UI), Source Serif 4 (prose), iA Writer Mono (UI mono, local files in `src/fonts/`), JetBrains Mono (code). They are exposed as `--app-font-*` and mapped to `font-sans`, `font-serif`, `font-mono`, `font-code`.
- **The shell.** `components/app-shell.tsx` (`AppShell`) is an async server component. One `getBootstrap()` call gets the session, workspaces and projects. The shell wraps the page in `QueryProvider`, `RealtimeProvider`, `SidebarProvider`, `AppSidebar` (a fixed icon rail from `rail-flyout.tsx` plus a `section-panel.tsx`, with the lit section read from the URL via `lib/sections.ts`), `AppHeader`, `RightSidebar`, `RouteWarmup` and `UpdateToast`. It stays mounted across navigations.
- **Command palette.** `components/quick-menu.tsx` listens for Alt/Option+K and lazily opens `quick-menu-palette.tsx` (cmdk via `components/ui/command.tsx`).
- **Instant navigation** (`apps/web/CLAUDE.md`, enforced by `apps/web/src/app/navigation.test.ts`):

  - every route has a `loading.tsx` whose skeleton matches the real layout (`components/page-skeletons.tsx`);
  - layouts await nothing, and lookups go under `<Suspense>`;
  - navigate only with `TransitionLink` / `useTransitionRouter` (`lib/view-transitions.tsx`, which crossfades with `document.startViewTransition`); nothing imports `next/link`;
  - invalidate queries instead of `router.refresh()`;
  - link to final URLs, not redirect stubs;
  - track "loaded" apart from "empty", so the empty state never flashes;
  - spinners only for actions in flight;
  - warm data, never pre-render pages.
- **Code splitting.** `components/on-demand.tsx` wraps about 20 dialogs and panels in `dynamic(..., { ssr: false })`. `lib/preload.ts` preloads them when the shell is idle, and `lib/warmup.ts` plans which data to warm.
- **The bundle budget.** `apps/web/scripts/bundle-budget.mjs --check` fails CI if a route's gzipped first-load JS grows more than 10% over `e2e/results/bundle-baseline.json`, or passes the fixed `CEILINGS` in the script.
- **PWA.** The manifest and icons always. A Serwist service worker (`app/sw.ts`) only with `NEXT_PUBLIC_PWA=1`: network-only for RSC, cache-first for static files, network-first with a 3 s timeout for pages and then `/offline`, and nothing for `/api`, `/ws` or `/collab`. `skipWaiting: false`, so the update toast decides (§5).

**Files to copy or study.** Everything named above. Start with `apps/web/CLAUDE.md`, `globals.css`, `lib/color-engine.ts`, `lib/theme.ts`, `components/ui/`, `components/app-shell.tsx`, `lib/view-transitions.tsx`, `lib/ui-color-lint.test.ts`, `app/navigation.test.ts`.

**For the second brain.** Copy the engine, the lint and the navigation test on day one. They are cheap to start with and expensive to add later. Rail sections: Today, Tasks, Finance, Knowledge, People (CRM), Shopping, Vault, Mail, Agent, Team. Finance needs semantic tokens beyond danger and success, such as `--color-income` and `--color-expense`. Generate them from the engine like the rest; don't hard-code red and green. Charts read the same tokens.

---

## 12. AI agent management

**What UCCH does.**

*The provider boundary* (`packages/providers/src/`):

- `types.ts`: `AgentProvider` is the one interface every external CLI implements: `probe`, `listModels?`, `rateLimits?`, `prepare?`, `run(input) → AgentRun`, `compact?`, `ask?`. `AgentRun` exposes `events: AsyncIterable<DomainEvent>`, `steer?(text)` for a message sent mid-turn, `interrupt`, `kill`, `suspend?` and `resume?`. `RunContext {cwd, env, host}`: the server builds a scrubbed environment, and the package never reads the real one.
- **One event vocabulary.** Every provider normalises into the same events (`agent.text_delta`, `agent.tool_use`, `agent.tool_result`, `agent.message`, `agent.permission_requested`, `agent.choice_requested`, `agent.turn_completed`, `context.usage`, …), so the UI, audit and revert logic never fork by provider.
- `process.ts`: `ProcessHost` spawns argv arrays (never shell strings) and sends the prompt on stdin, so it never appears in `ps`.
- **Billing safety.** `FORBIDDEN_ENV` keeps API keys away from subscription CLIs, so a turn can't silently fall back to pay-per-token.

*The native loop* (`packages/agent/src/`):

- `loop.ts` (`runTurn`): call the model, run its tools, repeat until it stops. The assistant message is stored before any tool runs. Read tools run in parallel, and `exclusive` tools (writes) wait for the pool to drain. Results return in the model's order.
- `tool.ts` (`defineTool`): `{name, description, inputSchema: zod, permission: "read" | "write" | "exec", timeoutMs?, run(input, ctx)}`. `ToolContext` carries **injected capabilities** (`emit`, `web`, `knowledge`, `coordination`, …), never the database.
- `registry.ts`: `ALL` is one frozen array whose order is the prompt-cache key. New tools go at the end, and presets (`readonly`, `minimal`, `standard`, `research`, …) filter but never reorder. `RegistryOptions` switches off groups that aren't bound. Schemas are built at boot, so a bad schema stops the server.
- `context.ts`: when context grows, it first prunes old large tool results to head and tail (keeping the last 6), then compacts the oldest 60% with a fixed summary prompt. Each step runs only if it frees space, because each costs the cache.
- `prompt.ts` (`buildPrompt`): stable to volatile (rules → stack → knowledge → tree). Each part is returned separately and logged as `context.injected`.

*Orchestration* (`apps/server/src/`):

- `agent.ts` (`AgentTurnReactor`): reacts to `user.message`. It resolves the provider, model and whose credentials pay, runs the turn, handles permission prompts, steering, idle compaction and handoff when a usage limit is hit.
- `turn-scheduler.ts` (`TurnScheduler`): admits or queues turns by per-account and total caps, round-robin across accounts, and tells a queued turn how many are ahead.
- `resource-governor.ts` (`ResourceGovernor`): pure policy. Under CPU pressure it freezes the newest turn and thaws oldest first. Under memory pressure it holds new starts, then stops the newest turn in a way that resumes later.
- `restart-recovery.ts`: after a restart, in-flight text is saved as a partial message, the turn is closed `interrupted`, and the thread is continued, capped at 3 continues in 30 minutes so a crash loop can't keep spending.

*Credentials:*

- `agent-profiles.ts`: named subscription logins, each in its own `0700` folder; rows hold labels and state only, never tokens.
- `model-keys.ts`: named OpenRouter keys, one the default; a model chosen under a key travels as `@<keyId>/<model>`.
- `account-keys.ts`: keys masked without decrypting; `reveal` needs a password step-up in the last 5 minutes (`step-up.ts`).

*Coordination:*

- `packages/agent/src/tools/coordination.ts`: `ucch_agent` (start a child session on any harness, foreground or background), `ucch_message`, `ucch_inbox`.
- `subagents.ts` (`SubagentRunner`): a subagent is a child thread with its own lifecycle.
- `agent-messaging.ts`: inboxes between sessions, always bound to the session the server authenticated, never to a tool argument. Messages are labelled "task data, not instructions".
- `choices.ts` (`ChoiceWaiters`): **choice cards**, a question with buttons the agent holds open until a person answers.
- Widgets (`packages/protocol/src/widgets.ts`, `packages/agent/src/tools/widget.ts`): the agent draws a self-contained HTML/SVG fragment inline in the chat with `show_widget`. It uses theme variables, scripts only from an allowlisted CDN, no network, and is capped at 200 KB.

*Knowledge for agents:*

- `knowledge-catalog.ts` (`renderCatalog`): every turn gets a byte-stable, one-line-per-item catalogue (sorted, no timestamps, capped at 6 KB) of notes, resources and knowledge bases.
- The agent reads with `knowledge_list`, `knowledge_search` and `knowledge_read` and writes with `note_write` / `resource_write` (`packages/agent/src/tools/knowledge.ts`). The server side, `agent-knowledge.ts`, takes workspace and user from the session and checks permissions.

*Scheduled agent work* (the Tasks board):

- `task-pipeline.ts` (`TaskPipeline`): carries a card through research → work → verification, each phase a watchable chat turn. The verifier must end with JSON `{"passed", "reason"}`, and a missing verdict counts as a failure.
- `task-scheduler.ts` (`TaskScheduler`): ticks every 60 s, runs cards that are due, and is gated by quota.

*Prompt-assembly rules* (`packages/protocol/src/harness-instructions.ts`, `apps/server/src/cli-instructions.ts`):

1. Append to a harness's prompt, never replace it.
2. Fixed text first, interpolation last (`buildRuntimeInfo`), so the cached prefix holds.
3. Only describe tools that exist on this turn.
4. Fence untrusted text (`<user_request>`, knowledge labelled reference data).
5. Budget every block. `agent-context-budget.test.ts` against `agent-context-budget.json` fails when a fixture turn grows, and snapshot tests show every wording change in review.

**Files to copy or study.** `packages/providers/src/types.ts`, `process.ts`; `packages/agent/src/loop.ts`, `tool.ts`, `registry.ts`, `context.ts`, `prompt.ts`, `tools/`; `apps/server/src/agent.ts`, `turn-scheduler.ts`, `resource-governor.ts`, `restart-recovery.ts`, `subagents.ts`, `agent-messaging.ts`, `choices.ts`, `knowledge-catalog.ts`, `agent-knowledge.ts`, `task-pipeline.ts`, `task-scheduler.ts`, `cli-instructions.ts`, `agent-context-budget.test.ts`; `packages/protocol/src/harness-instructions.ts`, `widgets.ts`.

**For the second brain.** The personal agent is the native loop (OpenRouter) with domain tools. CLI providers are optional.

- **Domain tools**, defined with `defineTool`, each with injected capabilities rather than database access:

| Group     | Examples                                                                                          | Permission                    |
| --------- | ------------------------------------------------------------------------------------------------- | ----------------------------- |
| todo      | `todo_list`, `todo_add`, `todo_complete`, `todo_plan_day`                                 | read / write                  |
| finance   | `finance_query`, `finance_categorise`, `finance_add_transaction`, `finance_budget_status` | read / write                  |
| crm       | `crm_find`, `crm_log_interaction`, `crm_followups_due`                                      | read / write                  |
| reminders | `reminder_create`, `reminder_list`                                                            | write                         |
| shopping  | `shopping_add`, `shopping_list`                                                               | write                         |
| email     | `email_search`, `email_read`, `email_draft`, `email_send`                                 | read / write / **exec** |
| vault     | `vault_list_names` only; never a reveal tool                                                    | read                          |
| knowledge | copy `knowledge_*` and `note_write`                                                           | read / write                  |

- **Permission tiers.** Map `exec` to "acts on the outside world": sending email, paying, sharing. Those always go through a choice card ("Send this email to Ana?" with Send / Edit / Cancel), never auto-allow.
- **Schedulers.** Copy `TaskScheduler`'s tick for reminders, a daily brief ("today's todos, bills due, follow-ups, unread from VIPs") and recurring todos. Each run is a watchable turn, like the task pipeline.
- **Widgets** for answers like "spending this month by category": the agent draws a chart with theme tokens.
- **Catalogue** of the user's spaces, lists and contacts so the agent knows what exists without a search call.
- Keep restart recovery, the scheduler caps and the context budget test. A personal agent that runs on a timer is exactly where a crash loop or a growing prompt costs money unnoticed.

---

## 13. Security patterns

**What UCCH does.**

- `apps/server/src/crypto.ts`: `encryptSecret` / `decryptSecret` use AES-256-GCM under `SECRET_KEY` (32 bytes, hex; generated on first boot by `init-secrets`), output `iv.tag.ct` in base64url. Every stored credential uses it.
- `apps/server/src/env-vault.ts`: a vault whose key is derived with scrypt from a **project key the server never stores**. A `check` ciphertext detects a wrong key, names stay readable, and values do not.
- `step-up.ts`: revealing a key needs a password check within the last 5 minutes.
- `log-redact.ts`: keys and passwords are censored before a log line is written.
- `login-throttle.ts`: sign-in limits per address and per account.
- `config.ts`: all configuration is validated by zod at boot. A bad value stops the process, and the server refuses `DEV_AUTH_BYPASS` in production.
- `packages/agent/src/executors/confine.ts`, `http-guards.ts`, `field-guard.ts`: path confinement, request checks, per-field write conflicts.

**For the second brain.** The password and secret manager must be **stronger than UCCH's model**. UCCH's own audit says everyone who signs in shares the container's OS user ([`plan8`](../plan/plan8.md), P0). For the vault:

- Use the `env-vault.ts` pattern, not `crypto.ts`. Derive the vault key from a **master password** (scrypt or argon2id) that the server never stores. Keep it in memory only while unlocked, with an auto-lock timer.
- Prefer client-side encryption: the browser derives the key and encrypts, and the server stores ciphertext. Then even the agent and a server compromise can't read secrets.
- Give the agent names only, never values (`vault_list_names`).
- Step-up before every reveal, an audit row for every reveal, and redaction in logs.
- Exclude vault and finance queries from the persisted cache and the service worker (§8).
- Don't give the personal agent a shell. If it must run tools, run them as a separate OS user with no access to `/data/secrets`.

---

## 14. Module map

| Module                | State model                                                                                                | Realtime                                                                    | Editor                                         | Agent                                         | Closest UCCH source                                                                           |
| --------------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ---------------------------------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Daily todo            | REST tables; recurring rules                                                                               | `resource.changed` + row patch in `cacheEffect` (like `task.changed`) | Tiptap task items, `@task` chips             | `todo_*`, daily plan on a scheduler         | `tasks.ts`, `tasks-routes.ts`, `task-scheduler.ts`, `agent-todo.ts`                   |
| Finance               | append-only ledger (optionally event-sourced with a pure `decide`), projections for balances and budgets | `resource.changed`                                                        | amount chips                                   | `finance_*`, categorisation, monthly widget | `decide.ts`, `eventstore.ts`, projections in `packages/db/src/schema.ts`                |
| Knowledge base        | pages (Tiptap JSON + Yjs state), links, tags; uploaded documents with extracted text                       | Yjs + `resource.changed` for lists                                        | full Tiptap                                    | `knowledge_*`, catalogue                    | `notes.ts`, `collab/`, `knowledge.ts`, `knowledge-catalog.ts`, `extract.ts`         |
| CRM                   | contacts, companies, interactions, follow-ups                                                              | `resource.changed`                                                        | contact notes in Tiptap, `@contact` mentions | `crm_*`, follow-up reminders                | `workspace-members.ts` (tables and roles), `note_links` (mentions)                        |
| Passwords and secrets | client-encrypted vault                                                                                     | `resource.changed` (names only)                                           | –                                             | names only                                    | `env-vault.ts`, `crypto.ts`, `step-up.ts`, `account-keys.ts`                          |
| Shopping              | lists and items, shared                                                                                    | Yjs for a shared list, or REST + row patch                                  | –                                             | `shopping_*`                                | `tasks.ts` (a board of items)                                                               |
| Reminders             | rules + due times                                                                                          | `/ws` push + PWA notification                                             | reminder chips                                 | `reminder_*`                                | `task-scheduler.ts` (`isDue`, `localClock`)                                             |
| Team                  | workspaces, members, roles, invites                                                                        | `revalidate()` on membership change                                       | –                                             | –                                            | `workspace-members.ts`, `access.ts`, invites, `packages/protocol` roles and permissions |
| Email                 | accounts (encrypted creds), message index, drafts                                                          | `/ws` push on new mail                                                    | Tiptap drafts                                  | `email_*` with a choice card before send    | `account-keys.ts` (Resend key already stored), `link-fetch.ts`, `extract.ts`            |
| Personal AI agent     | event-sourced threads and turns                                                                            | `/ws` thread topic, `ThreadStore`                                       | chat + widgets                                 | the native loop                               | `agent.ts`, `packages/agent/`, `thread-store.ts`, `widgets.ts`                        |
| Activity log          | `audit_log` from `route-audit.ts`                                                                      | –                                                                          | –                                             | –                                            | `audit.ts`, `route-audit.ts`                                                              |

---

## 15. Integrating with UCCH (proposed)

None of this exists yet. It is the proposed contract between two separate apps, built from patterns UCCH already has.

1. **Identity.**
   - Start with one account per person in each app and a **service token** per link (create it in the second brain, paste it into UCCH Settings, store it encrypted with `crypto.ts`), with scopes.
   - Later: SSO, with one app as the OAuth provider for the other, using the same admission pattern as `github-admission.ts`.
2. **Shared knowledge.**
   - Each app exposes a read-only `knowledge-bridge` route set: a catalogue in the `renderCatalog` format, `search`, and `read`.
   - Each side adds the other as a knowledge *source*, so its agents see items like `sb:page/…` in their catalogue and read them with the existing `knowledge_*` tools.
   - Sharing is opt-in per space or base, and the reader's permissions are checked on the owning side.
3. **Tasks.**
   - A second-brain todo tagged with a project can be **pushed to UCCH's Tasks board** (`tasks-routes.ts`), where the pipeline can carry it through research → work → verify.
   - UCCH sends its status back through a webhook that becomes a `resource.changed` on the second-brain side.
4. **Agent tools across apps.**
   - The second brain ships an **MCP server** exposing a safe subset of its domain tools (`todo_*`, `knowledge_*`, `crm_find`), modelled on `packages/omp-bridge` (a stdio MCP server that relays to the main server over a socket with a lease).
   - UCCH's Claude Code and Codex sessions can then ask "what's on my list for this project?".
   - In the other direction, the personal agent can start UCCH work through a small client in `packages/integrations` that calls UCCH's REST and `/ws` API.
5. **Shared types.** Vendor the few protocol schemas both sides need (catalogue entries, task push, webhook payloads) into a small package versioned with the contract. Don't import UCCH's whole `@ucch/protocol`.
6. **Untrusted by default.** Content from the other app reaches an agent fenced and labelled as reference data (prompt rule 4 in §12), the same way UCCH treats knowledge passages and agent messages.

---

## 16. Copy checklist

In order. Each step leaves something that runs.

1. **Scaffold the monorepo.** `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `vitest.config.ts`, empty `apps/server`, `apps/web`, `packages/protocol`, `packages/db`.
2. **Type checking.** Copy `scripts/typecheck.sh` and `scripts/compare-typecheckers.sh`, add the per-package scripts and the fallback test.
3. **Database.** Drizzle schema, `drizzle-kit generate`, `bootstrap.ts` running migrations on boot; `docker-compose.dev.yml` + `scripts/dev.sh`.
4. **Server skeleton.** `config.ts` (zod, fail at boot), `crypto.ts`, `auth.ts` + `password.ts` (sessions in Postgres, scrypt), `login-throttle.ts`, `log-redact.ts`, `/health` with the build id, `route-audit.ts` and the `onResponse` hook.
5. **Web shell.** Next 16 `--webpack`, `globals.css` + color engine + `gen-theme-css.ts`, `THEME_SCRIPT`, shadcn `base-nova`, `AppShell` with the rail, `TransitionLink`, `page-skeletons.tsx`, `apps/web/CLAUDE.md`, `navigation.test.ts`, `ui-color-lint.test.ts`.
6. **Realtime.** ws-ticket, `WebSocketGateway`, `bus.ts`, client `RealtimeProvider`, `realtime-cache.ts`, persisted `query-client.tsx`.
7. **Single port.** `web-proxy.ts` + `precompress.mjs`.
8. **Container.** `Dockerfile` (trimmed toolchain), `deploy/s6/` (init-dirs, init-secrets, postgres, web, server), `deploy/bin` backup and restore, `docker-compose.yml`, `scripts/smoke-container.sh`.
9. **Pipeline.** `ci.yml` (both typecheckers, tests, build, bundle budget), `image.yml` (GHCR + Dokploy webhook), Dokploy app with the `/data` volume and stop-first; `app-update.ts` + `update-toast.tsx`; then the Serwist PWA.
10. **Collab and Tiptap.** `collab.ts` + `collab/` as a second esbuild entry and s6 service, `collab-link.ts`, `NoteEditor` + `buildExtensions`, Markdown import/export.
11. **Agent.** `defineTool`, the registry, `runTurn`, `context.ts`, event-sourced threads (`decide`, engine, event store), `AgentTurnReactor`, `TurnScheduler`, restart recovery, choice cards, widgets, the context budget test.
12. **Modules.** Todo and reminders → knowledge base → CRM → shopping → finance → email → vault (last, with the stronger model from §13) → team.
13. **UCCH link.** Service tokens → knowledge bridge → task push → MCP server.
