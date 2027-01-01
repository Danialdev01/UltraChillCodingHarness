import { existsSync, readFileSync } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

/**
 * Configuration is validated once at boot and then treated as frozen. A
 * missing or malformed value should stop the process immediately rather than
 * surface as a confusing failure three layers down at request time.
 */
const Env = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3001),
  UCCH_NATIVE: z.literal("1").optional(),
  /** UCCH Native: where the shell keeps which cloud project a synced folder is. */
  UCCH_SYNC_LINKS: z.string().optional(),
  HOST: z.string().default("0.0.0.0"),

  DATABASE_URL: z.string().url(),

  /**
   * Whose `X-Forwarded-*` headers are believed: addresses, CIDRs, or the
   * names `loopback`, `linklocal` and `uniquelocal`, comma-separated; `none`
   * for nobody. The client's address, which sign-in and the public pages are
   * throttled by, is the nearest one no trusted proxy accounts for -- so a
   * client cannot pick its own. Behind a CDN, add the CDN's ranges, or every
   * visitor shares its edge's address.
   */
  TRUSTED_PROXIES: z
    .preprocess((v) => (v === "" ? undefined : v), z.string().default("loopback, linklocal, uniquelocal"))
    .transform((v) => (v.trim() === "none" ? false : v)),

  /**
   * Days an activity-log row is kept. 0, the default, keeps every one:
   * nothing is deleted unless this is set.
   */
  AUDIT_RETENTION_DAYS: z.preprocess((v) => (v === "" ? undefined : v), z.coerce.number().int().min(0).default(0)),

  /**
   * The shared servers projects' development databases are created on, as an
   * account that may create databases and nothing more privileged. Either one
   * unset makes that engine unavailable to new projects; empty counts as
   * unset, because Compose passes an unset variable through as "".
   */
  DEV_POSTGRES_URL: z.preprocess((v) => (v === "" ? undefined : v), z.string().url().optional()),
  DEV_MYSQL_URL: z.preprocess((v) => (v === "" ? undefined : v), z.string().url().optional()),

  /** Public root domain. All public URLs are derived from this. */
  ROOT_DOMAIN: z.string().default("ucch.localhost"),
  PUBLIC_SCHEME: z.enum(["http", "https"]).default("http"),
  /**
   * The port appended to preview subdomain URLs. Only needed when nothing
   * sits in front of this server: in development `p8001-{hash}.ucch.localhost`
   * reaches it on :3001, behind Traefik on the scheme's default.
   */
  PUBLIC_PREVIEW_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  /**
   * Where the web app lives, for sending a preview visitor back to sign in.
   * Defaults to the root domain; in development that is `localhost:3000`
   * rather than `ucch.localhost`, which no dev server listens on.
   */
  PUBLIC_WEB_ORIGIN: z.string().url().optional(),
  /**
   * A Collabora Online server (`https://collabora.example.com`) that Word,
   * Excel, PowerPoint, OpenDocument and PDF files open in, used while
   * Settings → Admin → Integrations leaves it empty. Collabora fetches and
   * saves the files through this server's WOPI host (`wopi.ts`), so its
   * `aliasgroup1` must allow `WOPI_HOST_ORIGIN`.
   */
  COLLABORA_URL: z.preprocess((v) => (v === "" ? undefined : v), z.string().url().optional()),
  /**
   * The origin Collabora reaches this server's WOPI host on, when it is not
   * `webOrigin` (the browser's) -- an internal hostname, say. Must match one
   * of Collabora's alias groups.
   */
  WOPI_HOST_ORIGIN: z.preprocess((v) => (v === "" ? undefined : v), z.string().url().optional()),

  /**
   * The web app behind this server, in the single container: everything that
   * is not the API is streamed to it (see web-proxy.ts). Unset in development,
   * where `next dev` has its own port. `WEB_STATIC_DIR` is its build's
   * `.next/static`, served from disk.
   */
  WEB_UPSTREAM: z.preprocess((v) => (v === "" ? undefined : v), z.string().url().optional()),
  WEB_STATIC_DIR: z.preprocess((v) => (v === "" ? undefined : v), z.string().optional()),

  /**
   * The collab service (collab.ts, its own process) on loopback: `/collab`
   * upgrades are passed to it, and note bodies written over REST go through
   * it. Its port is `COLLAB_PORT` on its side.
   */
  COLLAB_UPSTREAM: z.string().url().default("http://127.0.0.1:3002"),

  /** Host path bind-mounted into project containers as /workspace. */
  WORKSPACE_ROOT: z.string().default("/srv/ucch/workspaces"),
  /** Where workspace backups kept on main go (plan10 H4); `/data/workspace-backups` in the image. Default: `workspace-backups` beside WORKSPACE_ROOT. */
  BACKUP_DIR: z.string().optional(),
  /** Where tasks go a week after they are Done, one JSON object per line (`task-archive.ts`). Default: `logs/completed-tasks.log` beside WORKSPACE_ROOT. */
  TASK_LOG_FILE: z.string().min(1).optional(),
  /** Where the services' logs are kept, one folder each, for the live-metrics URL (`metrics-logs.ts`). Default: `logs` beside WORKSPACE_ROOT. */
  LOG_DIR: z.string().min(1).optional(),
  /** The largest `.ucchws` an import accepts. */
  IMPORT_MAX_BYTES: z.coerce.number().int().positive().default(20 * 1024 ** 3),

  ANTHROPIC_API_KEY: z.string().optional(),

  /**
   * The model a turn uses when the client does not name one. An id rather
   * than a provider choice: the key is OpenRouter's, and OpenRouter routes.
   */
  DEFAULT_MODEL: z.string().default("anthropic/claude-sonnet-4.5"),

  /**
   * Where OpenRouter is. Only a load test changes it, to point the native
   * loop at `scripts/load/mock-openrouter.mjs`; nothing else speaks
   * OpenRouter's API.
   */
  OPENROUTER_BASE_URL: z
    .string()
    .url()
    .default("https://openrouter.ai/api/v1")
    .transform((url) => url.replace(/\/+$/, "")),

  /**
   * The model that summarises rather than works: `web_search`'s reading of
   * result pages, and the compaction pass that folds a long thread down.
   *
   * Separate from `DEFAULT_MODEL` because these are the two cheapest things a
   * model is asked to do here, and billing them at the coding model's rate
   * made a single search cost about as much as a turn of real work.
   */
  SEARCH_MODEL: z.string().default("google/gemini-3.8-flash"),

  /**
   * The model behind the composer's dictation fallback, for browsers with no
   * speech recognition of their own (Firefox). OpenRouter has no
   * transcription endpoint, so the clip goes to an audio-capable chat model,
   * billed to the user's own OpenRouter key.
   */
  TRANSCRIBE_MODEL: z.preprocess((v) => (v === "" ? undefined : v), z.string().default("google/gemini-3.8-flash")),

  /**
   * The model behind every harness's `image_generate`: an OpenRouter model
   * that outputs images, billed to the session owner's OpenRouter key.
   * Blank uses the default; "none" turns the tool off. Codex keeps its subscription's own image
   * generation and is not offered this one.
   */
  IMAGE_MODEL: z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), z.string().trim().default("google/gemini-2.5-flash-image")),

  /**
   * The research pipeline behind the composer's Research toggle.
   *
   * Three backends in escalation order. The search model is an OpenRouter
   * id billed to the person's own key, so it needs no configuration beyond
   * a name; Perplexity Sonar is what the pipeline is designed around. The
   * crawler is a Crawl4AI server, reached by URL, and the browser agent is
   * Browser Use's API, reached by key. Each of those two is optional: a
   * research turn without a crawler says so on the first read, and one
   * without a browser agent reports a gated page instead of getting past it.
   */
  RESEARCH_SEARCH_MODEL: z.string().default("perplexity/sonar"),
  /** e.g. `http://127.0.0.1:11235`, the Docker image's default port. Empty disables. */
  CRAWL4AI_URL: z.string().optional(),
  /** The `CRAWL4AI_API_TOKEN` the server was started with, when it was. */
  CRAWL4AI_API_TOKEN: z.string().optional(),
  BROWSER_USE_API_KEY: z.string().optional(),
  /** Override for a self-hosted server that speaks the cloud API. */
  BROWSER_USE_API_URL: z.string().url().optional(),

  /**
   * The document pipeline behind the composer's Documentation toggle.
   *
   * The kit -- scripts, templates, skills -- ships in `packages/agent/doc-kit`
   * and is found from there unless moved. The interpreter is the one with
   * python-docx, pypdf, pdfplumber and vl-convert installed (the image's
   * venv). The vision model reads page renders and figures for
   * `doc_inspect`, billed to the person's own key like search.
   */
  DOC_KIT_DIR: z.string().optional(),
  DOC_PYTHON: z.string().default("python3"),
  DOC_VISION_MODEL: z.string().default("google/gemini-3.8-flash"),
  /**
   * Document renders run at once, across all turns: an office suite or a
   * headless browser each, so on a small server the rest wait their turn.
   */
  DOC_JOBS_MAX: z.coerce.number().int().positive().default(1),

  /** Agents and terminals on servers go on through a lost link (plan17 D3). `false`: the link's end stops them, as before. */
  NODE_DETACH: z
    .string()
    .optional()
    .transform((v) => v !== "false" && v !== "0"),
  /** Work sent between a desktop and the cloud (plan17 Phases 5 and 6). `false`: none is started or taken; what runs is finished. */
  DELEGATION: z
    .string()
    .optional()
    .transform((v) => v !== "false" && v !== "0"),
  /** Moving a session to another server or computer (plan17 Phases 7 and 8). `false`: none is started; one under way is finished. */
  SESSION_MOVE: z
    .string()
    .optional()
    .transform((v) => v !== "false" && v !== "0"),
  /**
   * The agents' shared browser (`@ucch/browser`): one headless Chromium,
   * driven by playwright-core, no download and no paid service. Off when
   * `BROWSER_ENABLED=false` or when no Chromium is found (the image ships
   * `chromium`; `BROWSER_EXECUTABLE` names another).
   */
  BROWSER_ENABLED: z
    .string()
    .optional()
    .transform((v) => v !== "false" && v !== "0"),
  BROWSER_EXECUTABLE: z.string().optional(),
  /**
   * Video links (YouTube, TikTok, Instagram, Facebook) are read with yt-dlp.
   * `VIDEO_YTDLP` names the binary when it is not in a usual place. A cookies
   * file (Netscape format) lets it open videos shown only when logged in; every
   * user's agents then read as that account, so use one made for this.
   */
  VIDEO_YTDLP: z.string().optional(),
  VIDEO_COOKIES_FILE: z.string().optional(),
  /** Browser contexts open at once, across every project; the least recently used idle one makes room. */
  BROWSER_MAX_CONTEXTS: z.coerce.number().int().positive().default(4),
  BROWSER_MAX_TABS_PER_AGENT: z.coerce.number().int().positive().default(20),
  /** A session idle (and unwatched) this long is saved and closed. */
  BROWSER_IDLE_MS: z.coerce.number().int().positive().default(3 * 60_000),
  /**
   * Pages may reach private networks (10/8, 192.168/16, …). Off by default:
   * loopback is allowed for the projects' dev servers, everything else
   * private is refused, as `web_fetch` refuses it.
   */
  BROWSER_ALLOW_PRIVATE: z
    .string()
    .optional()
    .transform((v) => v === "true" || v === "1"),

  /**
   * The hard stop on the agent loop. A model that keeps calling tools without
   * ever answering costs money on every iteration, so the cap is a budget
   * bound as much as a liveness one; hitting it is reported as
   * `stopReason: "max_iterations"` rather than as a failure.
   */
  AGENT_MAX_ITERATIONS: z.coerce.number().int().positive().default(25),
  /**
   * How long before an idle Claude Code session's prompt cache runs out its
   * compaction starts (plan2 §3.3), in ms. Two minutes unless set; a test
   * sets it longer to see the compaction without waiting out the cache.
   */
  IDLE_COMPACT_LEAD_MS: z.coerce.number().int().positive().optional(),

  /**
   * Permits the `shell` plugin -- `bash` on the host, as the server user --
   * in production. Until the container runtime lands this is remote code
   * execution by whichever model the composer selected, so it is opt-in
   * rather than opt-out. See `shellPluginEnabled` below for the exact rule.
   */
  AGENT_ALLOW_HOST_SHELL: z
    .string()
    .optional()
    .transform((v) => v === "true" || v === "1"),

  /**
   * Where each account's CLI credentials live: `{CREDS_ROOT}/{userId}/claude`
   * is that user's `CLAUDE_CONFIG_DIR`, `.../codex` their `CODEX_HOME`. Per
   * user and never per project, so one login serves every project they own
   * and no two accounts ever share one. Exclude it from backups.
   */
  CREDS_ROOT: z.string().default("/srv/ucch/creds"),

  /**
   * Language runtimes a project can pick the version of (runtimes/manager.ts):
   * `{RUNTIMES_ROOT}/php/8.4.12/` per installed version, shared by every
   * project, and `{RUNTIMES_ROOT}/projects/{id}/bin`, first on the PATH of
   * everything that project runs. Unset, `runtimes` beside CREDS_ROOT.
   */
  RUNTIMES_ROOT: z.string().optional(),

  /**
   * Where Settings -> AI providers -> Update harnesses installs newer Claude
   * Code, Codex and Antigravity CLIs than the image's (harness-updates.ts):
   * `{HARNESS_ROOT}/bin` is first on the server's PATH. Unset, `harness`
   * beside CREDS_ROOT -- /data/harness in the image.
   */
  HARNESS_ROOT: z.string().optional(),

  /**
   * Download the newest stable PHP at boot when none is installed (the
   * other runtimes only once a project names them), and whatever version a project's `.agent/runtimes.json` asks
   * for when it is missing. Off, only an explicit install from the project's
   * Runtimes tab downloads anything; until then projects use the system's.
   */
  RUNTIMES_AUTO_INSTALL: z
    .string()
    .optional()
    .transform((v) => v === undefined || v === "true" || v === "1"),

  /**
   * Whether the New Project dialog may generate a framework's starter
   * project (`composer create-project`, `create-next-app`, `dotnet new`,
   * `cargo init`; plan3 §3.2). They fetch from the package registries; a
   * server without outbound access sets this off and the toggle is hidden.
   */
  FRAMEWORK_SCAFFOLD: z
    .enum(["on", "off", "true", "false", "1", "0"])
    .optional()
    .transform((v) => v === undefined || v === "on" || v === "true" || v === "1"),

  /**
   * CLI-provider turns one account may have in flight at once. A
   * subscription is one human's; several containers hammering it together is
   * how a rate limit gets mistaken for a broken integration.
   */
  AGENT_MAX_CONCURRENT_PER_USER: z.coerce.number().int().positive().default(2),

  /** Opt-in shared estimate budget, excluding API/web/databases and unmanaged project servers. */
  AGENT_MEMORY_BUDGET_MB: z.coerce.number().int().positive().optional(),
  AGENT_CLI_MEMORY_MB: z.coerce.number().int().positive().default(512),
  AGENT_OMP_MEMORY_MB: z.coerce.number().int().positive().default(512),
  AGENT_NATIVE_MEMORY_MB: z.coerce.number().int().positive().default(128),
  AGENT_MAX_WAITING: z.coerce.number().int().positive().optional(),
  AGENT_WAIT_TIMEOUT_MS: z.coerce.number().int().positive().optional(),

  /**
   * Opt-in admission by measured memory: no new agent turn starts once the
   * container (or host, whichever is fuller) has this percentage of its
   * memory in use, counting the estimates above for turns too new to show
   * in a sample. Starts resume below `AGENT_MEMORY_RESUME_PERCENT` (default
   * five points lower). Running turns are never stopped by it.
   */
  AGENT_MEMORY_PAUSE_PERCENT: z.coerce.number().int().min(1).max(100).optional(),
  AGENT_MEMORY_RESUME_PERCENT: z.coerce.number().int().min(1).max(100).optional(),
  /**
   * Who may change the server-wide CPU and memory limits in Settings (plan6
   * §1): a comma-separated list of account emails. Unset, any workspace
   * owner or admin may -- right for a server one team runs, not for a
   * shared one.
   */
  SERVER_ADMIN_EMAILS: z
    .string()
    .optional()
    .transform((value) => (value ? value.split(",").map((email) => email.trim().toLowerCase()).filter(Boolean) : [])),
  /** A memory sample older than this holds new starts back: no figures, no room. */
  AGENT_MEMORY_STALE_MS: z.coerce.number().int().positive().default(60_000),

  /**
   * CLI-provider turns running at once on the whole server. A turn over the
   * limit waits for a slot, and the thread says how many are ahead
   * (`turn-scheduler.ts`). Unset, it is derived from the machine (plan15
   * Phase 1, `defaultCliTotal`): the smaller of what memory holds -- each
   * turn is a process of about 400 MB, beside 5 GB for Postgres, the API and
   * Next.js, so five in a 7 GB container -- and one less than the cores, as
   * every turn also starts typechecks, linters and tests that want a core of
   * their own. Sized for memory alone, five turns crowded six cores.
   */
  AGENT_MAX_CONCURRENT_TOTAL: z.coerce.number().int().positive().optional(),
  /**
   * Done-gate checks running at once on the whole server (plan15 Phase 1).
   * The rest wait their turn, and the turn says how many are ahead. Unset,
   * half the cores, at least one.
   */
  GATE_MAX_PARALLEL: z.coerce.number().int().positive().optional(),
  /**
   * How long done-gate checks may hold a turn open in all, in seconds. What
   * has not finished by then is reported as unfinished and the turn ends. A
   * CLI's stop hook waits 1,850 s, so no more than 1,750.
   */
  GATE_MAX_SECONDS: z.coerce.number().int().positive().max(1750).default(300),
  /** What one `@reviewer` review may cost, in dollars, before it is stopped. */
  PEER_REVIEW_MAX_COST_USD: z.coerce.number().positive().default(2),
  /** What one `@council` may cost, in dollars, before it concludes early. */
  COUNCIL_MAX_COST_USD: z.coerce.number().positive().default(5),

  /** Native turns running at once on the whole server, diagram jobs included; likewise. */
  AGENT_MAX_NATIVE_TOTAL: z.coerce.number().int().positive().default(32),

  /** The vendor CLIs. Bare names resolve through PATH; absolute paths pin. */
  CLAUDE_BIN: z.string().default("claude"),
  CODEX_BIN: z.string().default("codex"),

  /**
   * Codex's `--sandbox`. `auto` probes Codex's own (bubblewrap) sandbox and
   * uses workspace-write where it starts, full access where it cannot -- a
   * Docker container, which blocks the user namespaces it needs. The image
   * sets `danger-full-access`: the container is the isolation there.
   */
  CODEX_SANDBOX: z.enum(["auto", "workspace-write", "danger-full-access"]).default("auto"),

  /**
   * How chat turns reach Codex. `app-server` streams the reply, reasoning and
   * per-call token counts as they come, wherever no execpolicy `.rules` file
   * applies (the app server cannot ignore them); elsewhere a turn uses
   * `exec`. `exec` always uses `codex exec --json`, which shows a message
   * only once it is whole.
   */
  CODEX_TRANSPORT: z.enum(["app-server", "exec"]).default("app-server"),

  /**
   * The oh-my-pi agent (`documentation/architecture.md` §7), which takes over
   * the "Custom" provider from the native loop. A bare name resolves through
   * PATH; the image pins `/opt/omp/bin/omp`.
   */
  OMP_BIN: z.string().default("omp"),

  /**
   * The Antigravity pilot (plan11): Google's unmodified `agy`, spoken to
   * over ACP, for exactly one UCCH user. The image installs `agy`, and with
   * ANTIGRAVITY_BIN unset the server runs `{HARNESS_ROOT}/bin/agy`, which
   * points at it (or at a newer update); set it only to pin another absolute
   * path. Without a binary or ANTIGRAVITY_PILOT_USER_ID the provider does
   * not exist: no card, no login, no turn. Unsetting the user is the rollback.
   */
  ANTIGRAVITY_BIN: z.string().optional(),
  ANTIGRAVITY_PILOT_USER_ID: z.string().optional(),
  /** `agy acp --sandbox`: its terminal commands under the CLI's own sandbox. On unless "false" or "0". */
  ANTIGRAVITY_SANDBOX: z
    .string()
    .optional()
    .transform((v) => !(v === "false" || v === "0")),

  /**
   * Tool output over 8 KB is stored, and the model is shown its head, tail
   * and a handle to search (plan12). `false` cuts results as before, for a
   * baseline to compare with.
   */
  TOOL_OUTPUT_CAPTURE: z
    .string()
    .optional()
    .transform((v) => !(v === "false" || v === "0")),

  /**
   * Starts Claude Code while a message to it is being typed, so the reply
   * does not wait for it to load (warm-runs.ts). `false` turns it off; then
   * how many may wait at once on this server, and for how long after the
   * last keystroke. Each is a process of some 150-400 MB.
   */
  AGENT_WARM_START: z
    .string()
    .optional()
    .transform((v) => v !== "false" && v !== "0"),
  AGENT_WARM_MAX: z.coerce.number().int().min(0).max(50).default(3),
  AGENT_WARM_IDLE_MS: z.coerce.number().int().positive().default(5 * 60_000),

  /**
   * Lowers the effort of a turn nobody picked one for, by what it asks
   * (plan12 Phase 4.8): medium for a plan or research, low for a one-line
   * edit. Off until the replay set shows it costs no quality.
   */
  EFFORT_BY_INTENT: z
    .string()
    .optional()
    .transform((v) => v === "true" || v === "1"),

  /**
   * New "Custom" threads run on OMP instead of the native loop. Off until the
   * OMP provider has been through its load test (OM8.5); threads already
   * bound to a provider keep it either way, because a session cannot move.
   */
  OMP_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === "true" || v === "1"),

  /**
   * Lets threads already bound to the native loop keep running on it, and is
   * the switch back should OMP misbehave. On by default: turning it off
   * strands every native thread, which is only safe once none are left
   * (solution §11).
   */
  NATIVE_LOOP_FALLBACK: z
    .string()
    .optional()
    .transform((v) => v === undefined || v === "" || v === "true" || v === "1"),

  /**
   * The bundled `omp-bridge` MCP server Claude Code and Codex turns are
   * given (run with `node`). Unset: the image's path when it exists, else
   * this checkout's `packages/omp-bridge/dist/omp-bridge.mjs`
   * (`resolveBridgeBin`). Without it no turn is offered `ucch_agent`.
   */
  OMP_BRIDGE_BIN: z.string().optional(),

  /**
   * OMP processes running at once on the whole server: OMP turns plus bridge
   * calls. Measured at ~270-320 MB each, four subagents included (spike
   * report, OM0.6), so six fit in the ~2 GB the CLI cap budgets for agent
   * processes on an 8 GB box.
   */
  OMP_TURN_TOTAL: z.coerce.number().int().positive().default(6),

  /**
   * Subagents one OMP turn may run at once (`task.maxConcurrency`). OMP's
   * own default of 32 is far more than the box holds; they run inside the
   * one process, so four costs ~45 MB, not four processes.
   */
  OMP_WORKERS_PER_TURN: z.coerce.number().int().positive().default(4),

  /**
   * The longest a single bridge call may run (`--max-time`). Long enough for
   * a review or a scout over a large tree, short enough that a stuck call
   * does not hold the CLI turn that made it.
   */
  OMP_BRIDGE_MAX_SECONDS: z.coerce.number().int().positive().default(300),

  /**
   * The code index (plan7): codebase-memory-mcp, one static binary the
   * server runs as its only client. A bare name resolves through PATH; the
   * image pins `/opt/cbm/bin/codebase-memory-mcp`. Missing or failing its
   * `--version` probe, the feature is unavailable and nothing else changes.
   */
  CODE_INDEX_BIN: z.string().default("codebase-memory-mcp"),
  /**
   * Where the index lives, private to the server user (0700): `cache/` is
   * CBM's `CBM_CACHE_DIR` (indexes and its `_config.db`), `run/` its
   * `CBM_RUNTIME_DIR` (the daemon's rendezvous), `home/` the HOME it runs
   * with, so it never reads or writes a real home's agent configs, and
   * `bin/` the `curl` that keeps CBM's update check from leaving the machine.
   */
  CODE_INDEX_ROOT: z.string().default("/srv/ucch/code-index"),
  /** CBM's indexing worker threads (`CBM_WORKERS`). Unset: CBM picks from the cores. */
  CODE_INDEX_MAX_WORKERS: z.preprocess((v) => (v === "" ? undefined : v), z.coerce.number().int().min(1).max(256).optional()),

  GITHUB_CLIENT_ID: z.string().optional(),
  GITHUB_CLIENT_SECRET: z.string().optional(),

  /**
   * Who may sign in with GitHub, by login and by organisation membership
   * (comma-separated, case-insensitive). Either list admits. With both
   * empty, GitHub sign-in admits only accounts that already exist here:
   * every account gets a shell, so "anyone with a GitHub account" is never
   * the default.
   */
  GITHUB_ALLOWED_USERS: z.string().optional().transform(csvLower),
  GITHUB_ALLOWED_ORGS: z.string().optional().transform(csvLower),

  /**
   * UCCH Connect (plan9, documentation/connect.md): the Cloudflare Tunnel the
   * server runs itself. Each one set here overrides Settings → Admin →
   * Remote access, which then shows it read-only -- for a server set up
   * without the UI. Empty counts as unset.
   */
  CONNECT_MODE: z.preprocess((v) => (v === "" ? undefined : v), z.enum(["off", "quick", "named"]).optional()),
  CONNECT_TUNNEL_TOKEN: z.preprocess((v) => (v === "" ? undefined : v), z.string().max(4096).optional()),
  CONNECT_PUBLIC_HOSTNAME: z.preprocess((v) => (v === "" ? undefined : v), z.string().max(253).optional()),
  /** The `cloudflared` binary; the first one on `PATH` when unset. */
  CLOUDFLARED_PATH: z.preprocess((v) => (v === "" ? undefined : v), z.string().optional()),

  /** 32-byte hex key for AES-256-GCM at-rest encryption of stored secrets. */
  SECRET_KEY: z.string().length(64).optional(),

  /**
   * The Docker gateway (documentation/architecture.md, "Docker gateway"): a
   * sidecar in front of a socket proxy. Agents and terminals get
   * `DOCKER_HOST` pointed at it, with a signed token that names their
   * project and session; the server reads and controls containers through
   * it with an admin token. Both unset, Docker is off. Empty counts as unset.
   */
  DOCKER_GATEWAY_URL: z.preprocess((v) => (v === "" ? undefined : v), z.string().regex(/^(tcp|http):\/\/[^\s]+$/).optional()),
  DOCKER_GATEWAY_SECRET: z.preprocess((v) => (v === "" ? undefined : v), z.string().min(32).optional()),

  /**
   * Skips GitHub OAuth and authenticates every connection as a fixed local
   * user. Refused outside development -- an unauthenticated harness with a
   * Docker socket is a root shell on the host.
   */
  DEV_AUTH_BYPASS: z
    .string()
    .optional()
    .transform((v) => v === "true" || v === "1"),

  /**
   * Headless nodes (plan10). `NODES_DEV_INSECURE` lets nodes connect to a
   * `DEV_AUTH_BYPASS` server, which otherwise refuses them: a node trusts
   * whatever main tells it to run.
   */
  NODES_DEV_INSECURE: z
    .string()
    .optional()
    .transform((v) => v === "true" || v === "1"),
  /** A registry image the node installer pulls; unset, nodes build one from what main serves. */
  UCCH_HEADLESS_IMAGE: z.string().min(1).optional(),
  /** Where the image keeps the node build the installer fetches (`/app/node-dist`). */
  HEADLESS_DIST_DIR: z.string().min(1).optional(),

  /**
   * The largest single file that may be uploaded (attachments, resources,
   * note images, SSH uploads). `0`, the default, means no limit. An upload is
   * held in memory before it is written, so a very large file needs that much
   * free memory on the server.
   */
  UPLOAD_MAX_BYTES: z.coerce
    .number()
    .int()
    .nonnegative()
    .default(0)
    .transform((v) => (v === 0 ? Number.MAX_SAFE_INTEGER : v)),

  /**
   * How long an attachment nobody placed stays staged. Attachments are
   * working memory: past this they are swept, and the conversation that
   * referred to them still records that they existed.
   */
  UPLOAD_TTL_HOURS: z.coerce.number().int().positive().default(24),

  /**
   * Seeded on boot so a fresh install has a way in before GitHub OAuth is
   * configured. Only created when the email is unused, so restarting never
   * resets a password that has been changed.
   */
  DEFAULT_USER_EMAIL: z.string().email().optional(),
  DEFAULT_USER_PASSWORD: z.string().min(8).optional(),

  /**
   * The bearer token `/metrics` asks for. Unset, it answers loopback only:
   * a scraper inside the container, or `docker exec ... curl`. Set it to
   * scrape from elsewhere; it is the only thing standing between the
   * numbers and the internet, so it must not be guessable.
   */
  METRICS_TOKEN: z.string().min(16).optional(),

  /**
   * Where the watchdog POSTs an alert (watchdog.ts): memory near the limit,
   * a lagging event loop, an OOM kill, a backed-up engine. JSON with the
   * message in `text`, for ntfy or a Slack-compatible hook. Unset, alerts
   * are only logged, at error.
   */
  ALERT_WEBHOOK_URL: z.string().url().optional(),

  /**
   * Log every resource sample (resource-sampler.ts: memory and CPU by
   * service and kind of child, and the cgroup's figures), one line each
   * 15 s. Off, the figures are on `/metrics` only.
   */
  LOG_RESOURCE_SAMPLES: z
    .string()
    .optional()
    .transform((v) => v === "true" || v === "1"),

  /**
   * Connections the server's database pool may open. Postgres allows 200 by
   * default here (deploy/s6/s6-rc.d/postgres/run), shared with the projects'
   * dev servers.
   */
  DB_POOL_MAX: z.coerce.number().int().min(5).default(20),

  /**
   * Commands the engine handles at once, each on a different project (one
   * project's run in order). Every one can hold a database connection, so it
   * must stay at least 4 below `DB_POOL_MAX`, leaving room for the routes and
   * reactors; a larger value is refused at boot.
   */
  ENGINE_MAX_PARALLEL: z.coerce.number().int().positive().default(8),

  /**
   * What everything the server starts for someone -- CLIs, agent tool calls,
   * dev servers -- runs with: an `oom_score_adj` (0..1000; higher is killed
   * sooner) and a `nice` value (0..19). Terminals get at most 500 and 5. See
   * child-priority.ts.
   */
  CHILD_OOM_ADJ: z.coerce.number().int().min(0).max(1000).default(800),
  CHILD_NICE: z.coerce.number().int().min(0).max(19).default(10),

  /** The server log's level. Unset: `info` in production, `debug` otherwise. */
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).optional(),

  /**
   * Requests are not logged one by one; only those slower than this (ms),
   * and every 5xx. `/metrics` counts the rest.
   */
  LOG_SLOW_MS: z.coerce.number().int().min(0).default(1000),

  /**
   * How long a turn's streamed tokens are held to go out together, in ms:
   * one frame per run rather than per token. The first token of a turn is
   * never held.
   */
  STREAM_FLUSH_MS: z.coerce.number().int().min(0).max(1000).default(40),

  /**
   * Thread events kept in memory for the agent's context, across all
   * threads: the least recently used thread goes first, and a thread longer
   * than half of this is read from the database each turn instead.
   */
  HISTORY_CACHE_EVENTS: z.coerce.number().int().min(0).default(20_000),
  /**
   * The same cache bounded by size: approximate JSON megabytes across all
   * threads. A thread over half of it is read whole each turn instead of kept.
   */
  HISTORY_CACHE_MB: z.coerce.number().int().min(0).default(128),

  /**
   * Terminals open at once: in one project, for one person, and on the
   * whole server. Over a limit the terminal says so; nothing queues.
   */
  TERMINAL_MAX_PER_PROJECT: z.coerce.number().int().positive().default(10),
  TERMINAL_MAX_PER_USER: z.coerce.number().int().positive().default(5),
  TERMINAL_MAX_TOTAL: z.coerce.number().int().positive().default(40),
  /** A terminal nobody has typed into for this long is closed. */
  TERMINAL_IDLE_MINUTES: z.coerce.number().int().positive().default(15),
});

export type Config = Readonly<
  Omit<z.infer<typeof Env>, "OMP_BRIDGE_BIN" | "AGENT_MAX_CONCURRENT_TOTAL" | "GATE_MAX_PARALLEL"> & {
    OMP_BRIDGE_BIN: string;
    AGENT_MAX_CONCURRENT_TOTAL: number;
    GATE_MAX_PARALLEL: number;
    /** `ROOT_DOMAIN` or `PUBLIC_WEB_ORIGIN` is set, so the saved address is not used. */
    ADDRESS_FROM_ENV: boolean;
  }
>;

/** What the machine gives the server: what the derived defaults are sized from. */
export interface HostCapacity {
  /** CPUs the server may use: the cgroup's quota where there is one. */
  cores: number;
  /** Bytes of memory: the cgroup's limit where there is one, else the host's. */
  memoryBytes: number;
}

/** Each CLI turn's process, and what Postgres, the API and Next.js keep beside them. */
const CLI_TURN_MB = 400;
const RESERVED_MB = 5 * 1024;

/** `min(memory budget, cores - 1)`, at least one: the default `AGENT_MAX_CONCURRENT_TOTAL`. */
export function defaultCliTotal(host: HostCapacity): number {
  const memory = Math.floor((host.memoryBytes / (1024 * 1024) - RESERVED_MB) / CLI_TURN_MB);
  return Math.max(1, Math.min(memory, Math.floor(host.cores) - 1));
}

/** Half the cores, at least one: the default `GATE_MAX_PARALLEL`. */
export function defaultGateParallel(host: HostCapacity): number {
  return Math.max(1, Math.floor(host.cores / 2));
}

/** This machine's capacity, read once at boot. Containers report the host's CPUs and memory, so the cgroup's limits win. */
export function readHostCapacity(): HostCapacity {
  const read = (path: string) => {
    try {
      return readFileSync(path, "utf8").trim();
    } catch {
      return null;
    }
  };
  // `cpu.max` is `<quota> <period>`, or `max <period>` for no limit.
  const [quota, period] = (read("/sys/fs/cgroup/cpu.max") ?? "max").split(/\s+/);
  const limit = quota && quota !== "max" ? Number(quota) / Number(period ?? 100_000) : NaN;
  const cores = Number.isFinite(limit) && limit > 0 ? Math.min(Math.ceil(limit), availableParallelism()) : availableParallelism();
  const cgroupMemory = Number(read("/sys/fs/cgroup/memory.max") ?? NaN);
  const memoryBytes = Number.isFinite(cgroupMemory) && cgroupMemory > 0 ? Math.min(cgroupMemory, totalmem()) : totalmem();
  return { cores, memoryBytes };
}

function csvLower(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
}

/** The server log's level: `LOG_LEVEL`, or `info` in production and `debug` otherwise. */
export function logLevel(config: Config): NonNullable<Config["LOG_LEVEL"]> {
  return config.LOG_LEVEL ?? (config.NODE_ENV === "production" ? "info" : "debug");
}

/** The origin the browser reaches the web app on. */
export function webOrigin(config: Pick<Config, "PUBLIC_WEB_ORIGIN" | "PUBLIC_SCHEME" | "ROOT_DOMAIN">): string {
  return config.PUBLIC_WEB_ORIGIN ?? `${config.PUBLIC_SCHEME}://${config.ROOT_DOMAIN}`;
}

/** Where the image puts the bridge bundle. */
export const IMAGE_BRIDGE_BIN = "/opt/ucch/omp-bridge.mjs";
/** This checkout's root, from `src/` or `dist/` alike (both sit at apps/server/<dir>). */
const CHECKOUT_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
/** This checkout's build of the bundle. */
export const CHECKOUT_BRIDGE_BIN = resolve(CHECKOUT_ROOT, "packages/omp-bridge/dist/omp-bridge.mjs");

/**
 * The bridge bundle to hand Claude Code and Codex. A path that was set is
 * used existing or not (the startup check says so), a relative one from the
 * checkout's root, as the dev example once wrote it, not the server's working
 * directory; unset, the image's, then this checkout's, whichever exists.
 */
export function resolveBridgeBin(explicit: string | undefined, exists: (path: string) => boolean = existsSync): string {
  if (explicit) return isAbsolute(explicit) ? explicit : resolve(CHECKOUT_ROOT, explicit);
  for (const candidate of [IMAGE_BRIDGE_BIN, CHECKOUT_BRIDGE_BIN]) if (exists(candidate)) return candidate;
  return IMAGE_BRIDGE_BIN;
}

export function loadConfig(source: NodeJS.ProcessEnv = process.env, host: () => HostCapacity = readHostCapacity): Config {
  // An empty value is an unset one. Compose files and hosting dashboards
  // pass every declared variable, blank or not, and `DEFAULT_USER_EMAIL=""`
  // should mean "no default user", not "an invalid email address".
  const present = Object.fromEntries(Object.entries(source).filter(([, v]) => v !== ""));
  const parsed = Env.safeParse(present);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`);
    throw new Error(`invalid configuration:\n${issues.join("\n")}`);
  }
  // Read only when a default needs it: an explicit setting always wins.
  const capacity = parsed.data.AGENT_MAX_CONCURRENT_TOTAL && parsed.data.GATE_MAX_PARALLEL ? null : host();
  const config = {
    ...parsed.data,
    // Whether the environment says where this server is, so nothing saved may (server-address.ts).
    ADDRESS_FROM_ENV: Boolean(present.ROOT_DOMAIN || present.PUBLIC_WEB_ORIGIN),
    OMP_BRIDGE_BIN: resolveBridgeBin(parsed.data.OMP_BRIDGE_BIN),
    AGENT_MAX_CONCURRENT_TOTAL: parsed.data.AGENT_MAX_CONCURRENT_TOTAL ?? defaultCliTotal(capacity!),
    GATE_MAX_PARALLEL: parsed.data.GATE_MAX_PARALLEL ?? defaultGateParallel(capacity!),
  };

  // Checked against the environments that may have it rather than the one
  // that may not: `NODE_ENV` defaults to development, so a server started
  // outside the image with no `NODE_ENV` at all would otherwise come up open.
  // The bypass has to be asked for in an environment that says what it is.
  if (config.DEV_AUTH_BYPASS && source.NODE_ENV !== "development" && source.NODE_ENV !== "test") {
    throw new Error("DEV_AUTH_BYPASS is only allowed when NODE_ENV is explicitly development or test");
  }
  // Every command in flight can hold a connection for its transaction; the
  // routes and reactors need the rest of the pool.
  if (config.ENGINE_MAX_PARALLEL > config.DB_POOL_MAX - 4) {
    throw new Error(
      `ENGINE_MAX_PARALLEL (${config.ENGINE_MAX_PARALLEL}) must be at most DB_POOL_MAX - 4 (${config.DB_POOL_MAX - 4})`,
    );
  }
  if (
    config.AGENT_MEMORY_RESUME_PERCENT !== undefined &&
    (config.AGENT_MEMORY_PAUSE_PERCENT === undefined || config.AGENT_MEMORY_RESUME_PERCENT > config.AGENT_MEMORY_PAUSE_PERCENT)
  ) {
    throw new Error("AGENT_MEMORY_RESUME_PERCENT needs AGENT_MEMORY_PAUSE_PERCENT, and must be at most it");
  }
  if (config.UCCH_NATIVE && (config.HOST !== "127.0.0.1" || source.DATABASE_DRIVER !== "pglite" ||
      !/^[A-Za-z0-9_-]{43}$/.test(source.UCCH_LOCAL_SECRET ?? ""))) {
    throw new Error("UCCH Native requires 127.0.0.1, PGlite and a 32-byte launch secret");
  }
  return Object.freeze(config);
}

export const NO_SIGN_IN_METHOD =
  "no authentication method configured: set GITHUB_CLIENT_ID/SECRET, or DEFAULT_USER_EMAIL/PASSWORD, or DEV_AUTH_BYPASS";

/**
 * Whether the environment gives anybody a way in: password login, GitHub, or
 * the development bypass. Without one, a server nobody has an account on
 * could not be entered; index.ts refuses to start then, unless its first
 * setup is what will make the account.
 */
export function hasSignInMethod(config: Config): boolean {
  const github = Boolean(config.GITHUB_CLIENT_ID && config.GITHUB_CLIENT_SECRET);
  const defaultUser = Boolean(config.DEFAULT_USER_EMAIL && config.DEFAULT_USER_PASSWORD);
  return Boolean(config.UCCH_NATIVE) || config.DEV_AUTH_BYPASS || github || defaultUser;
}

/**
 * Whether the tool registry may load the `shell` plugin.
 *
 * Development gets `bash` unasked -- a harness you cannot run a command in is
 * not much of a harness, and the blast radius is the developer's own machine.
 * Production is the case that has to be chosen deliberately: there the same
 * process holds the Docker socket, so an unguarded `bash` is root on the
 * host. The flag is the whole difference, and it is checked where the plugin
 * loads rather than at boot, so a server without it still starts -- just
 * without `bash`.
 */
/** Whether the Docker gateway is configured: both its URL and its secret. */
export function dockerEnabled(config: Pick<Config, "DOCKER_GATEWAY_URL" | "DOCKER_GATEWAY_SECRET">): boolean {
  return Boolean(config.DOCKER_GATEWAY_URL && config.DOCKER_GATEWAY_SECRET);
}

export function shellPluginEnabled(config: Config): boolean {
  return config.NODE_ENV !== "production" || config.AGENT_ALLOW_HOST_SHELL;
}

/**
 * Whether the `claude` and `codex` providers may run at all.
 *
 * Until the container runtime lands they are host processes with a shell,
 * exactly what the `shell` plugin is -- so they are held to the same gate
 * rather than opening a second door to the same room.
 */
/** The Antigravity pilot's settings, or why it is off (plan11). */
export type AntigravityPilot =
  | { enabled: true; bin: string; userId: string; sandbox: boolean }
  | { enabled: false; reason: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function antigravityPilot(config: Pick<Config, "ANTIGRAVITY_BIN" | "ANTIGRAVITY_PILOT_USER_ID" | "ANTIGRAVITY_SANDBOX"> & Partial<Config>): AntigravityPilot {
  const bin = config.ANTIGRAVITY_BIN?.trim() ?? "";
  const userId = config.ANTIGRAVITY_PILOT_USER_ID?.trim() ?? "";
  if (!bin && !userId) return { enabled: false, reason: "ANTIGRAVITY_BIN and ANTIGRAVITY_PILOT_USER_ID are not set" };
  if (!bin) return { enabled: false, reason: "ANTIGRAVITY_BIN is not set" };
  if (!isAbsolute(bin)) return { enabled: false, reason: "ANTIGRAVITY_BIN must be an absolute path" };
  if (!userId) return { enabled: false, reason: "ANTIGRAVITY_PILOT_USER_ID is not set" };
  if (!UUID.test(userId)) return { enabled: false, reason: "ANTIGRAVITY_PILOT_USER_ID is not a user id" };
  return { enabled: true, bin, userId: userId.toLowerCase(), sandbox: config.ANTIGRAVITY_SANDBOX !== false };
}

export function cliProvidersEnabled(config: Config): boolean {
  return shellPluginEnabled(config);
}
