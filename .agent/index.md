# UltraChillCodingHarness

A cloud coding harness: clone a GitHub repository into a container, run it, point an AI agent at it, review the diff, commit, and publish a live preview, all from the browser. pnpm monorepo, Node and Next.js.

This file is loaded on every turn. Keep it to what most tasks need; put details of one subsystem in `documentation/agent-reference.md`.

## Where to look

- `documentation/agent-reference.md`: notes per subsystem (replay, done gate, usage limits, runs, sync and desktop, previews, Office files, live metrics). Search it for the area you are changing; do not read it whole.
- `documentation/guide/`: the developer guide, one page per area with diagrams. Its screenshots are in `documentation/images/`; `guide/README.md` says how to retake them. Update the page when you change what it shows.
- `documentation/spec.md`: how the product behaves. `documentation/architecture.md`: how it is built. `documentation/plan/`: plans.
- `documentation/api.md`: the public API (`/api/v1`), API keys, live events and webhooks. A new route a key must not reach goes in `apiKeyRefusal` (`apps/server/src/api-keys.ts`).
- `documentation/nodes.md`: worker servers: placing workspaces, projects, sessions and delegated tasks on them.
- `apps/server/src/server-address.ts` (the address, environment first, then saved) and `setup-routes.ts` (a new server's first setup). Read `config`'s address fields when a URL is built, never copy them at boot: a saved address changes them live.
- `apps/server/src/orchestrator/`: a project's Orchestrator and its staff sessions. Read "Orchestrator" in `documentation/agent-reference.md` before changing it, or any list of a person's sessions.
- `apps/web/CLAUDE.md`: rules for any change under `apps/web`.

- [UCCH Native](../documentation/native.md), the desktop app, shows cloud projects and projects in a folder on the computer in one window. What a computer decides for itself is on its own `/computer` page, drawn in Settings → This device, and in system dialogs; local CLI profiles stay on the device.

## Checks

- Tests need a clean environment, or inherited host settings cause false failures: `env -i PATH="$PATH" HOME="$HOME" LANG=C.UTF-8 pnpm exec vitest run <files>`.
- `pnpm typecheck`, `pnpm lint` and `pnpm lint:ast` (project conventions). If imports read as `any`, run `pnpm install`.
- CI also fails on unused code (`pnpm knip`), import cycles (`pnpm deps:check`) and a page over its size ceiling (`apps/web/scripts/bundle-budget.mjs --check`). Speed and memory comparisons: `.optimization/benchmarks.md`.
- After changing dependencies, build scripts or migrations: `SMOKE_DATABASE_URL=<empty scratch database> pnpm smoke:server`.
- A package imported in the server's bundle must be in `apps/server/package.json`, even when Knip calls it unused.

## Running it here

- Use `pnpm dev:nested`, and preview port 4001 (web is 4000, collab 4002). Never run a bare `pnpm dev`: it inherits the host's settings and would touch the host's data. `pnpm dev:up` needs Docker, which is not here.
- Sign in with `DEFAULT_USER_EMAIL` / `DEFAULT_USER_PASSWORD` from `.env`. If POSTs return 403, set `PUBLIC_WEB_ORIGIN` in `.env` to the preview's origin.
- Database: `ucch_harness_dev`, from `DATABASE_URL` in `.env`. Migrations apply on server boot.
- A live-metrics URL (`https://<host>/<secret>/metric`) is a credential: never commit or repeat it. See `documentation/metrics.md`.

## The .agent folder

- `notes/`: keep each page's `ucch` frontmatter IDs and fenced `ucch-node` blocks intact.
- `commands.json` (run buttons): `{"commands":[{"id":"dev","label":"Run dev","command":"pnpm dev","cwd":".","icon":"play"}]}`. IDs are unique, lowercase letters, digits, dashes or underscores, at most 40 characters. `"check": true` adds a command to the done gate, `"smoke": true` marks a run's smoke command.
- `progress/`: past sessions' working notes. Read only your own session's file unless a task points to another.

## Files in .agent

<!-- agent:files:start -->
- `cache/`: the harness's cache; safe to delete
- `commands.json`: the project's command buttons (label, shell command, working directory), run from the app's header in a terminal tab
- `env.val`: the project's environment variables, values encrypted with the project key; managed from the app's Environment Variables section -- do not edit or try to decrypt it
- `index.md`: this file: what the project is and what is in this folder
- `notes/`: the Knowledge section as editable Markdown, synchronized with the app; preserve ucch frontmatter and ucch-node rich blocks
- `progress/0de320b8.md`
- `progress/11b54798.md`
- `progress/1a8b4c8b.md`
- `progress/1e3faff0.md`
- `progress/3310b0c9.md`
- `progress/3554c540.md`
- `progress/3712ebca.md`
- `progress/3a8017f1.md`
- `progress/3ac9a4e2.md`
- `progress/3c4edc37.md`
- `progress/3ca18acc.md`
- `progress/3d21bc6b.md`
- `progress/417d675e.md`
- `progress/50431268.md`
- `progress/59ed42d4.md`
- `progress/5a823f6a.md`
- `progress/5aae611f.md`
- `progress/5d092d7a.md`
- `progress/5df39397.md`
- `progress/718f7326.md`
- `progress/71cfd4de.md`
- `progress/722ede34.md`
- `progress/75db0d9b.md`
- `progress/77418760.md`
- `progress/775f97db.md`
- `progress/86134dd9.md`
- `progress/86825816.md`
- `progress/8697e389.md`
- `progress/8893148f.md`
- `progress/90de9b28.md`
- `progress/98a29f68.md`
- `progress/a12d77ea.md`
- `progress/a68a26bb.md`
- `progress/ab3b48d3.md`
- `progress/b07b3d37.md`
- `progress/b0aadcb2.md`
- `progress/bbfb876d.md`
- `progress/c1ac725f.md`
- `progress/c4d56897.md`
- `progress/c67388bc.md`
- `progress/c7528b5a.md`
- `progress/ca29bdb2.md`
- `progress/ca97651a.md`
- `progress/ce455c45.md`
- `progress/d26d2e05.md`
- `progress/d5a8edda.md`
- `progress/d6a3cf3b.md`
- `progress/editor-ide.md`
- `progress/f8a28add.md`
- `progress/terminal-agent.md`
- `references/todo/`: images and files attached to the todos in `todo.md`, one folder per task; generated -- read, do not edit
- `session/`: per-session scratch, never committed: browser screenshots (`session/shots/`), recordings and captures, and chat attachments (`session/attachments/`); a session's files are deleted with it
- `todo.md`: the planned work: every task on the app's Tasks board by stage, with its description and attachments; generated -- read, do not edit
- `v6-77418760.log`
<!-- agent:files:end -->
