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
The right sidebar reserves its width immediately and gives the inner panel a 75 ms fade and 12 px slide to avoid repeated chat and terminal layouts.
Page switches use TransitionLink and useTransitionRouter without browser snapshots. The incoming page fades from 82% opacity over 90 ms unless reduced motion is enabled. Session and workspace rows warm routes after 100 ms of intent. Project session history starts on click and transfers to the matching chat on the same connection.

See [AI integration](../documentation/ref/ai-integration.md) for subscription login, chat routing, OMP and a proposed video rendering workflow.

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
- `progress/11b54798.md`
- `progress/3a8017f1.md`
- `progress/3ca18acc.md`
- `progress/3d21bc6b.md`
- `progress/50431268.md`
- `progress/5aae611f.md`
- `progress/722ede34.md`
- `progress/86825816.md`
- `progress/8697e389.md`
- `progress/90de9b28.md`
- `progress/98a29f68.md`
- `progress/b07b3d37.md`
- `progress/b0aadcb2.md`
- `progress/bbfb876d.md`
- `progress/ce455c45.md`
- `progress/d5a8edda.md`
- `progress/f8a28add.md`
- `references/todo/`: images and files attached to the todos in `todo.md`, one folder per task; generated -- read, do not edit
- `session/`: per-session scratch, never committed: browser screenshots (`session/shots/`), recordings and captures, and chat attachments (`session/attachments/`); a session's files are deleted with it
- `todo.md`: the planned work: every task on the app's Tasks board by stage, with its description and attachments; generated -- read, do not edit
<!-- agent:files:end -->
