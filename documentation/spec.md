# UCCH specification

Every feature UCCH has today, what it does, how a person uses it, and how it works from the click to the database. The last section, [Open work](#open-work), lists what is defined but not working, and what is planned.

Related: [`architecture.md`](./architecture.md) (stack and structure), [`solutions.md`](./solutions.md) (why things are built the way they are), [`reference.md`](./reference.md) (routes, frames, commands, events, modules).

Notation: **UI** is where a person finds it; **Flow** is the path through the system; **Rules** are limits and refusals.

---

## 1. Accounts and sign-in

**First setup.** A server with no `ROOT_DOMAIN` or `PUBLIC_WEB_ORIGIN` and no accounts sends every visitor to `/setup`. It asks for the setup code from the server's log (new on every start, ten tries a minute), the server's domain, and the first admin's email and password, unless `DEFAULT_USER_*` names one. It checks that the domain and a live preview's address reach this server; a failed check is a warning. A server with accounts never shows it.

**Server address.** The environment's address wins over the saved one, which wins over `ucch.localhost`. Admins change a saved one under Admin → Integrations, at once and without a restart; the address before it is accepted until the next restart.

**Ways in** (at least one must be configured, or somebody must have a password, once first setup is done; otherwise the server won't start):
- **Email and password.** A default account is seeded on first boot from `DEFAULT_USER_EMAIL` / `DEFAULT_USER_PASSWORD`, and only when that email is unused, so restarts never reset it. In the image, a missing password is generated into `/data/secrets/default_user_password`.
- **GitHub OAuth** (`GITHUB_CLIENT_ID`/`SECRET`). Admission follows `GITHUB_ALLOWED_USERS` / `GITHUB_ALLOWED_ORGS`; with neither set, only existing accounts may sign in. The OAuth token is kept, encrypted, and doubles as the account's GitHub token for listing repositories.
- **`DEV_AUTH_BYPASS=true`** (development only): every request is a fixed local user.

**Flow.** `POST /api/auth/login` checks the scrypt hash and creates a `sessions` row with a cookie (20 tries a minute per address; after 30 failures in 15 minutes an account answers 429 to addresses that have never signed in to it). `/api/auth/github` → GitHub → `/api/auth/github/callback` creates or matches the user. `POST /api/auth/logout` deletes the session and closes everything it holds open: its tickets, sockets, editors and previews. The middleware (`apps/web/src/middleware.ts`) sends signed-out visitors to `/login`, and after sign-in they return to the page they asked for, else the last one they were on.

**Account page** (`/setting/account`): display name, email, password (needs the current one), avatar (an image shrunk in the browser to a `data:` URL, size-capped). Each is its own form with its own save (`PUT /api/account/{name,email,password,avatar}`).

---

## 2. Workspaces

A workspace holds projects and members. Every account gets a "Personal" workspace on first sign-in.

**UI.** The switcher at the top of the sidebar (searchable), "New workspace", and "Manage workspace" (name, logo, kind, archive, delete when empty). The workspace's address is `/{workspaceHash}`, which opens its dashboard.

**Kinds.** `project` (named codebases) or `session` (each project row is a lightweight chat with its own files and terminal, listed as session cards and opened at `/{ws}/s/{hash}`). Only the UI treats the two differently.

**Dashboard** (`/{ws}`): four figures (from the `project_stats` projection and `/api/workspaces/:id/stats`) and the project list. **Code** (`/{ws}/code`): every project as a sortable table.

**Members and roles** (`/{ws}/workspace-settings/members`):

| Role | May |
|---|---|
| owner | everything; can't be removed or demoted |
| admin | everything except deleting the workspace or managing the owner or other admins |
| member | view, create projects, edit, start sessions |
| viewer | view only (read-only in co-edited documents too) |

Per member, an owner or admin can allow or refuse **creating projects** and **starting sessions** regardless of role. Members are added by email or GitHub login (`POST /api/workspaces/:id/members`) or by **invite link** (`/workspace-settings/sharing`). A link carries a role and an expiry, is shown once (only its hash is stored), can be revoked, and is accepted with a click at `/invite/{token}`.

**Harness subscription** (`/workspace-settings/harness`, `credentials.manage` to change):
- `credential_policy`: `member` (each person's own subscriptions and keys pay), `workspace` (the workspace's dedicated OpenRouter key, Claude token or login, and Codex login pay), or `either` (the person starting a thread chooses, defaulting to their own). A fixed policy also applies to existing threads.
- **Agent settings** (`agent_settings`):
  - automatic handoff on a usage limit (with a fallback provider);
  - isolated fan-out for OMP workers;
  - the OMP bridge for Claude Code and Codex;
  - OMP memory (`llmMode` `smol`/`none`, and retaining CLI turns);
  - verifying tasks with OMP.

  See §8 and §12.

**Usage** (`/{ws}/workspace-settings/usage`, `/api/workspaces/:id/usage`): tokens and cost by person, project and model, from the `turns` table. **Storage** (`/api/workspaces/:id/storage`): bytes per project directory.

---

## 3. Projects

**Create** ("New project", quick actions or the palette). There are three sources:
- **Git**: pick from the repositories of every connected GitHub, GitLab and Gitea account (`/api/git/repos`) and a branch (`/api/git/accounts/:id/branches`), or paste any git URL. The account picked from travels as `gitAccountId` and is the one later pulls and pushes use.
- **New Repo**: create a repository on a connected account (`/api/git/accounts/:id/{owners,repos}`), then clone it.
- **Empty**: a local repository with no remote.

Only **Empty** asks for a project name. A **Git** project takes its repository's name, and a **New Repo** project the name given to the new repository.

A **mode** (`research`, `development`, `creative_design`) is chosen too. A `development` project can also get a **dev database**: an engine and a name, created on the embedded Postgres or MariaDB as the `dev` user.

A `development` project can also pick a **framework**: Laravel, Next.js, React, ASP.NET, Rust or Other. Each has a few options (runtime version, package manager, bundler, dev server, test runner, …) and a "Will set up" summary of what it adds: runtime versions, command buttons, the preview port and the first download size. For an Empty or New Repo project a **Generate starter** switch runs the framework's own generator before the first commit; for a Git source the repository's own requirements win over the choices. What is set up lives in `.agent/framework.json`, `.agent/runtimes.json` and `.agent/commands.json`, so it travels with the repository. A starter that fails is reported as a toast and the project is created without it.

**Flow.** The dialog dispatches `project.create` over `/ws`, and `decide()` checks `project.create` permission. Then:
1. `project.created` is appended and the `projects` row projected.
2. The clone reactor (`clone.ts`) clones into `WORKSPACE_ROOT/{projectId}` with progress, then records `project.cloned`.
3. `detectStack` reads the root files (Laravel, Next.js, Nuxt, Astro, Svelte, Angular, React, Vue, Vite, Deno, Bun, Node, Django, Python, Rust, Go, Rails/Ruby, Kotlin, Java, Dart, Elixir, Swift, …) and records `project.stack_detected`. The stack icon appears in the sidebar.

The stack is re-checked every 5 turns. A project whose stack matches a framework profile and has no `.agent/framework.json` shows an "Optimize for Laravel?" bar above the chat; accepting applies the profile at its defaults, closing it records the dismissal.

**Manage** (`/{ws}/p/{project}/manage`): four figures (two of them, uptime and context, are placeholders and labelled as such), then tabs:
- **Git**: remote settings.
- **Environment** (`?tab=runtimes`): the project's framework and its options (changing them re-applies the profile: what it wrote and nobody edited follows, the rest stays), then one card per runtime the project uses (PHP, Composer, Node, Bun, .NET, Rust) with its version, channel or `system`, and "Add a runtime".
- **Activity**.
- **Preferences**:
  - preview port or folder;
  - public site on/off;
  - "Trusted repository" for OMP;
  - Tasks-board agent and schedule;
  - documentation page width.

**Rename** with `PATCH /api/projects/:hash`. **Delete** with `DELETE /api/projects/:hash`: type the project's name to confirm. It removes the files and the entire event log, with no undo. The project's terminals and processes are stopped first. Anything that still cannot be removed stays in `WORKSPACE_ROOT/.trash` where possible, which is emptied again at boot and every hour.

**Keys** (`/{ws}/p/{project}/keys`): named secrets for the project (API keys, tokens), encrypted at rest. The list never carries values. A value is fetched on demand (`GET …/keys/:keyId/value`) and hides itself again after a while.

---

## 4. Sessions and chat

A **session** is a conversation (a `thread`) with an agent, at `/{ws}/p/{project}/{sessionHash}`. Several can run at once.

**Starting.** A project's first session works in the project's own checkout. "New session" (in the sidebar) picks a **branch** beside the project, and **Where** it runs: one of the person's devices, or a server. The branch is the one its work goes into. The session shares the project's folder when that is on the picked branch and the person has "New branch for every session" off. Otherwise (`ownFolder`, that setting on, or another server) it gets its own git worktree on the hidden branch `ucch/{hash}` under `WORKSPACE_ROOT/.worktrees/{projectId}/{hash}` (`thread.worktree_ready`, or `thread.worktree_failed`), so those sessions never touch each other's files. `ucch/…` names are never shown in the app and never pushed.

**Projects on a computer.** In the desktop app, "New project" offers a location: Cloud (selected) or This device. A project on a device (`projects.location = 'native'`, `home_node_id`) has its entry and chats here and its files there. Its sessions are delegations of kind `place`: they work in the folder itself, take text prompts from any browser, and queue them while the computer is offline. Files and changes are read from the computer, read-only. Each sidebar item has a dot for whether its machine is online. See [UCCH Native](native.md#projects-on-this-computer).

**Sending a message.**
1. The composer dispatches `thread.send { text, provider?, model?, effort?, mode?, attachments? }`.
2. `decide()` claims the thread (`queued`) and appends `user.message`. A second send while one is in flight is refused: typed then, it steers the turn instead (below).
3. `AgentTurnReactor` asks the `TurnScheduler` for a slot. If none is free, the thread shows `agent.queued` with how many turns are ahead.
4. When admitted, `turn.started` opens a `turns` row and the provider runs (§5). Its stream becomes `agent.text_delta` / `agent.thinking_delta` (coalesced into ~40 ms frames), `agent.tool_use`, `agent.tool_result`, `agent.permission_requested`, `agent.subagent_*`, `context.usage`, `agent.message`.
5. The turn ends with `agent.turn_completed` (with usage, cost and stop reason) or `agent.turn_failed` (with `limit: true` for a usage limit, its `category`, and `willRetry` when the session tries again by itself). The thread returns to `idle`, or to `error` after a failure. A turn that changed files in a person's session ends before the project's checks run: the session shows as done, the answer says "Checking changes…", and `agent.checks_finished` brings the result. A new error starts a follow-up turn, at most twice; a new message stops the checks.

**What the chat shows:**
- Markdown answers (raw HTML is not rendered).
- Thinking.
- Tool rows, collapsible; subagent calls as one expandable card.
- File-change chips.
- Turn progress: elapsed time and tokens.
- A context meter with "compact".
- The quota rail.
- Usage per turn.

Prompt history is available with ↑/↓, and chat-block navigation with the faded arrows.

**Composer:**
- model picker, effort, and harness (provider) picker;
- **+ menu**: Research and Documentation modes (one at a time), and attach files;
- `@` file mentions;
- slash commands:

| Command | Does |
|---|---|
| `/clear` | start a fresh conversation |
| `/model <id>` | choose the model |
| `/effort <level>` | choose reasoning effort |
| `/harness <provider>` | choose what runs the agent |
| `/research`, `/documentation` | toggle the mode |
| `/attach` | attach files |
| `/compact [focus]` | fold older turns into a summary now |
| `/handoff [focus]` | replace the context with a brief of the work so far |
| `/continue <harness>` | carry the work on in a new thread on another harness (§8) |
| `/btw <question>` | ask a side question about the thread without interrupting the agent; the answer is not kept |
| `/export-chat` | download the session as `{session name}-{session id}-{date}.md`, for debugging the harness |
| `/reviewer`, `/council` | insert `@reviewer(` / `@council(` and open its model step; nothing is sent as a slash |

**Writing help.** Three switches under Settings → Preferences → Writing help, all on by default and kept per browser. Project chat only.
- **Grammar check** underlines mistakes in red. Hovering shows the suggestions, a click takes the first, Alt+Enter fixes the word at the caret, and on a touch screen a tap opens the suggestions. "Ignore word" is remembered in the browser. English is checked in the browser as you type (not on phones or with data saver on). After a 2-second pause the session's harness rechecks sentences it has not seen, on its cheapest model; sentences with Malay in them are checked only there. Code, links, paths and mentions are never checked.
- **Next word** shows the likely next word in gray, from your past prompts kept in this browser. No model is asked.
- **Next prompt** shows what you may ask next in the empty composer, one small call to the session's harness after each turn that ended by itself, while the chat is on screen.
- Tab takes a gray suggestion, and otherwise moves the focus as usual; an open menu keeps Tab. The first Escape hides the suggestion, the next stops the agent. Suggestions are never part of the shared draft until taken, and a model that cannot answer means no suggestion, not an error.

**Reviewer and Council.** The `@` menu lists **Reviewer** and **Council** above the file results. Picking one inserts `@reviewer()` or `@council()` with the caret inside, and a second step lists Done, Auto (best available), Same as this session, `fix` / `implement`, and every signed-in harness's models, up to the limit (3 reviewers, 5 members). A mistake in a mention (an unknown option, too many models, a council with no question) shows under the composer, and Send stays off until it is fixed. The server reads the mention with the same parser.
- A **review card** under the answer shows each reviewer's model, why it was chosen, its verdict (Approved / Changes requested / Incorrect), cost, transcript link, and findings grouped by severity. A `file:line` opens the file. Each finding has a checkbox. **Ask agent to fix (n)** sends the checked ones (nits never), and the fix turn's message reads "From Reviewer (model)". The card also has **Review again**, **Review with…**, **Dismiss**, and **Stop** while running.
- A **council card** stands where the held turn waits, then above the moderator's answer. It has a member strip (seat, model, thinking / answered / dropped, transcript link), each round folded open to every seat's recommendation, confidence bar, reasons and risks with a "changed position" marker, the consensus (Unanimous / Majority / Split) with dissent, and cost, rounds and **Stop**.
- Both cards are rebuilt from the thread's log on reload. A running reviewer or round shows a skeleton.

**Shared composer and presence.** The draft in a thread's composer is synced to every tab and person viewing it (`composer` frames with a revision; a stale write gets the newer state back). Presence badges show who else has the page open, in their caret colour, pulsing while they type.

**Steering a running turn.** While the agent works, Enter (or the arrow beside Stop) dispatches `thread.steer { text }` (text only). It is refused with `conflict` on a thread with no turn in flight, and the composer then sends the text as an ordinary message. `decide()` appends `user.steered`, which the chat draws inside the running answer, where it was sent. The reactor hands it to the running agent:
- **Claude Code**: written to the CLI's held stdin as another stream-json user line. The CLI reads it at its next tool boundary; if the model had already finished, it runs a second pass in the same process. `--replay-user-messages` echoes each line back as it is read, and a `result` that arrives while a steer has not been echoed does not end the turn.
- **OMP**: OMP's own RPC `steer` command (one sent before the prompt waits for it).
- **Native loop**: added as a user message before the next model call, and once more when the model would otherwise end the turn.
- **Codex** (`codex exec` takes no input mid-turn), or a steer that arrives as a turn ends: sent on as the next message once the turn finishes, on the same model, harness and mode.

`steer.delivered { messageIds, mode }` says where each went: `live`, `queued` (the next `user.message` carries it, so the chat stops drawing the steer), or `dropped` (the turn was stopped or failed first; the tab that typed it puts it back in the composer). Steering the agent read is folded into the native loop's history and into transcripts. Ctrl/Cmd+Enter while the agent works stops it and sends the box once it has.

**Side questions (`/btw <question>`).** Answered once on the side, while the agent works or not. `thread.aside` records nothing. The reactor asks the thread's own harness (`ask` for Claude Code and Codex; one OpenRouter call on the thread's last model for native and OMP), giving it the thread's transcript and the question, with no tools. It takes no turn slot, because it must not wait behind the turn it is asked during. The answer comes back as a transient `aside.answered` / `aside.failed`, shown in a card above the composer until dismissed. It never enters the conversation or the agent's context.

**Exporting a session (`/export-chat`).** `GET /api/projects/:hash/threads/:id/export` (any member who can read the project) renders the session as Markdown: its context window (the latest reading, the CLI session's prefix and the knowledge it last saw), a table of turns with tokens, cost, tool calls and errors and the context after each (`turns.context_reading`, the turn's last `context.usage`), then every durable event in order -- messages, steering, thinking and text blocks, each tool call with its full input and result, injected context, permissions, subagents -- with any event it has no rendering for kept as JSON. Every session under it (`threads.parent_thread_id`, recursively: `ucch_agent` subagents, reviewers, council members; at most 200) follows, labelled by the event that started it. Nothing is truncated. Transient events (token deltas, progress) are not in the log and not in the file.

**Background commands.** Claude Code keeps a turn open while commands its agent started in the background run. Once the final answer is in and only shell commands are left, they are stopped and the turn ends as finished: after 10 seconds when all of them are dev servers (`dev-server.ts`), else after 5 minutes. A subagent is waited for as long as it runs. A steering message, an open permission prompt or a paused process stops the clock.

**Cancel.** "Stop" dispatches `thread.cancel`. The thread goes to `cancelling`, the run is aborted, and the turn closes with `agent.turn_completed` (or `turn.dequeued` if it never started).

**Attachments.** Files dropped or pasted into the composer are uploaded to staging (`POST /api/projects/:hash/uploads`, no size limit unless `UPLOAD_MAX_BYTES` sets one). Staging sits outside the project tree, so they aren't in `git status`. The model sees them as attachments. When asked, it moves one into the project with `attach_upload` (or a person does with "attach"). Unplaced uploads are swept after `UPLOAD_TTL_HOURS` (24). Image, PDF and text previews open in a dialog. A pasted YouTube, TikTok, Instagram or Facebook video link attaches the video's details and captions, and the agent can watch it with `video_read`. A picture opens whole in a dialog, where it can be zoomed (wheel, trackpad, pinch, buttons), moved, drawn on, labelled and cropped; Save replaces the composer's picture, or attaches the edited copy when it came from a sent message.

**Removing a session.** `DELETE /api/projects/:hash/sessions/:sessionHash` (with `?ifEmpty=1` the session is kept unless it is empty).
- Removal refuses while the agent is working, and refuses unsaved changes unless they were settled first. Settling pushes the branch when there is a remote.
- A worktree shared through handoff is removed only with its last session.

---

## 5. Agent providers ("harnesses")

| Harness | Requirements | Notes |
|---|---|---|
| **Custom** | an OpenRouter key (Settings → AI Provider, or the workspace's) | Without `OMP_ENABLED`, the built-in loop (`packages/agent`); with it, new threads run on **OMP**. A thread keeps the runtime it started on. |
| **Claude Code** | `claude` on the server's `PATH`, then a login (a terminal dialog runs the CLI's login with the account's own `CLAUDE_CONFIG_DIR`) or a pasted OAuth token | runs on the Claude subscription; `AGENT_ALLOW_HOST_SHELL` in production |
| **Codex** | `codex` on `PATH`, then a device login | runs on the ChatGPT subscription; the UI shows a terms warning that must be acknowledged |

**Settings → AI Provider** (`/setting/ai-provider`, `GET /api/providers`):
- each card shows installed, signed in, version and the last probe;
- a CLI can be signed out with `DELETE /api/providers/:id/credentials`;
- the **default provider** and **default model** are set under Settings → Preferences (`PUT /api/settings/default-provider`, `/default-model`).

The model list comes from OpenRouter's catalogue (`GET /api/models`).

**Permission modes** (Settings → Preferences; stored on the account, so they follow the person; `PUT /api/settings/agent-permission-mode`):
- `strict`: every call that changes something (an edit or a command) waits for an answer. Reads never wait.
- `normal`: edits and ordinary commands run. Risky commands (`isRiskyCommand`: destroying work, reaching past the project) wait.
- `allow_all`: nothing waits.

A waiting call shows a prompt above the composer: allow, deny, or "allow all for this session". Applies to Custom and Claude Code. Codex runs non-interactively in its own sandbox.

**The built-in loop's tools** (`packages/agent/src/registry.ts`):

| Preset | Tools |
|---|---|
| coding | `read_file`, `write_file`, `edit_file`, `delete_file`, `list_dir`, `glob`, `grep`, `bash` (when allowed), `web_search`, `web_fetch`, `attach_upload`, `current_time`, `ping` |
| research | `research_search`, `research_read`, `research_browse` in place of `web_search` / `web_fetch` |
| documentation | `doc_read`, `doc_inspect`, `doc_edit`, `doc_render`, `doc_diagram`, `doc_chart`, `doc_check`, `doc_skill`; no shell |

There is deliberately no push tool: agents may commit, only people push.

**Project knowledge.** Files under the project's `.agent/` (and AGENTS.md / CLAUDE.md, up to 16 KB) are given to every agent as context, as `context.injected` events. `.agent/index.md` describes the application and lists the folder; the harness detects the description once, from `package.json` or the README, and afterwards only refreshes the list.

**Environment variables.** Kept in `.agent/env.val`, committed with the project. Values are encrypted under a key derived from the project key, which is optional, set up in the new project dialog or under Manage, and never stored. The section is enabled once a key exists, and a value is only shown to someone who enters the key in the app. Names, tags and urls stay readable in the file, so anyone who can read the repository can read them. A public site never serves the file.

**Agents and environment variables.** A variable is referred to as `@{ENV-NAME}`, typed by hand or picked from the composer's `@` menu. A reference carries the name only: no value enters the chat, the event log or a model's context. When the project has variables, the turn has three tools (built-in agent, Claude Code, Codex and OMP; not Antigravity, read-only sessions, plan drafts, research turns or work from another computer):

- `env_list`: names, tags and links.
- `env_request`: one HTTPS request to a public website. References may stand in a header's value, the body, the path or query, or a login. The server puts the values in and sends it. Redirects are reported, not followed. Files are saved in the project.
- `env_run`: one shell command with the values in its environment. A reference in the command's text is refused, and so are names that change how programs load (`PATH`, `LD_PRELOAD`, `NODE_OPTIONS`, …).

Every use is asked on its own card, which shows the variables and the website or the whole command. No permission mode, "Allow All", API key or chat command answers it. If the project is locked in the browser, the card asks for the project key. **Allow once** covers that exact use. **Allow for this session** covers the same variables with the same website, or the exact same command, for up to 12 hours; it ends when it is revoked (Docs → Environment Variables), the session is archived, the variable or project key changes, or the server restarts.

A tool call waits 25 minutes. After that the turn ends and the question stays; answering it starts a new turn, which carries out exactly what was shown. A run waits meanwhile.

Values, and their common encodings, are replaced by their reference in everything that comes back. A value under 8 characters cannot be told from ordinary text, so results that may hold one are withheld. Hiding catches accidents: an approved command can read the value and could send it elsewhere.

**Enquiry.** A session that waits for its person says "Enquiry" in yellow in the sidebar instead of Running or a finished tick: an approval, an agent's question, a plan's questions or a plan to approve, a choice card (a usage limit, a provider that is down), or a run that needs them. It goes once they answer. What is open is kept in `threads.open_asks` (`open-asks.ts`), so a reload and a restart show the same. A pause comes before it, and a settled or archived session does not ask.

**Quota rail.** The sidebar shows a bar each for Claude Code, Codex and OpenRouter: percent used and when it resets, read from the vendors, cached for a minute (`GET /api/account/quotas`, `/api/account/openrouter/quota`). Claude Code and Codex readings are kept per provider and account. They are read again as soon as a window resets, after a turn is refused for its limit, and as a running turn reports its usage (Claude's `rate_limit_event`, the `rate_limits` in Codex's rollout). A window past its reset reads 0%, and a reading kept from before a failed ask says when it was checked. The bar shows the session window, or the weekly one when that is over 90% and fuller. A limit noted on an account is lifted early when its CLI says there is room.

---

## 6. Research mode

Toggle with **+ → Research** or `/research`. Each message runs a research turn in three escalating steps:
1. **Find**: `research_search` is Perplexity Sonar through OpenRouter (`RESEARCH_SEARCH_MODEL`). It returns an answer, its sources and a line on each.
2. **Read**: `research_read` fetches pages through Crawl4AI (`CRAWL4AI_URL`) as Markdown, several at once.
3. **Browse**: `research_browse` is a Browser Use agent (`BROWSER_USE_API_KEY`). `research_read` escalates to it by itself on a bot check, login wall or 403.

Without a backend, the tool tells the model what's missing. On Claude Code or Codex, research runs first on OpenRouter, using the default model, as a brief. The brief is appended to the message for the CLI, recorded as `context.injected`, and its cost is folded into the turn.

---

## 7. Documentation mode (documents)

Toggle with **+ → Documentation** or `/documentation`. This mode creates, edits and reads PDF, DOCX and DOC files.
- **New documents** are Markdown with `type:` in the front matter (`report`, `spec`, `api-reference`, `proposal`, `runbook`, `memo`). Each type is a preset over one Typst template (`packages/agent/doc-kit/templates/base.typ`), so the model writes content and the template owns the layout.
- **Pipeline**: `doc_render` (Markdown → Pandoc → Typst → PDF, `.docx` or `.html`; ` ```mermaid `, ` ```dot ` and ` ```vega-lite ` fences become figures) → `doc_check` (page budget, fonts, links, overflow, captions, outline) → `doc_inspect` (a vision model, `DOC_VISION_MODEL`, reviews the rendered pages) → patch → re-render. At most two review rounds; three failed renders of one file stop the loop.
- **Editing** keeps a `.docx`'s styles (`doc_edit`). PDFs support forms, pages and metadata.
- Renders run one at a time server-wide (`DOC_JOBS_MAX`).
- On Claude Code or Codex, the message is handed over with the same rules and the kit's script paths, for the CLI to run with its own shell.

---

## 8. Context, compaction, handoff and memory

- **Context meter**: the last completed turn's measured prompt and reply against the model's window.
- **Built-in loop**: the oldest tool results are pruned automatically, then the older half is compacted into a summary (`SEARCH_MODEL`) when the window is still too full.
- **OMP threads**: `/compact [focus]` and `/handoff [focus]` (`thread.compact`, `thread.handoff`) run OMP's own commands on its session (`thread.compaction_requested` → `thread.compaction_finished`).
- **Cross-provider handoff**: `/continue <harness>` (`thread.handoff_to`).
  1. A small model writes a brief from the thread's log: work done, decisions, next steps.
  2. A new thread "Continued: …" opens on the target harness **in the same worktree**, with the brief folded under "Handoff brief".
  3. The two threads link with "Continued in →" / "Continued from ←".
  4. While the brief is written, the composer shows "Writing a brief … for <harness>…". A failure ends with `thread.handoff_failed`.
- **Another account at a usage limit**: a Claude Code or Codex session whose plan runs out moves by itself to another of the person's accounts of that provider, when one is signed in, fits the project and has room. It keeps its model; the failed message goes over with a brief. This comes before everything below, and only ever happens at a limit. A subagent does the same.
- **Subagents at a switch**: the brief lists the ones the limit stopped, with their tasks and an equally strong model on the new harness (Sonnet and Sol stand in for each other), for the new session to start again. Background `ucch_agent` ones still running are named so they are not started twice.
- **Automatic handoff on a usage limit** (workspace setting): a Claude Code or Codex turn that fails on its plan's limit continues on the fallback provider with the failed message. This happens once per chain.
- **Trying a failing provider again**: a turn that fails because the provider is overloaded, unreachable or too slow is tried again by itself, up to 9 times over about 2 hours (a subagent 5 times; an agent program that exited, twice). The chat says when the next try is, with **Try now** and **Cancel**. A turn that had started work carries on in its session; one that had not is asked again. Sign-in, billing, refused-request and unknown errors are not tried again. A session gets at most 24 automatic tries in 24 hours.
- **When the tries run out**: a chat shows a card to try again or pick another harness. A run moves once to another signed-in subscription (the workspace's fallback first, never a paid key), and asks when none is left. A subagent's parent gets the failure.
- **Asking on a usage limit** (when nothing is automatic, or the fallback is limited too): a card above the composer asks how to go on.
  - Another harness, with the model to run picked from its list. The failed message goes over with a brief. The card says why the person's other accounts could not take over.
  - Wait: a time to continue on the same account, by default just past the reset the CLI reported. The session keeps its conversation and model. A turn that had begun its work is told to carry on; one refused before it did anything is sent again. The waiting turn survives a restart (`threads.scheduled_resume`), can be moved, run now or cancelled, and gives way to any message or harness switch. An archived or settled session is not resumed.
  - A subagent no subscription can carry asks the same on its parent. Only a background one can wait, and that wait does not survive a restart.
  - A subagent session no tool call is running (one a restart continued, or one messaged after its run) gets the same automatic chain without a card. With nothing left it waits for the reset by itself (plus up to a minute at random), its inbox held, and tells its parent.
  - Agent messages are not delivered to a session whose limit is still open: they wait for the switch, the resume or the person's next message.
- **Subagents across a restart**: a background `ucch_agent` subagent a restart cut off continues on its own session (same CLI session, pointed at its progress file) and its parent sees `agent.subagent_resumed`; it is failed only after 3 restart continues within 30 minutes. A foreground one is started again by its parent's continued turn.
- **Memory** (workspace setting, OMP): one mnemopi bank per project. OMP turns recall and retain facts. With the bridge on, Claude Code and Codex get `omp_recall` / `omp_retain`. Optionally, each completed CLI turn's final answer is scanned for durable facts. The memory card (Settings) shows counts only and can clear a bank (`GET/DELETE /api/omp-memory/:projectId`).

---

## 9. OMP features

All of these need `OMP_ENABLED`, the pinned `omp` binary (in the image) and an OpenRouter key.
- **Subagents**: OMP's `task` (and Claude Code's `Agent`/`Task`) show as one card per call, with each subagent's progress and result (`agent.subagent_started/progress/finished`, `subagents` table). Up to `OMP_WORKERS_PER_TURN` (4) at once. They work in an isolated copy of the worktree when the workspace turns on isolated fan-out. Background `ucch_agent` ones outlive the turn that sent them: until they are back the chat says "2 subagents still working" above the composer, with Stop, and the session counts as running in the sidebar and the workspace list (`activeAgents`, read from `agent_runs`). A session the sidebar shows as paused always has its paused card in the chat, with the reason: both read the same row (`usePausedSession`). A turn that finishes before a resource stop reaches it is done, and no continue is scheduled.
- **Code review** (the "Review" button in the Git view; `review.run` command):
  1. `omp-review.ts` reads the diff (uncommitted, branch or commit) and hands it to OMP's bundled `reviewer`.
  2. The verdict (correct or not, why, and findings with priority P0–P3 and confidence) is stored in `reviews` and shown in a banner (`review.requested/completed/failed`).
  3. Findings can be picked and sent to the session's agent as a message.
- **OMP bridge** for Claude Code and Codex (workspace setting): the CLIs get `omp_task` (scout, reviewer, security-reviewer, sonic), `omp_review`, `omp_symbols`, `omp_rename`, `omp_codemod`, `omp_debug`, `omp_recall`, `omp_retain`, `omp_handoff_brief`.
  - Each call is one `omp` process, billed to OpenRouter.
  - Calls are limited by `OMP_BRIDGE_MAX_SECONDS` and `UCCH_BRIDGE_MAX_CALLS`, and take a slot from the server's scheduler.
  - The same bridge is wired into `claude` / `codex` started by hand in a project terminal.
  - It also works in a personal Claude Code outside UCCH; see `README.md`.
- **Trusted repository** (project preference): lets OMP run the repository's own LSP and debugger config. Hooks, MCP, skills and rules stay off regardless.

---

## 10. Files and editor

**UI.** The project view's file tree (right column) and editor, the same in every session (each session sees its own worktree).
- **Tree**: create, rename, move (drag), delete, download, upload by drop. **Download** takes any file at any size, and a folder as a .zip; both are streamed. Material file icons (`/file-icons`). Font size is a preference.
- **Editor**: CodeMirror 6 with syntax highlighting, loaded on first use. Optional **modal keybindings** (vim, with Doom-style emacs chords and a leader-key picker; Settings → Preferences). In vim mode, yank, delete and change copy to the system clipboard and `p`/`P` paste from it; named registers and `"_` do not touch it. Where the browser refuses clipboard reads (plain HTTP), `p` pastes what vim last copied. Configurable syntax colours, fonts and themes.
- **Previews**: images (pan and zoom: keyboard, wheel, pinch, touch), PDFs and videos (MP4, M4V, WebM, MOV, MKV, OGV) replace the editor. Videos stream by range, so size does not matter; one the browser cannot decode offers a download instead. Text, Markdown and Mermaid render where useful.
- **Co-editing**: an open file is a Yjs document on the collab service. Everyone's carets show in their colour. A change on disk (agent, terminal, `git checkout`) is merged into the open document without losing typing (§13).

**Flow.**
- Reads: `GET /api/projects/:hash/files` (tree), `GET …/file?path=` (text), `GET …/file/raw?path=` (bytes under an extension-derived type, sandboxed).
- Writes: `PUT …/file` (save), `POST` (create), `PATCH` (rename or move), `DELETE`.
- `?session=<hash>` selects a session's worktree.
- Every path is confined (no `..`, no symlinks out, no `.git` writes).
- Writes publish `file.changed`. Changes from anything else are picked up by the file watcher.

---

## 11. Search and replace

**UI.** The search sidebar: a query with case-sensitive and regex toggles (a plain query is literal). Results are grouped by file with highlighted matches; clicking one jumps the editor to it. Ticked matches can be replaced.

**Flow.**
- `GET /api/projects/:hash/search?q=…` runs ripgrep in the tree, respecting `.gitignore`, and returns each line with match ranges (capped; the response says when it was cut short).
- **Replace** (`POST …/replace`) sends back only the matches the user left ticked. Each is re-checked against the file as it is now, and replaced only if the pattern still matches at the same place. Otherwise it is reported as stale.

---

## 12. Git and GitHub

**UI.** The Git view (laid out like GitHub Desktop):
- **Toolbar**: "Current branch", a menu with a filter, **New branch** and the default branch first, and one remote button whose label says what it would do: add remote, pull, push, or fetch. In a session with a folder of its own it speaks of the branch the work is for.
- **Merging by itself** (`session-landing.ts`): opening the changes of a session with a folder of its own commits what is left under the session's title and merges it into its branch, once per visit. While its agent works, that waits for the turn to end. Uncommitted edits in the project's folder stay as they are; only an edit to the same file stops the merge. The session goes on from the merged commit. The branch is pushed only when the project pushes by itself. People who may only read see what is waiting and merge nothing.
- **When it will not merge**, nothing changes, and a banner has two ways on. **Fix with AI** puts the conflict in the session's folder and asks its agent; the work merges when that turn ends with no conflict left. **Save as a new branch** keeps the work on a branch with a name and leaves the other alone. The Settle window offers the same two.
- **Changes**: every changed file with a checkbox that is its staged state. Commit with a summary, a description and a button naming the target branch (⌘/Ctrl+Enter). Discard asks first.
- **History**: commits on the branch with their diffs. A shallow clone offers the rest of the history.
- **Diffs**: unified, with two line-number gutters, highlighted by the editor's grammar.
- **Merge conflicts**: a banner, per-file resolution (take ours, take theirs, or mark resolved after editing), and abort.
- **Review**: an OMP code review of the changes (§9).
- **On a phone** (below 768 px) the list and the diff take turns: picking a file, commit or pull request opens it full width with a Back button. The toolbar keeps the branch and the remote button; merge, review and full history are in its `⋯` menu.

**Flow.** REST routes under `/api/projects/:hash/git/*`:
- reads: `status`, `diff`, `log`, `branches`, `commits/:sha`, `commits/:sha/diff`, `remote`;
- writes: `stage`, `unstage`, `discard`, `commit`, `checkout`, `branches`, `fetch`, `pull`, `push`, `remote` (POST/PUT/DELETE), `resolve`, `merge/abort`, `landing` (POST, with `/branch`, `/fix` and `/push`; GET says what is waiting).

The server caches reads per working tree (`git-cache.ts`) and invalidates them on `file.changed` and git actions. Every git write is announced so all tabs refresh, and is written to the activity log. Pushing and pulling authenticate with the project owner's git account for that server (the project's own one first, else the oldest that matches, else the GitHub sign-in) through a credential helper scoped to that origin, and the token never goes on a command line. Commits use the account's name and email.

**Settings → Git Provider** (`/setting/git-provider`): any number of named GitHub, GitLab and Gitea accounts (`git_accounts`, `/api/account/git-accounts`). GitLab and Gitea take a server URL: https anywhere, http only where every address is loopback or private, checked on each connection. A token is checked live before saving, encrypted, never shown again, and tied to its server; only the name and the token can change.

**Settings → API access** (`/setting/api-access`): how another application works as the person. It shows the API URL (`https://<host>/api/v1`, the same for everyone), personal API keys (read only, or read & write; shown once, stored as a hash) and webhooks (`webhooks.ts`: signed notices of what happened, never of what was said). A key does all project work and reads AI usage; it cannot change the account, read stored secrets, manage keys or webhooks, or run the server (`apiKeyRefusal`). It stops at once when it is revoked, expires or its account is suspended, and its sockets and streams close. See [`api.md`](./api.md).

**Settings → API keys** (`/setting/api`): a Resend key (and the older OpenRouter one), each encrypted and checked live against the provider before saving (`PUT /api/account/keys/:provider`). A stored key can be revealed or copied for 30 seconds after a password step-up (`POST /api/account/reauth`, then `POST /api/account/keys/:provider/reveal`); every reveal and copy is recorded in Activity.

---

## 13. Terminals

**UI.** Terminal tabs in the project view (xterm.js), as many as the caps allow. Full-screen programs, colours and job control all work. Each terminal's working directory is the project (or the session's worktree).

On a touch screen a row of keys sits under the terminal: Esc, Tab, Ctrl, the arrows and Ctrl+C. Ctrl is held for the next character typed. The header's project commands are one terminal-icon button that opens their list, with a dot while something runs or after it failed. On a phone they are in the view picker.

**Flow.**
1. `terminal.create` → the server spawns a PTY (`@lydell/node-pty`) running a login shell as the server user, with a rebuilt environment and child priority (OOM score ≤ 500, nice ≤ 5).
2. Input and resize travel as `terminal_input` / `terminal_resize` frames on the shared socket. They bypass the engine, so keystroke echo stays around 2 ms p95 under load.
3. Output is pushed as `terminal.output` on the `terminal` topic.
4. `terminal.close`, or `TERMINAL_IDLE_MINUTES` (15) without typing, ends it.

**Rules.** At most `TERMINAL_MAX_PER_PROJECT` (10), `_PER_USER` (5) and `_TOTAL` (40) at once. Over a limit the terminal says so, and nothing queues. In production, terminals need `AGENT_ALLOW_HOST_SHELL`.

**CLI logins** for Claude Code and Codex also run in a terminal dialog (`login-terminal-dialog.tsx`), with the account's credential directory.

**Server agent.** In the Terminal section (SSH servers), the Agent panel beside the shells works on one server with the session chat's composer and message view:
- **Harnesses and pickers.** Pick the harness (native, Claude Code, Codex, OMP, Antigravity), model and effort. A context meter shows how full the context is.
- **Attachments and voice.** Attach or paste files: pictures go to the model, other files are copied to `~/.ucch/uploads/<chat>/` on the server. Voice uses the browser's own speech recognition.
- **Approvals.** Every command and every file change on the server waits for approval, unless "Allow for this conversation" was chosen. With a terminal open on that server, commands are typed into it.
- **Queue.** Messages sent while the agent works wait in a queue of up to five. Each can be removed, and they send in order when the turn ends; after Stop, the queue waits.
- **History.** Conversations belong to the person who wrote them and are kept per server until deleted from the history list.

---

## 14. Live preview

**UI.** The globe button in the project's top bar: enter the dev server's port (or, for plain HTML, a folder to serve). You get:
- **Share address**: `https://<ROOT_DOMAIN>/{hash}/preview` (paths after it are passed on).
- **App origin**: `https://p{port}-{hash}.<ROOT_DOMAIN>`.

The dialog shows "Listening" / "Nothing on port" live.

**Flow.**
1. `PUT /api/projects/:hash/preview` stores the port or folder.
2. `GET /api/projects/:hash/preview/open[/*]` checks membership, mints a single-use ticket and redirects to the preview host.
3. The preview host swaps the ticket for its own cookie, which holds only while the session it came from and the membership do.
4. `preview.ts` proxies HTTP and WebSocket upgrades to the project's loopback address, only on its saved port.
5. `port-watcher.ts` probes the port while someone has the project open and pushes `port.opened` / `port.closed`.

**Sharing a port.** On the Linux server, each project gets a stable address in `127.0.0.0/8`. A project's sessions and worktrees share that address. Open a new project terminal after upgrading. Set the same preview port in both projects and start each app in its own terminal. For Laravel, both can use `php artisan serve --host="$UCCH_PREVIEW_HOST" --port=8000`. The existing Laravel Dev button picks up the address automatically. For other servers, pass `$UCCH_PREVIEW_HOST` to their bind option. Stop any previous server bound to all interfaces on that port first.

`preview-bindings.ts` reserves addresses under `RUNTIMES_ROOT/preview-hosts`. The gateway, status checks and agent browser use the same target. Linux checks shared localhost and wildcard listeners against the process's checkout or session worktree through `/proc`. An unmatched listener stays unavailable. Simultaneous use of the same port requires separate bind addresses and a server running on the gateway machine. Other operating systems retain the original localhost routing.

**Rules.** Any member of the project's workspace may open it. Vite 6+ needs `server.allowedHosts: true`. In production, previews need the wildcard DNS record and certificate. Locally, `*.ucch.localhost:3001` works with `PUBLIC_PREVIEW_PORT=3001`.

---

## 15. Documentation (notes)

**UI.** `/{ws}/p/{project}/documentation`: a page tree (create, nest, drag to move, icons, covers) and a rich editor (Tiptap): headings, lists, tables, callouts, code, links to other pages, images, embeds, Mermaid diagrams, tldraw whiteboards and emoji. Markdown can be pasted. There is search by title and by content (`GET …/notes/search?q=`). The page width is a project preference. The documentation page has four tabs (`?view=`): **Notes**, **Diagrams** (§16), **References** (a placeholder) and **Keys** (§3). In a session, the book button in the top bar opens the same pages, diagrams and variables in the right-hand column, where the file tree opens. On a phone it is **Show documentation** in the session's menu.

**Flow.**
- `GET/POST /api/projects/:hash/notes`, `GET/PATCH/DELETE …/notes/:noteId`, `POST …/notes/:noteId/move`, `POST …/notes/assets` (images).
- Bodies are ProseMirror JSON, with a plain-text copy for search.
- **Co-editing**: an open page is a Yjs document (`note:{id}`) on the collab service, authorised by a ticket the API redeems. Viewers are read-only. Saves are debounced, stored in `note_ydocs`, and projected to `notes` with a `note.changed` event. Writes from outside an editor (the API or an agent) are applied into the live document.

---

## 16. Diagrams

**UI.** Documentation → Diagrams: one tab per kind: Database, Architecture, System Flow and User Flow (`?diagram=`), edited in an embedded draw.io (the admin's server, or the public one). "Update with AI" asks an agent to draw the diagram from the codebase, as Mermaid, which draw.io turns into shapes; "Import Mermaid" does that with the file as it is. In a session the documentation sidebar lists the diagrams the project has, and the plus on its **Diagrams** title adds one of the kinds it lacks.

**Flow.**
- Diagrams are files at `.agent/diagrams/` in the project: `<kind>.drawio` (the drawing people edit) and `<kind>.mmd` (the Mermaid agents write), versioned with the code and read by every agent as project knowledge.
- `GET /api/projects/:hash/diagrams` lists the kinds that have either file.
- `POST /api/projects/:hash/diagrams/:kind/generate` runs a native-loop job (counted against `AGENT_MAX_NATIVE_TOTAL`), and `GET` reports its state.
- The output goes through `mermaid-repair.ts`, so model-written labels parse.
- With a `.mmd` and no `.drawio`, opening the diagram shows the Mermaid imported and writes nothing until it is edited. A save over someone else's is refused and reverted to theirs.

---

## 17. Tasks board

**UI.** `/{ws}/p/{project}/tasks`: a Kanban board with columns **Idea → Research → Ongoing → Verification → Done**.
- People create cards (title, description, references: URLs, files and uploads) and drag them between the columns a person owns. The middle columns belong to the AI.
- A card shows its stage and status (`idle`, `running`, `needs_input`, `failed`). Its detail dialog shows the request, the research brief, the verifier's verdict, and the feedback box.

**Pipeline** (`task-pipeline.ts`), run as the project owner on the board's provider and model (project preference), or the owner's default:
1. **Research**: a "Task: <title>" thread runs a research prompt that makes no changes and writes a brief (`research` mode on the built-in loop).
2. **Ongoing**: the same thread does the work, with the brief and a digest of the project's documentation.
3. **Verification**: a separate "Verify: <title>" thread checks the work against the card and replies with a verdict. With the workspace's "verify with OMP" setting, OMP's `task` agent verifies and cites file and line.
4. **Passed** → Done. **Failed** → `needs_input`: the person answers why (`POST …/tasks/:id/feedback`), and the next round gets the verdict and the answer. An error → `failed`, with a Retry button (`POST …/retry`).

**Automation** (`PUT …/task-settings`): "Auto Run Tasks" moves Idea cards to Research on chosen weekdays at a time in a timezone (`task-scheduler.ts`). A run missed by a restart still starts within a grace window.

**Queue** (`session-queue.ts`, `/api/threads/:id/queue`). Planned tasks sent one after the other in one session, each once the turn before it has ended. A failed task does not stop the next; two in a row do, and so do a cancelled turn, a usage limit and a session that refuses messages. A turn the supervisor stopped counts by how its follow-up ends. The queue is kept in `session_queues` and survives a restart: a task whose message never went is sent, one whose turn was cut off is waited for as that turn continues, and later tasks are checked again (still Planned, the starter may still write). An ended queue is shown for 7 days, without its messages.

**Settled sessions** (`settled-tasks.ts`). Settling a session moves the tasks it ran (`thread_id`) from In progress or In review to Done, and stops a check still running on them. A settle that fails on a conflict and a discarded session move nothing. At start, tasks of sessions settled earlier are caught up, except ones changed since the settle.

**Archive** (`task-archive.ts`). A task that has been in Done for 7 days leaves the board and `.agent/todo.md`. Checked at start and hourly. Its title, description, project and completion time are appended to `logs/completed-tasks.log` beside `WORKSPACE_ROOT` (`TASK_LOG_FILE` to change it), one JSON object per line, and recorded in the Activity log as `task.archive`. The week counts from entering Done (`completed_at`): edits do not restart it, moving the task out and back does. The row is kept with `archived_at` set.

**Conflicts.** Edits are optimistic and per-field. The server refuses only when a field you changed was changed by someone else meanwhile (`field-guard.ts`).

---

## 17a. Projects page

**UI.** `/{ws}/projects`, the icon below Tasks: every project of the workspace as a **board** or a **list**, in five stages: Plan, Ongoing, Production, Maintenance, Archive. Projects that existed before the page started in Ongoing. Search matches a project's name, description, goal and type; "All types" filters by type.
- A card shows the name, description, current goal, progress through the project's tasks (done of total), a link tag, what its sessions are doing (working, waiting for you) and its type: Personal, or a name you type.
- Cards are dragged between stages on the board, or moved from their menu. **Edit details** sets the rest. **Create** in a stage makes a project there.
- Changing a card needs the same right as renaming the project. Archive only hides the project from the Orchestrator tab: nothing is stopped or deleted.

**API.** `GET /api/workspaces/:id/project-board`, `PATCH /api/projects/:hash/board`.

---

## 17b. Orchestrator

**What it is.** One session per project, shared by its members and made the first time somebody opens it from the sidebar's **Orchestrator** tab. It looks like any other session, with a crown tag at the top. It plans and hands work out; the sessions it starts (its **staff**) do the work, so its own chat stays short.
- It is read-only: no edits, no shell, no subagents of its own. Antigravity cannot be held to that, so the Orchestrator does not run on it. It cannot be archived, deleted or handed off; its harness can be changed.
- Projects on a person's computer and quick-session workspaces have none.

**Staff.** A staff session is a normal session with a folder and branch of its own. It is listed under its Orchestrator, not in the Sessions tab, and its chat links back.
- The Orchestrator names a model, or a size (light, standard, deep). The server then picks the signed-in subscription with the most room. A model only OpenRouter has asks the person first.
- At most 4 work at once in a project. After 40 turns with nothing from a person, the Orchestrator asks whether to go on.
- It can also read, message and stop sessions people started themselves. It cannot delete them.
- Before it starts a job, and on request, it is told which unmerged sessions change the same files.

**Merging.** A staff session ends with a report: done or blocked. After "done" the project's checks run. When they pass, the work is merged into the project's branch on the server as a commit of its own. **It is never pushed**, even in a project that pushes by itself. Merges go one at a time.
- Checks fail: the session is told, and nothing is merged.
- No checks: the person is asked before the merge.
- Conflict: the session settles it, twice at most, then the person is asked.
- A restart in the middle carries on where it stopped.
- Looking at a staff session's changes merges nothing. When its work is blocked (checks that stay red, "Leave unmerged", or it says it cannot go on), its Changes view says why and offers **Merge into {branch}**. A person's word is enough, even after failed checks. It is merged like the Orchestrator's own: not pushed, and sent back to the session on a conflict.
- Settling a staff session merges its work too, and does not push it either.
- Until it is merged, staff work cannot be pulled, pushed or moved to another branch from there.

**Questions.** Everything a session of the project asks (a question, a plan, a permission, a choice) also shows above the Orchestrator's message box, one at a time. Only a person answers. The answer goes to the session that asked, which carries on. The first answer counts: the card then leaves both places, and a second answer is refused. Messages from the Orchestrator to a session that waits are held until it is answered. Tasks → Inbox lists the same questions under **Waiting for you**; a row opens the Orchestrator at that question.

**API.** `GET /api/workspaces/:id/orchestrators`, `POST /api/projects/:hash/orchestrator`, `GET /api/enquiries`, `GET /api/projects/:hash/enquiries`.

---

## 18. Timeline (removed)

The Gantt timeline was removed; planning is done on the Tasks board (§17). Its `timeline_tasks` table is kept, unused.

---

## 19. Database manager

**UI.** `/{ws}/database`: a phpMyAdmin-style manager for MySQL/MariaDB and PostgreSQL servers saved in the workspace.
- **Overview**: connections online, databases, tables and total size, then every database of every connection. Each server is checked on its own when the page opens, so an offline one shows its error and **Retry** without holding up the rest.
- **Connections**: add by fields or by pasting a URL. The connection is tested on save, and the password never comes back. Edit and remove connections.
- **A server**, by tab: Databases (create, rename, copy, drop), SQL, Status (counters, processes), User accounts, Export, Import, Settings, Replication, Variables, Charsets, Engines, Plugins. Tabs an engine lacks are left out. An account without the privilege is told which one is missing.
- **A database**, by tab: Structure (tables with sizes, actions on ticked tables, data dictionary), SQL console (a result per statement, history, saved queries, explain), Search (every table), Query (a builder that writes the SQL), Export, Import, Operations, Privileges, Routines, Events (MySQL), Triggers, Designer (tables and their relations as a diagram).
- **A table**, by tab: Browse, Structure (columns, indexes, foreign keys, suggested types, `SHOW CREATE`), SQL, Search (by column, a range on a plot, find and replace), Insert (several rows, functions), Export, Import, Privileges, Operations, Triggers. Destructive actions ask first, and dropping needs the name typed.
- **Browse** is a grid:
  - Columns are moved, resized, hidden and pinned; rows are pinned; the layout is kept per table in this browser. Filters, several sorts, a search and saved views narrow the rows, and the filter and sort are in the address.
  - Cells are selected, copied, pasted and filled like a spreadsheet. One edited cell saves at once. A paste, fill or cleared range waits for **Save**, which writes all of it or none, 1,000 rows at a time. MyISAM and similar engines cannot undo a failed batch, and the grid says so.
  - An edit is refused if the row changed meanwhile: **Use theirs** or **Keep mine**. Undo and redo cover saved edits.
  - Pages or endless scroll, expandable rows with linked records, groups by a column's value, and totals under columns.
  - A table without a primary key, and a view, is read-only.
- The list of tables on the right can be hidden; the choice is remembered. On a phone, a tapped row opens in a sheet.

**Flow.** `/api/workspaces/:id/database-connections`, `/api/database-connections/:id[/databases[/:db]]`, the server's own routes under `/api/database-connections/:id/server/*`, and the manager under `/api/database-connections/:id/db/:db/*` (see [`reference.md`](./reference.md#http-api)). Each request opens and closes its own connection. Identifiers are quoted. Row writes bind their values; filters, searches and definitions write them as escaped literals (`db-manager/filter-sql.ts`). Exports stream to a file.

**Dev databases.** In the container, projects reach the embedded Postgres (`127.0.0.1:5432`) and, with `ENABLE_MYSQL=true`, MariaDB (`:3306`) as the `dev` user. The `dev` user may create databases but can't reach the harness's own database.

---

## 20. Activity log

**UI.** `/{ws}/p/{project}/activity` for a project, and the account-level feed (`GET /api/activity`), with filter chips by action.

**Flow.** Every command and every successful REST write produces an `audit_log` row and a live `audit.recorded` event. REST writes are described by `route-audit.ts`; routes with richer entries write their own (notes, files and tasks carry diffs). Bodies are never logged: no key values, passwords or SQL. Repeated saves of one thing by one person fold into one line. Rows are kept forever unless `AUDIT_RETENTION_DAYS` is set.

---

## 21. Public sites

**UI.** Project Preferences or the notes' settings: turn on the **public site**. Its address is `/shared/{slug}`, where the slug is the project's name plus six random characters. The slug is minted once and kept. The site shows, read-only:
- **Notes**: the same renderer as the editor, locked (`/shared/{slug}/notes/…`).
- **Documents**: the project's files, a tree plus a highlighted viewer (`/documents?path=`).
- **Timeline**: git history grouped by day (`/timeline`).

**Flow.** `GET/PATCH /api/projects/:hash/public` toggles the site. The site reads `/api/public/:slug[/notes|/files|/file|/log|/uploads/:id/content]` with no session, rate-limited to 120 requests a minute per address. When the site is off, those routes answer 404.

---

## 22. Settings and personalisation

**Account Setting** (from the profile menu, `/setting/{page}`; these follow the person across workspaces):

| Page | Holds |
|---|---|
| `account` | name, email, password, avatar (§1) |
| `preferences` | default model, agent permission mode, chat view, widget follow-ups, modal keybindings, editor and file-tree font sizes |
| `api` (API keys) | Resend key (§12) |
| `api-access` (API access) | API URL, personal API keys, webhooks (§12) |
| `skills` | the person's skills: trigger word, Auto or Permission use, audit findings and approval, the session skills are built in (below) |
| `ai-provider` (AI Provider) | Claude Code, Codex and Custom cards: install state, sign-in, token, sign-out (§5) |
| `git-provider` (Git Provider) | GitHub, GitLab and Gitea accounts (§12) |
| `usage` | the person's tokens and cost, and storage per project |
| `activity` | the account's own activity feed (§20) |
| `theme` | light/dark/system, accent hue and palette, syntax colours with a live preview, saved presets |

**Workspace Settings** (`/{ws}/workspace-settings/{page}`; each member sees every page, and controls their role can't use are left out):

| Page | Holds |
|---|---|
| `general` | terminals per project, browser tabs per session, deleting settled session data |
| `members` (Members & Roles) | members, roles, per-member project and session permissions (§2) |
| `sharing` | invite links (§2) |
| `harness` (Harness) | agent settings (every turn bills its sender's own account): auto-handoff, bridge, memory, isolated fan-out, verify with OMP (§2, §8, §9) |

Browser-only preferences (font sizes, keybindings, theme presets, document width) live in `localStorage` and apply immediately.

**Skills** are folders (`SKILL.md` plus reference files and scripts) built in a session chat of a hidden workspace, one per account, which cannot be shared, renamed or deleted. The chat can distil a video, a repository or a GitHub skill into one; fetched content is treated as untrusted. A change to a skill is audited (fixed rules, then an AI review with no tools) and it is not used until it passes or the person approves that exact content; if the review cannot run it stays pending. A skill is used when the model picks it (asking first in Permission mode: once, for the session, or always) or when a message starts with `/word` or contains its trigger word, which counts as permission. Subagents cannot ask; they use a skill only if it is Auto or already allowed for the session.

**Quick menu** (search field and palette): create projects, sessions, todos, workspaces and databases; jump to projects; switch workspaces. Unavailable actions show disabled with the reason.

---

## 23. App shell, PWA and offline

- **Shell**: an icon rail (Dashboard, Connections, Tasks, Projects and the rest of `sections.ts`; settings from the profile menu), a section panel, a header with breadcrumbs and the project's view switcher, and a collapsible right column (files). When the sidebar is collapsed, hovering a rail icon shows its panel as a flyout. There's a skip link for keyboard users.
- **Instant navigation**: every click paints the target page's skeleton in the same frame. Recent projects' content comes from the persisted cache.
- **PWA** (`NEXT_PUBLIC_PWA=1`): installable (manifest and icons), with a Serwist service worker. `/offline` lists recently visited pages that are cached. An **update toast** appears when a new `BUILD_ID` is deployed.
- **Health**: `/health` (server, database and web) and `/healthz` (web).

---

## 24. Observability (operators)

- `GET /metrics`: Prometheus text (event loop, memory, GC, engine queue, WebSocket, HTTP by route, web requests by kind, DB pool, per-service and per-child memory and CPU, OOM kills, web vitals by page template). Loopback only unless `METRICS_TOKEN` is set.
- **Reliability** (Settings → Admin → Servers): how many turns needed a person, what recovered by itself, failures by kind and server crashes, for the last 24 hours, the last 14 days and the 14 days before automatic retries.
- **Watchdog alerts** to the log and `ALERT_WEBHOOK_URL`, also when a session or run needs a person, a restart left sessions stopped, or the server crashed (§12 of [`solutions.md`](./solutions.md#12-operations-limits-alerts-metrics)).
- `scripts/pg-top.sh`: the slowest statements from `pg_stat_statements`.
- **Load testing**: `scripts/load/` (load generator, profile, summariser, a fake Claude CLI, a mock OpenRouter); see `scripts/load/README.md`.

---

## Open work

### Defined but not working

| Item | State |
|---|---|
| **Per-turn checkpoints, revert and fork** | `thread.revert`, `thread.fork`, `checkpoint.captured` and `checkpoint.reverted` exist in the protocol, `decide()` and the projections. Nothing captures a checkpoint, so revert always answers "this turn has no checkpoint to revert to". Fork creates an empty "Fork" thread without the conversation. Nothing in the UI calls either. |
| **Project containers** | `project.start` / `project.stop` and `container.state_changed` describe per-project Docker containers, which aren't built. Everything runs in the one container as the `node` user. `file.write`, `git.commit` and `git.push` as *commands* require a running container and so always refuse. The real file and git operations are the REST routes (§10, §12). |
| **Published previews** (`pv-{hash}`) | `preview.publish` / `preview.delete`, the `previews` table and the hostname grammar exist. No build of a frozen commit preview exists, and `preview.published` is never emitted. Live previews (§14) work. |
| **Publish** and **Todo** rail sections | placeholder pages (`SectionPage`) |
| **References** tab of the documentation | a placeholder |
| **Resend key** | stored and encrypted, used by no feature yet |
| **Manage page** uptime and context figures | placeholders, labelled as such |

### Open tasks

- **OMP rollout**:
  - OM8.1: settings UI for the OMP toggles beyond the workspace harness page.
  - OM8.2: an optional `omp-login` terminal for subscription logins in OMP, with a terms warning.
  - OM8.3: OMP in metrics and resource sampling.
  - OM8.4: load test with OMP in the mix.
  - OM8.5: `OMP_ENABLED` on by default.
  - OM8.6: a version-bump procedure (re-record the fixtures, update the SHA-256 and `PI_NATIVES_DIR` warmup).
  - OM8.7: retire the native loop once no thread is bound to it (`NATIVE_LOOP_FALLBACK=false`, then delete).
- **Performance leftovers** (2026-10-27 re-measure):
  - sign-in triggers 19 RSC requests (target 15);
  - cold-data clicks reach 703 ms p95 (target 600);
  - a 2,000-token answer takes 696 frames (target 675).

  One-join state loading in the engine (PF1.12) was measured at ~0.5% and dropped: the cost is in the append.
- **CI**: confirm `ci.yml` and `image.yml` run green on GitHub and that Dokploy deploys from the pulled image with no build on the VPS.
- **zod 4**: closes the one high advisory left by the [2026-11-24 audit](./audit-2026-11-24.md).
- **Shutdown**: the container takes 60 s to stop; find what holds it.
- **Isolation**: a separate UID or container per project, so users can't read each other's workspaces and CLI logins. The `Executor` / `ProcessHost` interfaces are the seam.

### Backlog (ideas)

- Manage projects: share a project with other users; storage usage and git repository settings per project.
- Switch theme by time of day, with a 30-second transition at a time the user sets.
- Notify when a task completes.
- Undo (Ctrl+Z) for drag-moves in the file tree.
