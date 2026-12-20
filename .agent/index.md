# UltraChillCodingHarness

Project settings recorded by UltraChillCodingHarness when the project was created.
Edit freely, people and agents alike: it is written once, and afterwards the harness only
refreshes the file list at the end.

## About

A cloud coding harness. Clone a GitHub repository into a container, run it, point an AI agent at it, watch the diff, commit, and publish a shareable live preview — all from the browser.

## Project

- Mode: Development
- Source: cloned from https://github.com/Danialdev01/UltraChillCodingHarness.git (branch `main`)
- Stack: node

The sidebar icon column shows the usage quota gauge. Server resource readings are available in the session context card.
Appearance → Composer glass controls the input and the planning, pause, progress and decision cards above it through the shared composer column.
Page motion is in `apps/web/src/lib/motion.ts`: pages fade in over 150 ms, the right sidebar takes its width at once and slides in while the page's column glides (180 ms in, 140 ms out), all off under reduced motion. No browser view transitions.
The last 3 sessions (1 on mobile) stay mounted and hidden in `components/workspace-page.tsx`, each with its own open files and tree (`lib/panel-state.ts`); the rules are in `apps/web/CLAUDE.md`.
A long session opens on its newest 3 turns (`REPLAY_TAIL_TURNS`); the server answers the subscription, then sends the older ones newest first as `older` replay frames (`#replayOlder` in `ws.ts`, `ThreadStore.backfill`). Messages are keyed by position, not index (`lib/message-window.ts`), so arriving history never remounts or moves what is on screen.
In development, :4001 forwards Next's `/_next/hmr` socket to the web upstream. Older replay frames target 48 KiB or eight turns, whichever comes first at a prompt boundary.
Page switches use TransitionLink and useTransitionRouter, which show a kept or cached session before its route answers. Session and workspace rows warm routes after 100 ms of intent. Project session history starts on click and transfers to the matching chat on the same connection.

See [AI integration](../documentation/ref/ai-integration.md) for subscription login, chat routing, OMP and a proposed video rendering workflow.
[Subscription auth](../documentation/ref/auth.md) explains how Claude Code and Codex logins work: folders, sign-in terminals, accounts, vendor rules and a port to another app.
[Plan 12](../documentation/plan/plan12.md) tracks tool-output capture and usage measurements. With TOOL_OUTPUT_CAPTURE enabled, native turns store large results in Postgres. Claude uses a verified hook or the ucch-capture wrapper. Codex uses the wrapper. Retrieve hidden lines with output_search and output_read. EFFORT_BY_INTENT stays off pending replay results.
The done gate runs a project's checks before a run that edited code ends, for up to 2 repair rounds (`apps/server/src/done-gate.ts`, `turn-checks.ts`; off per project in Manage → Preferences). Mark a command with `"check": true` in `.agent/commands.json` (optional `scope`, `timeoutSeconds`) to choose the checks; otherwise pnpm projects get typecheck, lint and changed Vitest tests. It also reports open `- [ ]` items in the session's progress file. Native turns start with deferred tool groups (`packages/agent/src/registry.ts`).
This checkout keeps typecheck and lint enabled and gives changed Vitest tests 900 seconds in a clean environment. The Test changed files button compares against HEAD when run manually.
At a usage limit a session or subagent moves to the person's other account of that provider by itself, then the workspace fallback, then one card asks (`#handOffOnLimit` in `agent.ts`, `subagents.ts`, `handoff-subagents.ts`; documentation/spec.md §8).
In this container run tests with a clean environment: `env -i PATH="$PATH" HOME="$HOME" LANG=C.UTF-8 pnpm exec vitest run <files>`. The inherited host settings (`OMP_BIN`, `ALLOW_FILE_REPOS`, `CLAUDE_CONFIG_DIR`) cause false failures.
[Plan 13](../documentation/plan/plan13.md) ranks tools and skills for code quality, tokens and agent performance: done gate, post-edit diagnostics, Knip/dependency-cruiser/jscpd/ast-grep/Stryker, starter skills.
[Plan 14](../documentation/plan/plan14.md) plans UCCH Native: an Electron desktop app (Windows, Arch AppImage) with Cloud, Sync and Native project modes, personal-device nodes, and silent self-updates from GitHub Releases on every push to main.
UCCH Native (plan 14) so far: desktop sign-in at `/pair?device=` (`apps/server/src/nodes/device-routes.ts`), Settings → Account → Desktop apps, `/download`, `.github/workflows/desktop.yml` (needs secret `DESKTOP_RELEASE_KEY` and variable `DESKTOP_RELEASE_PUBLIC_KEY`, made with `pnpm exec tsx scripts/desktop/sign-manifest.ts --keygen`). Progress and open items: `.agent/progress/75db0d9b.md`.
See [desktop setup](../documentation/native.md) and [personal devices](../documentation/nodes.md#personal-devices) for release signing, GPU metrics and recovery. Continued implementation and verification are tracked in .agent/progress/1e3faff0.md.
Sync mode turns (plan 14 §3): for a `sync` project, `agent.ts` asks `AgentOptions.sync` (the SyncService) at turn start. When a device holds the session, the message is not run on main; it appends `turn.dequeued` with reason `device`, and the device collects the message through `sync.queue`. Main's own turns record their start and end in the lease. The device side is `apps/headless/src/services/sync-loop.ts` (`sync.projects`, file rounds every 2 s or 15 s, lease renewal every 10 s, and an outbox plus queue cursors under `<stateDir>/sync/`).
The desktop packer creates a fresh PGlite template from the staged migrations. The shell copies it only when the local database is absent. See Plan 14 Phase 0 for measured Linux startup and the outstanding D5 performance gate.
`pnpm exec tsx scripts/repo-map-trial.ts` measures pinned replay prompt coverage offline. Pass a saved code_architecture output for comparison or --pairs for replay inputs.
[Plan 15](../documentation/plan/plan15.md) addresses slow subagents and commands. The fixes are CPU-side, since a GPU does not help agent speed: measure turn time, a shared queue and lower priority for done-gate checks, CPU-aware admission, shared comparison results on disk, gating subagent edits in the parent, and checks scoped to changed files. Its second half designs runs that last for hours: a Run above turns (`runs` table, RunDriver), a feature list only the harness or evaluator marks passing, subagents and limits that resume instead of failing, and a separate read-only evaluator.
Plan 15 implemented (Phases 0–2, 5–7): runs live in `apps/server/src/runs/` (driver, features, checkpoints under `refs/ucch/runs/`, evaluator, verdict), migrations 0092–0094, protocol `packages/protocol/src/runs.ts`. Start one with `run.start`, the composer's "Keep going until done" toggle or `/run <goal>` (`apps/web/src/components/run-card.tsx`, `lib/run-state.ts`). Mark a smoke command with `"smoke": true` in `.agent/commands.json`. `runs/chaos.test.ts` kills the server mid-run (`UCCH_CHAOS_SEEDS`). Done-gate checks share a server queue (`GATE_MAX_PARALLEL`) and cache comparisons in `.agent/cache/done-gate/results/`.
Settings → Skills offers four optional starter skills from `apps/server/src/starter-skills/` through the existing SKILL.md import.

## Project previews

On Linux each project has a stable loopback address (`apps/server/src/preview-bindings.ts`). HTTP, WebSocket, preview status and agent browser routing use the project and port together. The share URL and app origin already include the unique project hash. Projects can use the same port by binding to `$UCCH_PREVIEW_HOST` in their own terminals, for example `php artisan serve --host="$UCCH_PREVIEW_HOST" --port=8000`. Restart old wildcard servers in fresh terminals. See [the preview spec](../documentation/spec.md#14-live-preview).

## Office files

The file editor previews and edits workspace `.docx` and `.xlsx` files. Word saves rebuild the document with basic formatting. Excel saves retain formulas and request recalculation when opened in Excel. Office files save explicitly and reject writes if the workspace file changed since it was opened.

With a Collabora Online server (`COLLABORA_URL` env, or Admin → Integrations), Word, Excel, PowerPoint,
OpenDocument and PDF files open in Collabora instead, through the server's WOPI host (`apps/server/src/wopi.ts`,
`/api/wopi/files/:id`). Collabora's `aliasgroup1` must allow `WOPI_HOST_ORIGIN` (default `PUBLIC_WEB_ORIGIN`).

Markdown files open as a document in the notes' Tiptap editor (`components/markdown-file.tsx`) and save as you
write; the pen in the path bar switches to the source. YAML frontmatter is kept aside and put back unchanged.

## Development database

PostgreSQL database `ucch_harness_dev` on the shared dev server (127.0.0.1:5432, role `dev`),
set as `DATABASE_URL` in the root `.env` (gitignored). Migrations apply on server boot.

## Linting

`pnpm lint` runs Oxlint with `@cloudflare/oxlint-config`, type-aware via tsrs ([oxlint.config.ts](../oxlint.config.ts)); CI runs it.
The rules that failed on adoption are temporarily off in `failingOnAdoption`; take them on one rule at a time.
`SMOKE_DATABASE_URL=<empty scratch database> pnpm smoke:server` packages the server as the Dockerfile does and starts it; run it after changing dependencies, build scripts or migrations, as tests and types resolve packages the image does not have. A package imported anywhere in the server's bundle must be in `apps/server/package.json` (`scripts/bundle-node.mjs` fails the build otherwise), even when Knip calls it unused.
`pnpm lint:ast` checks project conventions. Run `pnpm deps:check` for import boundaries, `pnpm clones` for new duplication, `pnpm knip` for unused code and `pnpm lint:debt` for disabled rules by cost.
Type-aware rules need workspace packages linked: run `pnpm install` first, or imports read as `any`.

## Live metrics

The person may give you a live-metrics URL, `https://<host>/<43-char secret>/metric`
(made in Settings → Admin → Servers). It returns JSON: HTTP route latencies,
slowest SQL statements, real-user Web Vitals and runtime gauges for 5m/1h/24h/boot
(`?window=`, `?since=&until=`, `?format=prom`). Use it to find what to speed up;
see [documentation/metrics.md](../documentation/metrics.md). Never commit or repeat
the URL: the secret is the credential.

## Running in development (inside this container)

`pnpm dev:nested` ([scripts/dev-nested.sh](../scripts/dev-nested.sh)), also the "Run dev" button.
`pnpm dev:up` does not work here: it needs Docker and ports 3000/3001, and the host UCCH
already owns 3000, 3002 and 3100. The shell also inherits the host's own config
(NODE_ENV=production, WORKSPACE_ROOT=/data/workspaces, MIGRATIONS_DIR, ...), so a bare
`pnpm dev` would touch the host's data. The script unsets those, loads `.env`, and runs:

- server :4001: API, /ws, and the UI streamed from next dev (`WEB_UPSTREAM`). **Preview this port.**
- web :4000: next dev. collab :4002.
- data in `.dev-data/` (gitignored).

Docker (Admin → Servers → Docker containers, and the session sidebar) is off in `dev:nested`: there is no
Docker here, so both show "not connected". The gateway is tested in `apps/server/src/docker/*.test.ts`.

Sign in with `danialirfan@danialirfan.dev` / `danialdev` (DEV_AUTH_BYPASS is also on).
Set `PUBLIC_WEB_ORIGIN` in `.env` to the preview's origin (`https://p4001-<hash>.<domain>`),
or the API rejects POSTs (sign-in included) from it with 403.

## The .agent folder

Documentation in `notes/` is editable and synchronized with the app. Each page has YAML frontmatter with a `ucch` JSON object (id, title, parentId, icon, cover, position). Preserve IDs; edit the title in frontmatter. New Markdown files without metadata become pages. Rich editor blocks use fenced `ucch-node` JSON; preserve their full content. Ordinary text uses Markdown. Do not edit `cache/`. Conflicts are reported in the documentation editor; preserve both versions before resolving them.

When asked to create run buttons, inspect project scripts, then edit `.agent/commands.json`: {"commands":[{"id":"dev","label":"Run dev","command":"pnpm dev","cwd":".","icon":"play"}]}. Keep existing unrelated commands. IDs must be unique lowercase letters, digits, dashes or underscores (max 40 characters); cwd is relative to the project. Buttons refresh automatically. To run a saved command when asked, read the current file and execute its command in its cwd using your shell tool. Editing the file does not run it.

`.agent/` is where this project keeps its application settings, context and knowledge
for AI agents and the people working with them. Every agent the harness runs --
whichever provider -- reads this file at the start of every turn.

Read whatever here is relevant before working, refer to it, and keep it current when
the project changes, the About section above included. The list below is kept up to
date by the harness.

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
- `progress/3ca18acc.md`
- `progress/3d21bc6b.md`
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
- `progress/90de9b28.md`
- `progress/98a29f68.md`
- `progress/b07b3d37.md`
- `progress/b0aadcb2.md`
- `progress/bbfb876d.md`
- `progress/c4d56897.md`
- `progress/c67388bc.md`
- `progress/c7528b5a.md`
- `progress/ce455c45.md`
- `progress/d26d2e05.md`
- `progress/d5a8edda.md`
- `progress/f8a28add.md`
- `references/todo/`: images and files attached to the todos in `todo.md`, one folder per task; generated -- read, do not edit
- `session/`: per-session scratch, never committed: browser screenshots (`session/shots/`), recordings and captures, and chat attachments (`session/attachments/`); a session's files are deleted with it
- `todo.md`: the planned work: every task on the app's Tasks board by stage, with its description and attachments; generated -- read, do not edit
- `v6-77418760.log`
<!-- agent:files:end -->
