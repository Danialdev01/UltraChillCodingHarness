import { relations, sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  check,
  customType,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import type {
  MessageImage,
  ContextReading,
  ScheduledResume,
  InflightText,
  DomainEvent,
  SessionPrefix,
  NoteDoc,
  ReviewFinding,
  ReviewScope,
  ReviewVerdict,
  TaskFeedback,
  TaskReference,
  TaskRunSchedule,
  TaskVerification,
  TokenUsage,
  UsageDayBreakdown,
  UsageDayMeta,
  RunAcceptance,
  RunBudget,
  RunEvidence,
  RunFeatureNote,
  RunProposal,
  RunSpent,
} from "@ucch/protocol";
import type { SkillFinding, StaffReport, StaffState } from "@ucch/protocol/plain";

/**
 * `events` is the source of truth. Every other table here is a projection --
 * a read model maintained in the same transaction as the append, so it can
 * never durably disagree with the log, and can be rebuilt from it.
 */

export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  /**
   * An account may authenticate by password, by GitHub, or both, so each
   * credential column is independently nullable. A row with neither is
   * unreachable, which is enforced at the service layer rather than by a
   * check constraint so that credentials can be added and removed freely.
   */
  email: text("email").unique(),
  /** scrypt, encoded as `scrypt$N$r$p$salt$hash`. Never returned to clients. */
  passwordHash: text("password_hash"),
  /**
   * False for an account made on a join or share link -- someone invited
   * in, who works only in the workspaces shared with them: they get no
   * Personal workspace and cannot create one.
   */
  canCreateWorkspaces: boolean("can_create_workspaces").notNull().default(true),
  /**
   * Set by a server admin (Settings -> Admin -> Users): the account cannot
   * sign in, and every session it had was ended when it was set.
   */
  suspendedAt: timestamp("suspended_at", { withTimezone: true }),
  /**
   * The most disk, in bytes, the projects in the workspaces this account owns
   * may use. Null is no limit. Over it, nothing new that writes files starts
   * there (`storage-quota.ts`).
   */
  storageQuotaBytes: bigint("storage_quota_bytes", { mode: "number" }),
  /**
   * An admin of the whole server (Settings -> Admin), beside anyone named in
   * `SERVER_ADMIN_EMAILS`. Set on the default and bypass accounts at boot,
   * and by another admin on Settings -> Admin -> Users.
   */
  isServerAdmin: boolean("is_server_admin").notNull().default(false),
  /**
   * What a server admin let this account reach, as `AccountAccess` with
   * anything left out meaning full (`normalizeAccountAccess`). Ignored for
   * server admins, who always reach everything.
   */
  access: jsonb("access").notNull().default({}),
  /**
   * When a GitHub-only account added its first password. Adding one needs
   * nothing but a session, so for an hour afterwards that password cannot
   * unlock a stored key (`account-keys-routes.ts`): a stolen session must not
   * be able to mint its own step-up. Null for every other account.
   */
  passwordAddedAt: timestamp("password_added_at", { withTimezone: true }),
  githubId: text("github_id").unique(),
  login: text("login").notNull(),
  passwordUsername: text("password_username").unique(),
  name: text("name"),
  avatarUrl: text("avatar_url"),
  /** GitHub OAuth token, encrypted at rest. Never leaves the server. */
  accessTokenEncrypted: text("access_token_encrypted"),
  /**
   * OpenRouter key, encrypted at rest. Held per user rather than per project
   * so one key serves every project the person owns, and decrypted only when
   * a turn is about to call the API. Never returned to a client -- the
   * settings page is told whether one is set, and shown its last four
   * characters, never the key.
   */
  openrouterKeyEncrypted: text("openrouter_key_encrypted"),
  /**
   * Resend key, encrypted at rest and never returned to a client -- the same
   * treatment as the OpenRouter one above, and for the same reason.
   *
   * Held per user rather than per workspace because it is the account's own
   * sending identity: verification mail, and whatever else needs to leave the
   * harness by email later.
   */
  resendKeyEncrypted: text("resend_key_encrypted"),
  /**
   * Unused since `git_accounts`, which a GitHub token is kept in now. The
   * migration that moved it left this null; it stays so an older server can
   * still read the row.
   */
  githubTokenEncrypted: text("github_token_encrypted"),
  /**
   * The OpenRouter model this account's turns use when nothing names one.
   *
   * Null means "whatever the server is configured with" rather than "none", so
   * an account that has never chosen follows `DEFAULT_MODEL` and keeps
   * following it when the operator changes it. Held per user rather than per
   * project because it is a preference about how you work; a project still
   * remembers the last model it was actually talked to with.
   */
  defaultModel: text("default_model"),
  /**
   * The backend this account's turns run under when a message names none:
   * `native`, `claude` or `codex`. Null follows the server's default, which
   * is the native loop.
   */
  defaultProvider: text("default_provider"),
  /**
   * `strict`, `normal` or `allow_all`: what an agent may do before this
   * account is asked (see `AgentPermissionMode`). Null is `normal`.
   */
  agentPermissionMode: text("agent_permission_mode"),
  /**
   * The share of the context window, a whole percent, past which the server
   * compacts this account's Claude Code, Codex and OMP sessions between
   * turns (auto handoff). Null is the default (`CONTEXT_FORCE_RATIO`).
   */
  contextHandoffPercent: integer("context_handoff_percent"),
    /** How skills are used unless one says otherwise: `auto` | `permission`. */
    skillUsageMode: text("skill_usage_mode").notNull().default("auto"),
  /**
   * The summary agent (Settings → Preferences): the harness -- `native`,
   * `claude` or `codex` -- and model that write a commit's summary and
   * description from its diff in the Changes view. Null provider follows the
   * account's default model on the native loop; null model, the harness's own.
   */
  summaryAgentProvider: text("summary_agent_provider"),
  summaryAgentModel: text("summary_agent_model"),
  /**
   * `sessions` or `projects`: how the sidebar lists a project workspace's
   * sessions. Null is `projects`. Mirrored in the browser's localStorage so
   * the first paint does not wait on it.
   */
  sidebarMode: text("sidebar_mode"),
  /**
   * Whether a session this account starts gets a `ucch/{hash}` branch and
   * worktree of its own, in every project. Off, it works in the project's
   * checkout, on the base branch.
   */
  sessionBranches: boolean("session_branches").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * A workspace is the container a person's work is organised under -- think of
 * it as a company or a team. One user has many workspaces; each workspace has
 * many projects; each project has many sub-agents.
 *
 * `ownerUserId` is the person who created it and can never be removed from
 * it; everyone with access -- the owner included -- has a row in
 * `workspace_members`, and authorization reads that table, never this column.
 */
/**
 * Settings for the whole server, not one workspace (plan6 §1): one row, id
 * `server`. CPU and memory belong to the machine, so their limits do too.
 */
export const serverSettings = pgTable("server_settings", {
  id: text("id").primaryKey().default("server"),
  resources: jsonb("resources").notNull().default({}),
  /** The code index's limits (plan7 §2, `ServerCodeIndexSettings`). */
  codeIndex: jsonb("code_index").notNull().default({}),
  /** Outside services, such as the draw.io server (`ServerIntegrationSettings`). */
  integrations: jsonb("integrations").notNull().default({}),
  /** UCCH Connect: the tunnel and the device-approval gate (plan9, `ConnectSettings`). */
  connect: jsonb("connect").notNull().default({}),
  /**
   * The secret live-metrics URL, `/{secret}/metric` (metrics-url-routes.ts):
   * `{ secretEncrypted, secretHash, createdAt, rotatedAt }`, or `{}` when off.
   */
  metrics: jsonb("metrics").notNull().default({}),
  /** Where people open this server, when the environment does not say: `{ origin, setupAt }` (server-address.ts). */
  address: jsonb("address").notNull().default({}),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * The server's metrics over time (metrics-history.ts): what each counter and
 * histogram gained in one minute -- or one hour, once rolled up -- and the
 * gauges as they stood at its end. Minute rows are kept two days, hour rows
 * two weeks.
 */
export const metricSnapshots = pgTable(
  "metric_snapshots",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    /** The start of the period. */
    takenAt: timestamp("taken_at", { withTimezone: true }).notNull(),
    /** `minute` or `hour`. */
    resolution: text("resolution").notNull(),
    /** The process that took it; a new one starts its counters again from zero. */
    bootId: text("boot_id").notNull(),
    data: jsonb("data").notNull(),
  },
  (t) => [index("metric_snapshots_resolution_taken_idx").on(t.resolution, t.takenAt)],
);

export const workspaces = pgTable(
  "workspaces",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** URL-safe identifier, unique per owner rather than globally. */
    slug: text("slug").notNull(),
    /** The workspace's address in the web app, `/{hash}`. Same grammar as a project hash. */
    hash: text("hash").notNull().unique(),
    name: text("name").notNull(),
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /**
     * project | session | skills. `skills` is the hidden one per account that
     * holds the skill folders and their chat. A session workspace holds the same project rows,
     * but each is a lightweight chat with its own files and terminal rather
     * than a named codebase -- only the UI treats the two differently.
     */
    kind: text("kind").notNull().default("project"),
    /** Set while archived: hidden from the switcher's main list, not deleted. */
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    /**
     * The switcher's logo, as a small `data:image/...;base64` URL. Inline
     * rather than a stored file: the browser shrinks it to a few KB before
     * upload, and it then travels with the workspace list at no extra request.
     */
    logo: text("logo"),
    /**
     * The colour behind a logo with transparent parts, `#rrggbb`; null lets
     * the app pick a tile in the logo's own tone.
     */
    logoBackground: text("logo_background"),
    /** Personal credentials are required for workspace turns. */
    credentialPolicy: text("credential_policy").notNull().default("member"),
    /**
     * The workspace's dedicated OpenRouter key, encrypted at rest the way
     * the per-user columns are and never returned to a client. CLI logins
     * live under `CREDS_ROOT/ws-<id>/`, written only by the CLIs' own
     * sign-in: the server holds no Claude token (migration 0038).
     */
    openrouterKeyEncrypted: text("openrouter_key_encrypted"),
    /**
     * How the workspace's agents run beyond who pays: `WorkspaceAgentSettings`
     * (automatic handoff, and the OMP toggles as they arrive). Read with
     * `readAgentSettings`, which defaults whatever is missing.
     */
    agentSettings: jsonb("agent_settings").notNull().default({}),
    /**
     * The node that holds the workspace's bytes and runs its processes
     * (plan10). `local` is main itself, where every workspace lived before
     * nodes existed.
     */
    primaryNodeId: text("primary_node_id")
      .notNull()
      .default("local")
      .references((): AnyPgColumn => nodes.id),
    /** With `redundancy = mirror`, the node that keeps a copy and takes over (plan10 G). */
    secondaryNodeId: text("secondary_node_id").references((): AnyPgColumn => nodes.id, { onDelete: "set null" }),
    /** `none` or `mirror`. */
    redundancy: text("redundancy").notNull().default("none"),
    /**
     * Bumped on every change of primary. Every write to a node carries it, and
     * a node refuses a write from an older generation: the fence that keeps a
     * returning old primary from overwriting newer data.
     */
    generation: bigint("generation", { mode: "number" }).notNull().default(1),
    /** `ok`, `moving`, `failing_over`, `degraded` or `offline`. */
    placementState: text("placement_state").notNull().default("ok"),
    /**
     * Scheduled backups (plan10 H4): `{ frequency: off|daily|weekly, time:
     * "HH:MM" (UTC), weekday: 0-6, target: main|node:<id>|store:<id>, keep }`.
     * Null: never set, which reads as off.
     */
    backupSettings: jsonb("backup_settings"),
    /**
     * The passphrase scheduled backups seal secrets with, encrypted under
     * `SECRET_KEY` (plan10 H2). Shown once when made; null: scheduled
     * backups leave secrets out.
     */
    backupPassphraseEncrypted: text("backup_passphrase_encrypted"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("workspaces_primary_node_idx").on(t.primaryNodeId),
    // Two people may both have a "personal" workspace; one person may not.
    uniqueIndex("workspaces_owner_slug_idx").on(t.ownerUserId, t.slug),
    index("workspaces_owner_idx").on(t.ownerUserId),
  ],
);

/**
 * Who can reach a workspace, and as what. The owner has a row like everyone
 * else, so every access check is one lookup here.
 *
 * `role` is owner | admin | member | viewer (see `WorkspaceRole`). The two
 * `can*` columns override the role's default for one person; null follows it.
 */
export const workspaceMembers = pgTable(
  "workspace_members",
  {
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role").notNull().default("member"),
    canCreateProject: boolean("can_create_project"),
    canCreateSession: boolean("can_create_session"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("workspace_members_pk_idx").on(t.workspaceId, t.userId),
    index("workspace_members_user_idx").on(t.userId),
  ],
);

export const userRegistrationLinks = pgTable("user_registration_links", {
  tokenHash: text("token_hash").primaryKey(),
  email: text("email").notNull().unique(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

/**
 * A shareable join link. Only the sha256 of the token is stored, as with
 * `sessions`: the link is shown once, when it is made.
 */
export const workspaceInvites = pgTable(
  "workspace_invites",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    /** The role a person joining by this link gets; never `owner`. */
    role: text("role").notNull().default("member"),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    uses: integer("uses").notNull().default(0),
    /** Null is unlimited. */
    maxUses: integer("max_uses"),
    /**
     * Set for an invite made by adding a member by email who has no account
     * yet: only that address can redeem it, by signing in -- or, the first
     * time, setting a password -- on the join page. Null for a link anyone
     * signed in may use.
     */
    email: text("email"),
    /**
     * The token itself, encrypted, for an email invite only: its link stays
     * copyable from the members list until it is used. Open links keep only
     * the hash and are shown once.
     */
    tokenEncrypted: text("token_encrypted"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("workspace_invites_workspace_idx").on(t.workspaceId)],
);

/**
 * A link to one or more of a project's files, for people outside it.
 *
 * `audience` is `public` -- the link alone is the grant, with `publicAccess`
 * saying whether it views or also edits -- or `users`, when only the
 * addresses in `file_share_recipients` get in, each signing in with a
 * password on the share page -- or `members`, when any signed-in member of
 * the workspace gets in with `publicAccess`. The token is kept encrypted, so the link can
 * be copied again from Workspace Settings; lookups go by its sha256.
 */
export const fileShares = pgTable(
  "file_shares",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    /** Null when the server has no SECRET_KEY: the link is then shown only once. */
    tokenEncrypted: text("token_encrypted"),
    /** Project-relative file paths, as the tree names them. */
    paths: jsonb("paths").$type<string[]>().notNull(),
    audience: text("audience").notNull().default("public"),
    /** `view` or `edit`; read when the audience is `public` or `members`. */
    publicAccess: text("public_access").notNull().default("view"),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("file_shares_workspace_idx").on(t.workspaceId)],
);

/** Who a `users` share is for, by address, and whether each may edit. */
export const fileShareRecipients = pgTable(
  "file_share_recipients",
  {
    shareId: uuid("share_id")
      .notNull()
      .references(() => fileShares.id, { onDelete: "cascade" }),
    /** Lower-cased. */
    email: text("email").notNull(),
    /** `view` or `edit`. */
    access: text("access").notNull().default("view"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("file_share_recipients_pk_idx").on(t.shareId, t.email)],
);

export const projects = pgTable(
  "projects",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Public identifier used in hostnames. See protocol/hostname.ts. */
    hash: text("hash").notNull().unique(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /**
     * The person who created the project -- the workspace owner, or a member
     * of a shared workspace. Background scans use it as the account to act
     * as. Authorization does NOT read this -- it resolves through
     * `workspace_members`, so the two can never disagree in a way that
     * grants access.
     */
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** User activity keeps a session workspace project even before its first turn. */
    sessionUsedAt: timestamp("session_used_at", { withTimezone: true }),
    /**
     * Null for a project started empty rather than cloned. Nullable because
     * "no remote yet" is a real state: the working tree is a git repository
     * from the first commit, and a remote is added when there is somewhere to
     * push it.
     */
    repoUrl: text("repo_url"),
    /**
     * The project's base branch: what new sessions fork from and what
     * settling merges into. Set from the remote's default branch at clone,
     * editable in Project Settings.
     */
    defaultBranch: text("default_branch").notNull().default("main"),
    /** Push the base branch to origin after a session is merged into it. */
    autoPushBase: boolean("auto_push_base").notNull().default(false),
    /** Delete `ucch/{hash}` once a session is merged and its worktree removed. */
    deleteBranchOnSettle: boolean("delete_branch_on_settle").notNull().default(true),
    /**
     * Each session works on `ucch/{hash}` in a worktree of its own. Off: new
     * sessions share the project's checkout and commit to the base branch.
     */
    sessionBranches: boolean("session_branches").notNull().default(true),
    /** Runs that edit files pass the project's checks before they finish (plan13 Phase B). */
    doneGate: boolean("done_gate").notNull().default(true),
    /** What `@reviewer` and `@council` use when a message names nothing (`DeliberationSettings`). Null: the defaults. */
    deliberation: jsonb("deliberation"),
    /**
     * The owner's `git_accounts` row to authenticate with, when it matches the
     * remote. No foreign key: events replay after an account is removed, and
     * an id that is not among the owner's accounts is simply ignored.
     */
    gitAccountId: uuid("git_account_id"),
    /**
     * Detected stack, as `detectStack` in apps/server/src/clone.ts names it:
     * a framework (laravel, nextjs, nuxt, react, django, rails, …), else a
     * language or runtime (node, python, rust, go, php, …), else static, or
     * unknown before the clone. Set at clone and re-checked every few turns.
     */
    stack: text("stack").notNull().default("unknown"),
    containerState: text("container_state").notNull().default("absent"),
    containerError: text("container_error"),
    /**
     * The port the owner's dev server listens on, set from the Preview
     * dialog; null until then. The preview proxy only serves the subdomain
     * whose port matches this, so a stored port is the whole grant.
     */
    previewPort: integer("preview_port"),
    /**
     * Set when the preview is a static site rather than a dev server: the
     * folder in the working tree it is served from, "" for the root. The
     * proxy then serves those files itself on `previewPort`'s subdomain, so
     * the address and the cookie work the same either way.
     */
    previewStaticDir: text("preview_static_dir"),
    /**
     * The read-only public site's address segment, `{name}-{6 chars}`, minted
     * the first time the owner makes the project public and kept from then
     * on: a link that was shared keeps working across a toggle off and on.
     * Whether it answers at all is `publicEnabled`.
     */
    publicSlug: text("public_slug").unique(),
    publicEnabled: boolean("public_enabled").notNull().default(false),
    /**
     * The agent the Tasks board runs with: native | claude | codex, and a
     * model for it. Null falls back to the owning account's defaults.
     */
    taskAgentProvider: text("task_agent_provider"),
    taskAgentModel: text("task_agent_model"),
    /**
     * Legacy: when the project's own board moved Idea cards to Research.
     * Tasks now carry their own schedule (`project_tasks.run_schedule`);
     * nothing reads this.
     */
    taskAutoRun: jsonb("task_auto_run").$type<Record<string, unknown>>(),
    /**
     * A workspace admin has said this repository's own OMP config may run
     * (solution §0.3, OM7.6): its `lsp.json` and `dap.json` name commands,
     * so only then do OMP turns and bridge calls get language servers and
     * the debugger. Off for every clone until someone says otherwise.
     */
    ompTrusted: boolean("omp_trusted").notNull().default(false),
    /**
     * `work` or `personal`: only a subscription account tagged so may run
     * this project's turns. Null accepts any account.
     */
    requiredContext: text("required_context"),
    /**
     * Where the code lives (plan14 §2, the plan's "project mode"; named
     * `location` because a project's `mode` is research/development/design):
     * `cloud` (on main, as before), `sync` (on main with clones on personal
     * devices, `project_devices`) or `native` (only on `home_node_id`; main
     * keeps this row as a stub).
     */
    location: text("location").notNull().default("cloud"),
    /** The personal device that created a `native` project. Null for every other location. */
    homeNodeId: text("home_node_id").references((): AnyPgColumn => nodes.id, { onDelete: "set null" }),
    /**
     * The server a `cloud` project was put on by itself. Null: wherever its
     * workspace is, moving with it. A project with a server of its own is
     * left out of its workspace's moves, second copy and failover.
     */
    nodeId: text("node_id").references((): AnyPgColumn => nodes.id),
    /** The write fence of a project with a server of its own, as `workspaces.generation` is for a workspace. */
    placementGeneration: bigint("placement_generation", { mode: "number" }).notNull().default(1),
    /** `ok` or `moving`. */
    placementState: text("placement_state").notNull().default("ok"),
    /** A `native` project may be driven from the web through main's relay (plan14 D8). Off until its owner turns it on. */
    remoteControl: boolean("remote_control").notNull().default(false),
    /**
     * Set when a `sync` project was detached to a device (plan14 §2): main's
     * copy is kept until 30 days after this, then deleted.
     */
    syncArchivedAt: timestamp("sync_archived_at", { withTimezone: true }),
    /** The Projects page's card (plan20): its column, `ProjectStage` in protocol, and its place there. */
    stage: text("stage").notNull().default("ongoing"),
    stagePosition: real("stage_position").notNull().default(0),
    /** Whose it is: "Personal", or a client's or company's name. Null: not said. */
    projectType: text("project_type"),
    description: text("description").notNull().default(""),
    goal: text("goal").notNull().default(""),
    linkLabel: text("link_label"),
    /** http or https only, checked where it is saved. */
    linkUrl: text("link_url"),
    lastActiveAt: timestamp("last_active_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("projects_user_idx").on(t.userId),
    index("projects_workspace_idx").on(t.workspaceId),
    // A device's native projects, and the set-null when the device goes.
    index("projects_home_node_idx").on(t.homeNodeId).where(sql`${t.homeNodeId} is not null`),
    index("projects_node_idx").on(t.nodeId).where(sql`${t.nodeId} is not null`),
    // The idle reaper scans on this; it runs every minute forever.
    index("projects_last_active_idx").on(t.lastActiveAt),
  ],
);

/** One thing a session waits on its person for; `plan` is a draft's questions or its plan, `id` then the turn. */
export interface OpenAsk {
  id: string;
  kind: "permission" | "choice" | "limit" | "plan" | "run";
}

/** `threads.open_asks`: see `open-asks.ts` in the server. */
export interface OpenAsks {
  open: OpenAsk[];
  /** The newest message runs an approved plan: an answer repeating it proposes nothing. */
  runningPlan?: boolean;
}

export const threads = pgTable(
  "threads",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    title: text("title").notNull().default("Untitled"),
    /** Typing, editing or opening a terminal makes this session worth keeping. */
    usedAt: timestamp("used_at", { withTimezone: true }),
    /** idle | queued | running | paused | cancelling | error (paused: frozen for server resources, plan6 §3) */
    agentMessagesPaused: boolean("agent_messages_paused").notNull().default(false),
    status: text("status").notNull().default("idle"),
    /** Set when this thread was forked from another, for provenance. */
    forkedFromThreadId: uuid("forked_from_thread_id"),
    forkedFromTurnSeq: integer("forked_from_turn_seq"),
    /**
     * The backend this thread is bound to, set by its first turn. Null until
     * then. A CLI provider's session cannot be handed to another provider,
     * so a bound thread refuses a `thread.send` naming a different one.
     */
    provider: text("provider"),
    /**
     * The CLI provider's own session id -- what the next turn resumes with.
     * Projected from `agent.session_started`. Null for the native loop, whose
     * conversation is this log.
     */
    providerSessionId: text("provider_session_id"),
    queuedCredentialUserId: uuid("queued_credential_user_id").references(() => users.id, { onDelete: "set null" }),
    credentialUserId: uuid("credential_user_id").references(() => users.id, { onDelete: "set null" }),
    /**
     * The session's latest context reading (plan2 §1.4): a turn's last
     * `context.usage`, or a compaction's. Served with the thread, so the
     * meter reads the same after a reload, and read by the server's own
     * checks, so a restart skips none. Cleared with the session.
     */
    contextReading: jsonb("context_reading").$type<ContextReading>(),
    /**
     * What the CLI session was started with and keeps for its whole life
     * (plan2 §2.3, §2.4): the appended system prompt and its hash, the
     * project knowledge it was handed, and the bridge's tool set. Resumed
     * turns reuse it unchanged, so the cached prefix holds.
     */
    sessionPrefix: jsonb("session_prefix").$type<SessionPrefix>(),
    /** When an idle compaction is due (plan2 §3.3); re-armed on startup. Null: none scheduled. */
    idleCompactAt: timestamp("idle_compact_at", { withTimezone: true }),
    /** A turn a usage limit stopped, waiting for its time; re-armed on startup. Null: none. */
    scheduledResume: jsonb("scheduled_resume").$type<ScheduledResume>(),
    /**
     * What the running turn has streamed so far and not yet stored as an
     * `agent.message` (plan6 §4): deltas are transient, so without this a
     * crash mid-reply loses the reply. Written every few seconds by the turn,
     * cleared when it ends; a restart turns what is left into a partial message.
     */
    inflight: jsonb("inflight").$type<InflightText>(),
    /** What the session waits on its person for (approvals, questions, a plan), for the sidebar's "Enquiry". Null: nothing. */
    openAsks: jsonb("open_asks").$type<OpenAsks>(),
    /** "Don't ask again" on the offer to compact a stale session before it resumes (plan2 §3.7). */
    resumeCompactPromptOff: boolean("resume_compact_prompt_off").notNull().default(false),
    /** Designer mode (`/design`): on until turned off, every message a design turn. */
    design: boolean("design").notNull().default(false),
    /** Who started the thread; whose own subscription a `member` thread bills. */
    createdByUserId: uuid("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    /**
     * `member` or `workspace`: whose credentials this thread's turns run on,
     * fixed when it is created. Null on threads older than the column, which
     * run on the workspace owner's account as they always did.
     */
    credentialSource: text("credential_source"),
    /**
     * The subscription account (`agent_profiles`) this thread's Claude Code
     * or Codex turns sign in as. Null: the project's default for the person,
     * else the subject's Default account.
     */
    profileId: uuid("profile_id").references((): AnyPgColumn => agentProfiles.id, { onDelete: "set null" }),
    /** The session's address in the web app, `/{ws}/p/{project}/{hash}`. */
    hash: text("hash").notNull().unique(),
    /**
     * A project session runs in its own git worktree on `branch`, forked
     * from `baseBranch` when it was created. Both null: the thread works in
     * the project's main folder, as every thread did before worktrees.
     */
    baseBranch: text("base_branch"),
    branch: text("branch"),
    /** creating | ready | error | settled (worktree removed), while `branch` is set; null otherwise. */
    worktreeState: text("worktree_state"),
    worktreeError: text("worktree_error"),
    /**
     * The worktree folder this thread works in when it is another thread's,
     * by that thread's hash: a handoff's new thread carries on in the old
     * one's tree (solution §5.4). Null: its own, `.worktrees/{project}/{hash}`.
     * A hash, not a thread id, so the folder is still named once the thread
     * that made it is gone.
     */
    treeHash: text("tree_hash"),
    /**
     * The server its folder is on, when that is not the project's: the
     * session then works in a clone of its own at the same path. Null: the
     * project's server, wherever that is.
     */
    nodeId: text("node_id").references((): AnyPgColumn => nodes.id),
    /** Goes up each time the session moves to another server: the write fence of its folder (plan17 D8). */
    placementGeneration: integer("placement_generation").notNull().default(1),
    /**
     * The move between a computer and the cloud (`delegations.id`) that holds
     * this copy: it is on its way out, has left, or has not arrived yet. No
     * turn can start while it is set (plan17 D8). Null: an ordinary session.
     */
    sealedBy: uuid("sealed_by"),
    /** Set on the thread a handoff started: the one whose work it carries on. */
    handoffFromThreadId: uuid("handoff_from_thread_id"),
    /**
     * A subagent's session: the thread whose agent started it with
     * `ucch_agent`. It works in that thread's folder and is left out of the
     * sessions list; its page is still reachable by hash, from the card.
     */
    parentThreadId: uuid("parent_thread_id"),
    /** A reviewer's or council member's session: every turn of it is read-only, whoever sends it. */
    readOnly: boolean("read_only").notNull().default(false),
    /** `orchestrator`: the project's Orchestrator (plan20), which hands work out and changes nothing itself. */
    role: text("role").$type<"orchestrator">(),
    /** A staff session: the Orchestrator that started it. Left out of the sessions list, otherwise an ordinary session. */
    orchestratorThreadId: uuid("orchestrator_thread_id"),
    /** How far a staff session's work is: `StaffState` in protocol. Null on every other session. */
    staffState: text("staff_state").$type<StaffState>(),
    staffReport: jsonb("staff_report").$type<StaffReport>(),
    /**
     * null | settled | failed: the outcome of the last settle. A settled
     * session's branch was merged into `settleBaseBranch` at
     * `mergeCommitSha`; a failed one keeps its worktree and branch, with the
     * paths that conflicted in `settleConflicts`.
     */
    settleState: text("settle_state"),
    settleError: text("settle_error"),
    settleConflicts: jsonb("settle_conflicts").$type<string[]>(),
    settleBaseBranch: text("settle_base_branch"),
    mergeCommitSha: text("merge_commit_sha"),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    /** Pinned to the top of the sidebar's session list, for everyone in the workspace. */
    pinned: boolean("pinned").notNull().default(false),
    /** Set while archived: left out of the sidebar unless its filter asks for them. */
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    /**
     * The last message sent or turn ended, for the sidebar's newest-first
     * order. Moved by the engine's projections, never by a client.
     */
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true }).notNull().defaultNow(),
    /**
     * The runner lease of a `sync`-located project's session (plan14 §3, D7): the one
     * place its turns run. Null is main. The holder renews `runner_lease_until`
     * every 10 s for 30 s; `runner_epoch` goes up on every handover, and only
     * the holder of the current epoch may write turn events.
     */
    runnerNodeId: text("runner_node_id").references((): AnyPgColumn => nodes.id, { onDelete: "set null" }),
    runnerLeaseUntil: timestamp("runner_lease_until", { withTimezone: true }),
    runnerEpoch: integer("runner_epoch").notNull().default(0),
    /**
     * The rest of the lease (`@ucch/sync` `LeaseState`): the turn the holder
     * runs, a handover waiting for the turn boundary, and a turn interrupted
     * when a device's lease lapsed under it.
     */
    runnerState: jsonb("runner_state").$type<{
      runningTurn: string | null;
      pending: { to: string | null; requestedAt: number } | null;
      interrupted: { turnId: string; nodeId: string; at: number } | null;
    }>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // What a server holds by itself: sent to it each time it connects.
    index("threads_node_idx").on(t.nodeId).where(sql`${t.nodeId} is not null`),
    // The sessions a device runs, and the set-null when the device goes.
    index("threads_runner_node_idx").on(t.runnerNodeId).where(sql`${t.runnerNodeId} is not null`),
    // The sidebar's thread list: one project's, newest first.
    index("threads_project_created_idx").on(t.projectId, t.createdAt),
    // The sidebar's session list: newest activity first.
    index("threads_last_activity_idx").on(t.projectId, t.lastActivityAt),
    // A parent's subagent sessions.
    index("threads_parent_idx").on(t.parentThreadId),
    // One Orchestrator a project, however many people open it at once.
    uniqueIndex("threads_orchestrator_unique").on(t.projectId).where(sql`${t.role} = 'orchestrator'`),
    index("threads_staff_idx").on(t.orchestratorThreadId).where(sql`${t.orchestratorThreadId} is not null`),
    // The in-flight threads: `listProjects`' "is anything running" EXISTS
    // and the workspace list's `runningCount` (running, queued, cancelling)
    // touch only these few rows rather than every thread of the project.
    // An `= 'running'` filter still uses it: Postgres proves it implies this.
    index("threads_running_idx")
      .on(t.projectId)
      .where(sql`${t.status} in ('running', 'queued', 'cancelling')`),
  ],
);

export const events = pgTable(
  "events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    threadId: uuid("thread_id").references(() => threads.id, { onDelete: "cascade" }),
    /**
     * Per-thread monotonic sequence (per-project for project-scoped events,
     * where threadId is null). Clients resume a subscription with `sinceSeq`,
     * so gaps and reordering are both detectable.
     */
    seq: integer("seq").notNull(),
    type: text("type").notNull(),
    payload: jsonb("payload").$type<DomainEvent>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Enforces gapless ordering: a concurrent writer racing on the same seq
    // fails the transaction rather than silently interleaving.
    uniqueIndex("events_thread_seq_idx").on(t.threadId, t.seq),
    index("events_project_idx").on(t.projectId, t.id),
    // `nextSeq` for project-scoped events: max(seq) where thread_id is null.
    // Without it every such append scanned the project's whole log. Unique
    // for the same reason as the thread index; NULL thread ids would make a
    // unique (thread_id, seq) index useless for these rows.
    uniqueIndex("events_project_seq_idx")
      .on(t.projectId, t.seq)
      .where(sql`${t.threadId} is null`),
  ],
);

export const turns = pgTable(
  "turns",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => threads.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    /** Git refs bracketing this turn. See vcs/checkpoint.ts. */
    checkpointBefore: text("checkpoint_before"),
    checkpointAfter: text("checkpoint_after"),
    usage: jsonb("usage").$type<TokenUsage>(),
    costUsd: real("cost_usd").notNull().default(0),
    /**
     * The model this turn was billed against, as the provider names it.
     *
     * Recorded per turn rather than per thread because the picker can be
     * changed between messages -- a thread is not one model's worth of
     * spend. Null on turns written before the column existed, which the
     * usage breakdown reports as "Unknown" rather than folding into
     * whichever model happens to be first.
     */
    model: text("model"),
    stopReason: text("stop_reason"),
    error: text("error"),
    revertedAt: timestamp("reverted_at", { withTimezone: true }),
    /** When the turn completed or failed; null while open, and on turns from before the column. */
    endedAt: timestamp("ended_at", { withTimezone: true }),
    /** Tool calls the turn made, and how many came back as errors: Settings → Admin → Usage's health. */
    toolCalls: integer("tool_calls").notNull().default(0),
    toolErrors: integer("tool_errors").notNull().default(0),
    /**
     * The turn's last context reading, as `threads.context_reading` was when
     * it ended: kept per turn, where the thread's own is overwritten by the
     * next, so an exported session (`/export-chat`) can say how full the
     * context was after each turn. Null on turns from before the column.
     */
    contextReading: jsonb("context_reading").$type<ContextReading>(),
    /**
     * The turn was offered the `code_*` tools (plan7 §8): the usage report
     * compares turns with and without them, per harness.
     */
    codeIndex: boolean("code_index").notNull().default(false),
    /**
     * Of `toolCalls`, the ones that read or searched files by hand (Read,
     * Grep, Glob, read_file, grep, ...; `FILE_LOOKUP_TOOLS`): what the code
     * index is meant to save (plan7 §8).
     */
    lookupCalls: integer("lookup_calls").notNull().default(0),
    /**
     * Tool output this turn (plan12 Phase 0): the bytes the model was given,
     * the bytes the tools produced before any clamp or capture, and the
     * outputs stored out of the context (`tool_outputs`) with their raw size.
     */
    toolResultBytes: integer("tool_result_bytes").notNull().default(0),
    toolRawBytes: integer("tool_raw_bytes").notNull().default(0),
    capturedOutputs: integer("captured_outputs").notNull().default(0),
    capturedBytes: integer("captured_bytes").notNull().default(0),
    /**
     * The done gate (plan13 Phase B): how many times its checks sent the
     * agent back, and whether they passed in the end. Both null when the gate
     * did not run. A follow-up turn counts on from the turn it follows.
     */
    gateRounds: integer("gate_rounds"),
    gatePassed: boolean("gate_passed"),
    /**
     * Whether those checks ran after the turn had ended: `pending` until they
     * answer, then `done`. Null when they held the turn open, or never ran.
     */
    gateAfter: text("gate_after").$type<"pending" | "done">(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("turns_thread_seq_idx").on(t.threadId, t.seq),
    // The usage report reads a time range of turns.
    index("turns_created_idx").on(t.createdAt),
  ],
);

/**
 * Each project's running totals, for the sidebar and the project tables:
 * what `listProjects` would otherwise sum over every turn the project ever
 * had, on every bootstrap.
 *
 * A projection like the others (`applyProjection` in the server's
 * engine.ts), kept with relative updates -- `+ 1`, `+ cost` -- because the
 * engine and the agent reactor append at the same time. A table of its own
 * rather than columns on `projects`, which every command reads and every
 * container change writes: the counters' churn stays off that row. Deleting
 * a thread recomputes its project's row (`recomputeProjectStats`).
 */
export const projectStats = pgTable("project_stats", {
  projectId: uuid("project_id")
    .primaryKey()
    .references(() => projects.id, { onDelete: "cascade" }),
  threadCount: integer("thread_count").notNull().default(0),
  /** Every token the project's turns were billed for: input, output and both cache kinds. */
  tokens: doublePrecision("tokens").notNull().default(0),
  costUsd: doublePrecision("cost_usd").notNull().default(0),
  /** The project's latest turn, so its end can say whether it failed. */
  lastTurnId: uuid("last_turn_id"),
  /** The latest turn failed or stopped short: the sidebar's red dot. */
  lastTurnFailed: boolean("last_turn_failed").notNull().default(false),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Usage history: one person's AI usage on one UTC day, written by the
 * server's daily job (`usage-history.ts`) from the turn log. Not a
 * projection, and not cascaded from threads or projects: the turns go with
 * their session, these records stay, which is the point of keeping them.
 * Removed only with the person.
 */
export const usageDays = pgTable(
  "usage_days",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The UTC calendar day. */
    day: date("day", { mode: "string" }).notNull(),
    /** False while the day is still running; the job refreshes it until it is over. */
    complete: boolean("complete").notNull().default(false),
    requests: integer("requests").notNull().default(0),
    inputTokens: doublePrecision("input_tokens").notNull().default(0),
    outputTokens: doublePrecision("output_tokens").notNull().default(0),
    cacheReadTokens: doublePrecision("cache_read_tokens").notNull().default(0),
    cacheWriteTokens: doublePrecision("cache_write_tokens").notNull().default(0),
    tokens: doublePrecision("tokens").notNull().default(0),
    costUsd: doublePrecision("cost_usd").notNull().default(0),
    timeSpentMs: doublePrecision("time_spent_ms").notNull().default(0),
    sessions: integer("sessions").notNull().default(0),
    projects: integer("projects").notNull().default(0),
    /** Per model, project and session: `UsageDayBreakdown` in the protocol. */
    breakdown: jsonb("breakdown").$type<UsageDayBreakdown>().notNull(),
    /** Who it is about and how it was written: `UsageDayMeta`. */
    meta: jsonb("meta").$type<UsageDayMeta>().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.day] }), index("usage_days_day_idx").on(t.day)],
);

/**
 * A named agent configuration scoped to one project -- a reviewer, a
 * migration writer, a test author. Each carries its own instructions and tool
 * preset, so a project can delegate different work to differently-shaped
 * agents.
 *
 * The rows exist now so the hierarchy is real; the loop that runs them lands
 * with the agent core.
 */
export const subagents = pgTable(
  "subagents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    /** Defaults to the harness model when null. */
    model: text("model"),
    /** Tool registry preset: standard | minimal | readonly. */
    toolPreset: text("tool_preset").notNull().default("standard"),
    systemPrompt: text("system_prompt"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("subagents_project_name_idx").on(t.projectId, t.name),
  ],
);

export const previews = pgTable(
  "previews",
  {
    hash: text("hash").primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    commitSha: text("commit_sha").notNull(),
    port: integer("port").notNull(),
    containerState: text("container_state").notNull().default("absent"),
    buildLog: text("build_log"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("previews_project_idx").on(t.projectId),
    index("previews_expires_idx").on(t.expiresAt),
  ],
);

/**
 * Code reviews by OMP's `reviewer` (solution §9, OM7.7): one row per
 * `review.requested`, filled in by its `review.completed` or `review.failed`.
 * The log holds the same; this is what the Git view lists.
 */
export const reviews = pgTable(
  "reviews",
  {
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** The session whose worktree was reviewed; null for the checkout. */
    threadId: uuid("thread_id").references(() => threads.id, { onDelete: "cascade" }),
    scope: text("scope").$type<ReviewScope>().notNull(),
    ref: text("ref"),
    focus: text("focus"),
    requestedBy: uuid("requested_by").references(() => users.id, { onDelete: "set null" }),
    /** `running`, `completed` or `failed`. */
    status: text("status").notNull().default("running"),
    verdict: jsonb("verdict").$type<ReviewVerdict>(),
    findings: jsonb("findings").$type<ReviewFinding[]>().notNull().default([]),
    excluded: jsonb("excluded").$type<string[]>().notNull().default([]),
    model: text("model"),
    costUsd: doublePrecision("cost_usd").notNull().default(0),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => [index("reviews_project_idx").on(t.projectId, t.createdAt)],
);

export const secrets = pgTable(
  "secrets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    /** AES-256-GCM. Decrypted only when injected into a container command. */
    valueEncrypted: text("value_encrypted").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("secrets_project_key_idx").on(t.projectId, t.key)],
);

/**
 * A MySQL or PostgreSQL server the workspace can browse.
 *
 * The password is the only secret and is stored the way project secrets are:
 * AES-256-GCM under `SECRET_KEY`, decrypted only for the moment a query
 * runs against the server and never sent back to a client.
 */
export const databaseConnections = pgTable(
  "database_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** `mysql` or `postgresql`; the route validates, the column does not. */
    engine: text("engine").notNull(),
    host: text("host").notNull(),
    port: integer("port").notNull(),
    username: text("username").notNull(),
    passwordEncrypted: text("password_encrypted").notNull(),
    /** The database the connection opens by default; null lets the server pick. */
    database: text("database"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("database_connections_workspace_idx").on(t.workspaceId)],
);

/**
 * A machine the workspace reaches over SSH: the Terminal section's servers,
 * their shells, their files over SFTP, and the agent that works on them.
 *
 * The password or private key (and a key's passphrase) is stored like a
 * database password -- AES-256-GCM under `SECRET_KEY` -- and decrypted only
 * on the server, for the moment a connection is made. `hostKeySha256` is the
 * server's host key as first seen (trust on first use): a later connection
 * presenting another key is refused until a manager re-trusts the host.
 */
export const sshHosts = pgTable(
  "ssh_hosts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    host: text("host").notNull(),
    port: integer("port").notNull(),
    username: text("username").notNull(),
    /** `password` or `key`; the route validates, the column does not. */
    authMethod: text("auth_method").notNull(),
    /** The password, or the private key in OpenSSH/PEM form. */
    secretEncrypted: text("secret_encrypted").notNull(),
    /** A private key's passphrase, when it has one. */
    passphraseEncrypted: text("passphrase_encrypted"),
    /** `SHA256:` fingerprint of the host key as first seen; null until then. */
    hostKeySha256: text("host_key_sha256"),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("ssh_hosts_workspace_idx").on(t.workspaceId)],
);

/**
 * A conversation with the agent beside the Terminal section's shells, on
 * one SSH host. Each person's own: every query filters by `user_id`, and a
 * workspace member never sees another's. `provider_session_id` is the CLI
 * session a later turn resumes; `context_reading` the last
 * `{ tokens, limit }` the composer's meter shows.
 */
export const remoteChats = pgTable(
  "remote_chats",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    hostId: uuid("host_id")
      .notNull()
      .references(() => sshHosts.id, { onDelete: "cascade" }),
    title: text("title").notNull().default("Untitled"),
    provider: text("provider"),
    model: text("model"),
    effort: text("effort"),
    providerSessionId: text("provider_session_id"),
    contextReading: jsonb("context_reading").$type<{ tokens: number; limit: number | null }>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("remote_chats_user_host_idx").on(t.userId, t.hostId, t.updatedAt.desc())],
);

/** A remote conversation's durable log, oldest first by `seq`; trimmed to the newest few thousand. */
export const remoteChatEvents = pgTable(
  "remote_chat_events",
  {
    chatId: uuid("chat_id")
      .notNull()
      .references(() => remoteChats.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    event: jsonb("event").$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.chatId, t.seq] })],
);

/**
 * An S3 bucket (or any S3-compatible service) the workspace keeps shared
 * Resources in, beside its own disk storage -- which is built in and has no
 * row. The secret key is stored like a database password: AES-256-GCM under
 * `SECRET_KEY`, decrypted only for the moment a request is signed.
 */
export const resourceStores = pgTable(
  "resource_stores",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** `s3`; the route validates, the column does not. */
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    config: jsonb("config")
      .$type<{
        endpoint: string | null;
        region: string;
        bucket: string;
        prefix: string;
        forcePathStyle: boolean;
        accessKeyId: string;
      }>()
      .notNull(),
    secretEncrypted: text("secret_encrypted").notNull(),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("resource_stores_workspace_idx").on(t.workspaceId)],
);

/**
 * A session workspace's knowledge bases: named folders of documents a chat
 * can be answered from. Plain state, like `resource_stores`: nothing replays it.
 */
export const knowledgeBases = pgTable(
  "knowledge_bases",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("knowledge_bases_workspace_idx").on(t.workspaceId)],
);

/** What one document contributes to its base's graph. Merged at read time. */
export interface KnowledgeDocumentGraph {
  entities: { name: string; type: string; description: string }[];
  relations: { source: string; target: string; relation: string }[];
}

/**
 * One document in a knowledge base. The original is on disk under the
 * workspace root's `.knowledge/`; the text read out of it, and the slice of
 * the graph it adds, are here -- so deleting the row removes both.
 */
export const knowledgeDocuments = pgTable(
  "knowledge_documents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    baseId: uuid("base_id")
      .notNull()
      .references(() => knowledgeBases.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    mediaType: text("media_type").notNull(),
    /** Bytes; a bigint because a document may be past 2 GiB. */
    size: bigint("size", { mode: "number" }).notNull(),
    /** `processing`, `ready` or `failed`. */
    status: text("status").notNull().default("processing"),
    error: text("error"),
    text: text("text").notNull().default(""),
    graph: jsonb("graph").$type<KnowledgeDocumentGraph>(),
    /**
     * Where the extracted text and graph live when they are kept as blobs on
     * a node (plan10 F1) rather than in `text` and `graph`. Null: in the row.
     */
    storageNodeId: text("storage_node_id"),
    blobKey: text("blob_key"),
    /** `model` or `heuristic`; null until the graph is built. */
    graphSource: text("graph_source"),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("knowledge_documents_base_idx").on(t.baseId)],
);

/** Postgres full-text search vectors: written only by generated columns, never read back. */
const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" });

/**
 * Notes: trees of pages, Notion-style. A tree belongs to a project (its
 * Knowledge tab) or to a workspace (the shared notes in the Knowledge
 * section) -- exactly one of the two, which the check enforces.
 *
 * Plain state rather than a projection of `events`: a note is edited in place
 * by autosave many times a minute, and nothing replays it. Exactly one row per
 * tree has a null `parent_id` -- the root page -- which the partial unique
 * indexes enforce so "create the root if missing" is a conflict-free insert.
 */
export const notes = pgTable(
  "notes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The project whose Knowledge tab this page is in; null for a workspace page. */
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
    /** The workspace whose shared notes this page is in; null for a project page. */
    workspaceId: uuid("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
    /** Null exactly once per tree: the root page. Children go with their parent. */
    parentId: uuid("parent_id").references((): AnyPgColumn => notes.id, { onDelete: "cascade" }),
    title: text("title").notNull().default("Untitled"),
    /** An emoji, or null for the default page icon. */
    icon: text("icon"),
    /** The banner image above the title: an upload's content URL, or null. */
    cover: text("cover"),
    /** ProseMirror JSON. The editor's schema is canonical; nothing else parses it. */
    content: jsonb("content")
      .$type<NoteDoc>()
      .notNull()
      .default(sql`'{"type":"doc","content":[]}'::jsonb`),
    /** The body as the words a reader sees, kept beside it so search never parses JSON. */
    searchText: text("search_text").notNull().default(""),
    /** One line on what the page holds, for agents' catalog; see `summarySource`. */
    summary: text("summary"),
    /** `user` (typed by a person, never overwritten), `model` or `heuristic`. */
    summarySource: text("summary_source"),
    /** A hash of the text the summary was written from: unchanged text is not summarised again. */
    summaryHash: text("summary_hash"),
    /** Title then body, weighted, for ranked search. */
    searchVector: tsvector("search_vector").generatedAlwaysAs(
      sql`setweight(to_tsvector('simple', coalesce("title", '')), 'A') || setweight(to_tsvector('simple', left(coalesce("search_text", ''), 200000)), 'B')`,
    ),
    /** Order among siblings. */
    position: integer("position").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("notes_project_parent_idx").on(t.projectId, t.parentId, t.position),
    index("notes_workspace_parent_idx").on(t.workspaceId, t.parentId, t.position),
    uniqueIndex("notes_project_root_idx")
      .on(t.projectId)
      .where(sql`${t.parentId} is null and ${t.projectId} is not null`),
    uniqueIndex("notes_workspace_root_idx")
      .on(t.workspaceId)
      .where(sql`${t.parentId} is null and ${t.workspaceId} is not null`),
    index("notes_search_idx").using("gin", t.searchVector),
    check("notes_one_owner", sql`num_nonnulls(${t.projectId}, ${t.workspaceId}) = 1`),
  ],
);

/**
 * The links out of a page: `[[wiki links]]` and page-link blocks. Rewritten
 * from the body on every save; the graph and backlinks read this, never the
 * JSON. A `[[link]]` to a title no page has yet is kept with a null target,
 * and resolved when a page by that title appears.
 */
export const noteLinks = pgTable(
  "note_links",
  {
    sourceId: uuid("source_id")
      .notNull()
      .references(() => notes.id, { onDelete: "cascade" }),
    targetId: uuid("target_id").references(() => notes.id, { onDelete: "cascade" }),
    /** The title the link was written with: what an unresolved link waits for. */
    targetTitle: text("target_title").notNull().default(""),
    /** `wiki` or `page`. */
    kind: text("kind").notNull(),
  },
  (t) => [
    index("note_links_source_idx").on(t.sourceId),
    index("note_links_target_idx").on(t.targetId),
    index("note_links_title_idx").on(t.targetTitle),
  ],
);

/** The `#tags` written in a page's body, lower-cased. Rewritten on every save. */
export const noteTags = pgTable(
  "note_tags",
  {
    noteId: uuid("note_id")
      .notNull()
      .references(() => notes.id, { onDelete: "cascade" }),
    tag: text("tag").notNull(),
  },
  (t) => [primaryKey({ columns: [t.noteId, t.tag] }), index("note_tags_tag_idx").on(t.tag)],
);

/**
 * What the agents know about one file in a workspace's Resources: its text,
 * read out once and cached on disk, and a line on what it is. The file itself
 * stays in its store; a row is dropped when the file goes, and rebuilt when its
 * etag or modification time moves.
 */
export const resourceIndex = pgTable(
  "resource_index",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** A `resource_stores` id, or the fixed id of the built-in disk store. */
    storeId: text("store_id").notNull(),
    key: text("key").notNull(),
    size: bigint("size", { mode: "number" }).notNull().default(0),
    /** The S3 etag, or the disk file's modification time: a change means read it again. */
    version: text("version").notNull().default(""),
    mediaType: text("media_type").notNull().default("application/octet-stream"),
    /** `pending`, `ready`, `failed` or `skipped` (too large, or nothing to read out). */
    status: text("status").notNull().default("pending"),
    error: text("error"),
    /** Characters of text read out, and pages for a paged document. */
    textChars: integer("text_chars").notNull().default(0),
    pages: integer("pages"),
    /** The start of the text, for search; the whole of it is on disk. */
    searchText: text("search_text").notNull().default(""),
    summary: text("summary"),
    summarySource: text("summary_source"),
    summaryHash: text("summary_hash"),
    searchVector: tsvector("search_vector").generatedAlwaysAs(
      sql`setweight(to_tsvector('simple', coalesce("key", '')), 'A') || setweight(to_tsvector('simple', coalesce("summary", '')), 'A') || setweight(to_tsvector('simple', coalesce("search_text", '')), 'B')`,
    ),
    indexedAt: timestamp("indexed_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("resource_index_key_idx").on(t.workspaceId, t.storeId, t.key),
    index("resource_index_search_idx").using("gin", t.searchVector),
  ],
);

/** Raw bytes: what drizzle has no column type for in Postgres. */
const bytea = customType<{ data: Uint8Array; driverData: Buffer }>({
  dataType: () => "bytea",
  toDriver: (value) => Buffer.from(value),
  fromDriver: (value) => new Uint8Array(value),
});

/**
 * A note's collaborative document (the collab service, apps/server/src/collab):
 * the whole Yjs state, as one update. `notes.content` stays the readable copy
 * -- search, the public site, the agent -- projected from this on every save.
 * A note without a row is seeded from `content` the first time it is opened.
 */
export const noteYdocs = pgTable("note_ydocs", {
  noteId: uuid("note_id")
    .primaryKey()
    .references(() => notes.id, { onDelete: "cascade" }),
  state: bytea("state").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * The tasks of the Gantt timeline, a page since removed. Nothing reads or
 * writes them; the table stays so that the plans people drew are not dropped.
 *
 * Plain rows like `notes`: a task is dragged along the chart and saved on
 * every release, and nothing replays it. Dates are calendar dates rather than
 * instants -- a task runs "from the 3rd to the 9th" wherever the reader is --
 * so they are `date` columns and travel as `YYYY-MM-DD` strings. `ends_on`
 * is inclusive: a one-day task starts and ends on the same day.
 */
export const timelineTasks = pgTable(
  "timeline_tasks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    startsOn: date("starts_on").notNull(),
    endsOn: date("ends_on").notNull(),
    /** 0..100, the filled part of the bar. */
    progress: integer("progress").notNull().default(0),
    /** One of the note colour names, so the bar reads from the same palette as the notes. */
    colour: text("colour").notNull().default("blue"),
    /** Order among the project's tasks, top to bottom. */
    position: integer("position").notNull().default(0),
    /** The task an arrow is drawn from; cleared rather than cascaded when that task goes. */
    dependsOnId: uuid("depends_on_id").references((): AnyPgColumn => timelineTasks.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("timeline_tasks_project_idx").on(t.projectId, t.position)],
);

/**
 * Tasks: a person's ideas, planned and then worked on (`/task`).
 *
 * Plain rows like `notes`. A person writes the idea and its plan; the
 * pipeline fills in the rest when an agent carries it -- the thread the
 * agent worked in, the verifier's verdict -- so the task is the whole record
 * of what was done for it. The table keeps its old name from when every
 * task belonged to one project's board.
 */
export const projectTasks = pgTable(
  "project_tasks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Null for an idea not yet filed under a workspace or a project. */
    workspaceId: uuid("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
    /** The task belongs to this person: it is in their Inbox. */
    createdByUserId: uuid("created_by_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    /** The plan. */
    description: text("description").notNull().default(""),
    references: jsonb("references").$type<TaskReference[]>().notNull().default([]),
    /** Free-form tags the person gave it. */
    labels: jsonb("labels").$type<string[]>().notNull().default([]),
    /** A calendar day, no time or zone. */
    dueDate: date("due_date", { mode: "string" }),
    /** inbox | planned | in_progress | in_review | done | canceled */
    stage: text("stage").notNull().default("inbox"),
    /** idle | waiting | running | needs_input | failed */
    status: text("status").notNull().default("idle"),
    /** 0 none, 1 urgent .. 4 low. */
    priority: integer("priority").notNull().default(0),
    /** Order within the stage, top to bottom. */
    position: real("position").notNull().default(0),
    /** user | agent, or null while unassigned. */
    assigneeKind: text("assignee_kind"),
    assigneeUserId: uuid("assignee_user_id").references(() => users.id, { onDelete: "set null" }),
    /** Who put an agent on the task: the turns run on their subscription. */
    assignedByUserId: uuid("assigned_by_user_id").references(() => users.id, { onDelete: "set null" }),
    agentProvider: text("agent_provider"),
    agentModel: text("agent_model"),
    agentEffort: text("agent_effort"),
    runSchedule: jsonb("run_schedule").$type<TaskRunSchedule>(),
    /** When the scheduler looks at a waiting agent task again. */
    nextCheckAt: timestamp("next_check_at", { withTimezone: true }),
    waitingReason: text("waiting_reason"),
    /** The AI's draft plan, when one was asked for. */
    research: text("research"),
    verification: jsonb("verification").$type<TaskVerification>(),
    feedback: jsonb("feedback").$type<TaskFeedback[]>().notNull().default([]),
    /** The chat thread the work happened in; kept if the thread goes. */
    threadId: uuid("thread_id").references(() => threads.id, { onDelete: "set null" }),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    /** When it was put in Done; null in every other stage. An edit in Done does not change it. */
    completedAt: timestamp("completed_at", { withTimezone: true }),
    /** When it left the board for the completed-tasks log (`task-archive.ts`). */
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("project_tasks_project_idx").on(t.projectId, t.stage, t.position),
    index("project_tasks_creator_idx").on(t.createdByUserId, t.stage),
    index("project_tasks_assignee_idx").on(t.assigneeUserId, t.stage),
    index("project_tasks_workspace_idx").on(t.workspaceId, t.stage, t.position),
    index("project_tasks_archive_idx")
      .on(t.completedAt)
      .where(sql`${t.stage} = 'done' and ${t.archivedAt} is null`),
    index("project_tasks_due_idx")
      .on(t.stage, t.nextCheckAt)
      .where(sql`${t.assigneeKind} = 'agent'`),
  ],
);

/**
 * Legacy: a project's saved keys from before environment variables moved
 * into `.agent/env.val` under a project key (`apps/server/src/env-vars.ts`).
 *
 * Nothing writes here any more. Rows are read once, when the project key is
 * first set up, re-encrypted into the file and deleted. The value is
 * AES-256-GCM under `SECRET_KEY`. Drop the table once no rows remain.
 */
export const projectKeys = pgTable(
  "project_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    valueEncrypted: text("value_encrypted").notNull(),
    tags: text("tags").array().notNull().default(sql`'{}'::text[]`),
    /** Where the key was issued or is used, e.g. the provider's dashboard. */
    url: text("url"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("project_keys_project_idx").on(t.projectId, t.createdAt)],
);

/**
 * What can be said about an account key without decrypting it.
 *
 * The keys themselves stay where they always were -- `users.openrouter_key_
 * encrypted` and its neighbours -- and this table holds what the API keys
 * page shows beside them: the non-secret prefix and the last four
 * characters (so the masked key is drawn without a decryption), when it was
 * added, last used for a provider call, and last revealed.
 *
 * One row per stored key; removing the key removes the row. Rows for keys
 * stored before this table existed are written once at boot
 * (`backfillAccountKeyMetadata`), with `created_at` left null because nobody
 * recorded it.
 */
export const accountKeys = pgTable(
  "account_keys",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** `openrouter` or `resend`. Git tokens are in `git_accounts`. */
    provider: text("provider").notNull(),
    /** `sk-or-v1-`, `re_`, `ghp_`, `github_pat_`, or "" when there is none. */
    prefix: text("prefix").notNull(),
    last4: text("last4").notNull(),
    /** GitHub only: the classic token's `X-OAuth-Scopes`, or `fine-grained`. */
    scopes: text("scopes"),
    createdAt: timestamp("created_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    lastRevealedAt: timestamp("last_revealed_at", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.userId, t.provider] })],
);

export type AccountKey = typeof accountKeys.$inferSelect;

/**
 * Extra model-provider keys an account names for itself -- "Work OpenRouter",
 * "AnonRouter" -- beside the one default OpenRouter key on `users`. The
 * composer's model picker lists each one's models under its name, and a turn
 * started on one bills that key at that provider.
 *
 * The key is AES-256-GCM under `SECRET_KEY`; the prefix and last four are
 * kept beside it so the list draws a masked key without decrypting.
 */
export const modelKeys = pgTable(
  "model_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** `openrouter` or `anonrouter`. */
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    keyEncrypted: text("key_encrypted").notNull(),
    prefix: text("prefix").notNull(),
    last4: text("last4").notNull(),
    /**
     * The account's OpenRouter key for everything that is not a Custom turn
     * on a named key: voice input, research, OMP, a Custom model picked
     * without a key. One per user among the OpenRouter keys; the first one
     * added is it until another is chosen.
     */
    isDefault: boolean("is_default").notNull().default(false),
    /**
     * AnonRouter only: an optional management key (`arm_`), the one kind
     * that may read the account's balance. Never runs a model; the session
     * card reads the credits left with it.
     */
    balanceKeyEncrypted: text("balance_key_encrypted"),
    balanceKeyLast4: text("balance_key_last4"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("model_keys_name_idx").on(t.userId, t.name)],
);

export type ModelKey = typeof modelKeys.$inferSelect;

/**
 * Skills a person keeps in Settings → Account: named instruction packs the
 * agent loads on its own judgement. Every turn lists the enabled ones by
 * name and description alone (`apps/server/src/skills.ts`); the body reaches
 * the model only through the `use_skill` tool, when it picks one.
 */
export const userSkills = pgTable(
  "user_skills",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** A slug, unique per person: what the model passes to `use_skill`. */
    name: text("name").notNull(),
    /** When to use it: the one line every turn's catalog carries. */
    description: text("description").notNull(),
    /** The instructions, Markdown. Never in the catalog. */
    body: text("body").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    /** The person's word for it: typed in a message or as `/word`. Null: only `/name`. */
    trigger: text("trigger"),
    /** `auto` | `permission`, or null to follow `users.skillUsageMode`. */
    usageMode: text("usage_mode"),
    /** pending | passed | flagged | approved: only passed and approved are served. */
    auditStatus: text("audit_status").notNull().default("pending"),
    auditFindings: jsonb("audit_findings").$type<SkillFinding[]>().notNull().default([]),
    /** Hash of the folder's content the audit status speaks for. */
    contentHash: text("content_hash").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("user_skills_name_idx").on(t.userId, t.name), uniqueIndex("user_skills_trigger_idx").on(t.userId, t.trigger)],
);

export type UserSkill = typeof userSkills.$inferSelect;

/**
 * A skill folder's files as last synced from the Skills project: the copy
 * that was audited, and the only one sessions are given.
 */
export const userSkillFiles = pgTable(
  "user_skill_files",
  {
    skillId: uuid("skill_id")
      .notNull()
      .references(() => userSkills.id, { onDelete: "cascade" }),
    /** Relative to the skill's folder, `/` separated. */
    path: text("path").notNull(),
    /** UTF-8 text, or base64 when `binary`. */
    content: text("content").notNull(),
    binary: boolean("binary").notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.skillId, t.path] })],
);

/** A skill the person allowed for the rest of a session (Permission mode). */
export const skillGrants = pgTable(
  "skill_grants",
  {
    threadId: uuid("thread_id")
      .notNull()
      .references(() => threads.id, { onDelete: "cascade" }),
    skillId: uuid("skill_id")
      .notNull()
      .references(() => userSkills.id, { onDelete: "cascade" }),
    /** A changed skill is asked for again. */
    contentHash: text("content_hash").notNull(),
  },
  (t) => [primaryKey({ columns: [t.threadId, t.skillId] })],
);

/**
 * Each time a session loaded a skill's instructions (`use_skill`, or the
 * native loop's loader): one row per load, for the Skills page's counts and
 * its thirty-day trend. Goes with the skill when it is deleted.
 */
export const skillUses = pgTable(
  "skill_uses",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    skillId: uuid("skill_id")
      .notNull()
      .references(() => userSkills.id, { onDelete: "cascade" }),
    /** The session that loaded it, when known. Not a foreign key: a deleted session keeps its count. */
    threadId: uuid("thread_id"),
    usedAt: timestamp("used_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("skill_uses_user_idx").on(t.userId, t.usedAt), index("skill_uses_skill_idx").on(t.skillId, t.usedAt)],
);

/**
 * Git accounts a person connects: GitHub, GitLab or Gitea, several of each,
 * every one named by its owner. Lists and creates repositories for the new
 * project dialog, and authenticates clones, pulls and pushes.
 *
 * `base_url` never changes after the row is made: a stored token must not be
 * sent to a server it was not given for.
 */
export const gitAccounts = pgTable(
  "git_accounts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** `github`, `gitlab` or `gitea`. */
    provider: text("provider").notNull(),
    name: text("name").notNull(),
    /** `https://host[:port][/path]`, normalised, without a trailing slash. */
    baseUrl: text("base_url").notNull(),
    /** The account's login there; null until first read, for a migrated token. */
    login: text("login"),
    tokenEncrypted: text("token_encrypted").notNull(),
    prefix: text("prefix").notNull(),
    last4: text("last4").notNull(),
    scopes: text("scopes"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("git_accounts_name_idx").on(t.userId, t.name)],
);

export type GitAccountRow = typeof gitAccounts.$inferSelect;

/**
 * A named Claude Code or Codex subscription login: several per subject (a
 * user, or `ws-<id>`) and provider, e.g. "Work" and "Personal". Each is its
 * own folder under `CREDS_ROOT/<subject>/<dir_name>`, written only by the
 * CLI's own sign-in; this row holds nothing the CLI wrote, only the label
 * and what the harness observed (signed in or not, when a limit lifts).
 *
 * The Default account's folder is `<provider>` itself, the one every login
 * used before profiles; its row is made the first time it is listed.
 */
export const agentProfiles = pgTable(
  "agent_profiles",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    subject: text("subject").notNull(),
    /** `claude`, `codex`, or `antigravity` (the plan11 pilot user's one profile). */
    provider: text("provider").notNull(),
    label: text("label").notNull(),
    /** `personal` or `work`. */
    context: text("context").notNull().default("personal"),
    dirName: text("dir_name").notNull(),
    /** unknown | signed_in | signed_out, from the CLI's own status check. */
    authStatus: text("auth_status").notNull().default("unknown"),
    /** Set when a turn hit the plan limit; limited while it is in the future. */
    limitResetsAt: timestamp("limit_resets_at", { withTimezone: true }),
    /** True when the CLI gave no reset time and `limit_resets_at` is a guess. */
    limitEstimated: boolean("limit_estimated").notNull().default(false),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    /**
     * The session timer: a five-field cron expression, read in
     * `warmup_timezone`. At each match the harness sends one small prompt on
     * this account so the plan's session window starts then. Null when off.
     */
    warmupCron: text("warmup_cron"),
    warmupTimezone: text("warmup_timezone"),
    /** The last time the session timer fired, and how it went. */
    warmupLastAt: timestamp("warmup_last_at", { withTimezone: true }),
    warmupLastOk: boolean("warmup_last_ok"),
    warmupLastError: text("warmup_last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("agent_profiles_label_idx").on(t.subject, t.provider, t.label),
    uniqueIndex("agent_profiles_dir_idx").on(t.subject, t.dirName),
  ],
);

export type AgentProfile = typeof agentProfiles.$inferSelect;

/** The account a person's new sessions in a project use, per provider. */
export const projectProfileDefaults = pgTable(
  "project_profile_defaults",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    profileId: uuid("profile_id")
      .notNull()
      .references(() => agentProfiles.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.userId, t.provider] })],
);

/** Server-side sessions for the web UI; WebSocket tickets are derived from these. */
export const sessions = pgTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    scopes: jsonb("scopes").$type<string[]>().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    /**
     * The last time this session re-entered its password (`POST
     * /api/account/reauth`). Revealing a stored key needs one within five
     * minutes. Per session, so confirming in one browser unlocks nothing in
     * another.
     */
    stepUpAt: timestamp("step_up_at", { withTimezone: true }),
    /**
     * What the browser said it was when it signed in, and from where: shown
     * on Settings -> Account -> Devices so a person can tell their sessions
     * apart. Null for sessions older than the column.
     */
    userAgent: text("user_agent"),
    ip: text("ip"),
    /** Refreshed at most every few minutes as the session is used. */
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    /**
     * `pending` while a new device waits for one of the account's approved
     * devices to let it in (plan9 §E); it can do nothing but wait. Every
     * session made before the gate existed is `approved`.
     */
    approvalState: text("approval_state").notNull().default("approved"),
    /**
     * The code a pending device shows, so the person approving can tell it
     * is the one in front of them. Not a credential: only an approved
     * session of the same account can approve.
     */
    approvalCode: text("approval_code"),
    approvalExpiresAt: timestamp("approval_expires_at", { withTimezone: true }),
    /** How it signed in: `local`, through the tunnel (`connect`), or with a pairing link. */
    via: text("via").notNull().default("local"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("sessions_user_idx").on(t.userId),
    // The expired-session sweep.
    index("sessions_expires_idx").on(t.expiresAt),
  ],
);

/**
 * Personal API keys: another app calls the REST API as the account with
 * `Authorization: Bearer ucch_pat_...`. Only the token's hash is kept; the
 * token itself is shown once, when it is made. `read` keys may only GET.
 */
export const apiKeys = pgTable(
  "api_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** The token's first characters, shown so a person can tell keys apart. */
    prefix: text("prefix").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    access: text("access").$type<"read" | "write">().notNull().default("write"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("api_keys_user_idx").on(t.userId)],
);

/**
 * Addresses of another application, told when something happens in the
 * person's sessions (documentation/api.md). The signing secret is encrypted
 * with `SECRET_KEY`: it signs every delivery, so a hash would not do.
 */
export const webhooks = pgTable(
  "webhooks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    url: text("url").notNull(),
    secretEncrypted: text("secret_encrypted").notNull(),
    /** What it is told about; see `WEBHOOK_EVENTS`. */
    events: jsonb("events").$type<string[]>().notNull(),
    /** Null: every workspace the person belongs to. */
    workspaceId: uuid("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
    enabled: boolean("enabled").notNull().default(true),
    /** Deliveries in a row that ran out of tries; at the limit it is paused, and `pausedReason` says why. */
    failures: integer("failures").notNull().default(0),
    pausedReason: text("paused_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("webhooks_user_idx").on(t.userId)],
);

/** One notice to one webhook: what is still to be sent, and for two weeks what was. */
export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    webhookId: uuid("webhook_id")
      .notNull()
      .references(() => webhooks.id, { onDelete: "cascade" }),
    event: text("event").notNull(),
    /** Where it happened, asked again before each try. Null for a test. */
    projectId: uuid("project_id"),
    /** The body as it is signed and sent. */
    payload: text("payload").notNull(),
    status: text("status").$type<"pending" | "delivered" | "failed">().notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    /** The last answer's HTTP status, or why there was none. */
    responseStatus: integer("response_status"),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    index("webhook_deliveries_webhook_idx").on(t.webhookId, t.createdAt),
    index("webhook_deliveries_due_idx").on(t.nextAttemptAt).where(sql`${t.status} = 'pending'`),
  ],
);

/**
 * One-time links that sign another device in to the account (plan9 §D):
 * shown as a QR code, spent once, gone in five minutes. Only the token's
 * hash is kept.
 *
 * A row with `scopes = ['device-node']` is a UCCH Native sign-in instead
 * (plan14 §1, D12): the app starts it with its Ed25519 key and no account
 * (`user_id` null), the person approves the short user code (`token_hash`)
 * while signed in, which sets `user_id` and registers `node_id`, and the
 * app's poll with the device code (`device_code_hash`) spends it.
 */
export const devicePairings = pgTable(
  "device_pairings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Null only for a `device-node` sign-in nobody has approved yet. */
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    scopes: jsonb("scopes").$type<string[]>().notNull(),
    label: text("label"),
    /** The session that made the link (hashed id, as `sessions.id`). */
    createdBySessionId: text("created_by_session_id"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    usedBySessionId: text("used_by_session_id"),
    /** `device-node`: the hash of the secret the app polls with. */
    deviceCodeHash: text("device_code_hash").unique(),
    /** `device-node`: base64 raw Ed25519 public key the node will prove itself with. */
    publicKey: text("public_key"),
    /** `device-node`: what the app said it is (`DeviceSignInRequest` minus the key), and the address it came from. */
    device: jsonb("device").$type<Record<string, unknown>>(),
    /** `device-node`: when the person approved, or denied (then `node_id` stays null). */
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    deniedAt: timestamp("denied_at", { withTimezone: true }),
    /** `device-node`: the personal node the approval registered. */
    nodeId: text("node_id").references((): AnyPgColumn => nodes.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("device_pairings_user_idx").on(t.userId), index("device_pairings_expires_idx").on(t.expiresAt)],
);

export const workspacesRelations = relations(workspaces, ({ many, one }) => ({
  projects: many(projects),
  databaseConnections: many(databaseConnections),
  owner: one(users, { fields: [workspaces.ownerUserId], references: [users.id] }),
}));

export const databaseConnectionsRelations = relations(databaseConnections, ({ one }) => ({
  workspace: one(workspaces, {
    fields: [databaseConnections.workspaceId],
    references: [workspaces.id],
  }),
}));

export const projectsRelations = relations(projects, ({ many, one }) => ({
  threads: many(threads),
  previews: many(previews),
  subagents: many(subagents),
  notes: many(notes),
  workspace: one(workspaces, { fields: [projects.workspaceId], references: [workspaces.id] }),
  owner: one(users, { fields: [projects.userId], references: [users.id] }),
}));

export const subagentsRelations = relations(subagents, ({ one }) => ({
  project: one(projects, { fields: [subagents.projectId], references: [projects.id] }),
}));

export const threadsRelations = relations(threads, ({ many, one }) => ({
  project: one(projects, { fields: [threads.projectId], references: [projects.id] }),
  turns: many(turns),
}));

export type Workspace = typeof workspaces.$inferSelect;
export type WorkspaceMember = typeof workspaceMembers.$inferSelect;
export type WorkspaceInvite = typeof workspaceInvites.$inferSelect;
export type Project = typeof projects.$inferSelect;
export type Subagent = typeof subagents.$inferSelect;
export type Thread = typeof threads.$inferSelect;
export type Turn = typeof turns.$inferSelect;
export type Note = typeof notes.$inferSelect;
export type ResourceIndexRow = typeof resourceIndex.$inferSelect;
export type TimelineTask = typeof timelineTasks.$inferSelect;
export type ProjectTaskRow = typeof projectTasks.$inferSelect;
export type ProjectKey = typeof projectKeys.$inferSelect;
export type Preview = typeof previews.$inferSelect;
export type User = typeof users.$inferSelect;
export type Session = typeof sessions.$inferSelect;
export type DatabaseConnection = typeof databaseConnections.$inferSelect;
export type ResourceStoreRow = typeof resourceStores.$inferSelect;
export type SshHostRow = typeof sshHosts.$inferSelect;
export type RemoteChatRow = typeof remoteChats.$inferSelect;
export type KnowledgeBaseRow = typeof knowledgeBases.$inferSelect;
export type KnowledgeDocumentRow = typeof knowledgeDocuments.$inferSelect;

/**
 * What people changed in a project, newest first on its Activity page.
 *
 * Not the event log: `events` is what the agent and the runtime did, in the
 * order that rebuilds the projections, and notes or keys are deliberately not
 * in it. This is the human-readable history of who changed what -- every
 * edit, kept whether or not it is replayable -- and nothing is rebuilt from
 * it.
 *
 * Repeated saves of one thing by one person coalesce into one row while they
 * keep coming (`count` goes up, `updated_at` moves), so typing a paragraph is
 * one line rather than forty.
 */
export const auditLog = pgTable(
  "audit_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    /** Null for a change to the account rather than to one project. */
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
    /** Null when the actor's account has since been deleted. */
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    /** The browser tab it came from, to tell one person's windows apart. */
    clientId: text("client_id"),
    /** `note.update`, `file.write`, `chat.send`, ... */
    action: text("action").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id"),
    summary: text("summary").notNull(),
    details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
    count: integer("count").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("audit_log_project_idx").on(t.projectId, t.updatedAt),
    index("audit_log_user_idx").on(t.userId, t.updatedAt),
    // The activity feeds page by id, newest first.
    index("audit_log_project_id_idx").on(t.projectId, t.id),
    index("audit_log_user_id_idx").on(t.userId, t.id),
  ],
);

/** Durable project-local agent mailbox, projected from session-message events. */
export const agentMessages = pgTable("agent_messages", {
  id: uuid("id").primaryKey(),
  threadId: uuid("thread_id").notNull().references(() => threads.id, { onDelete: "cascade" }),
  fromThreadId: uuid("from_thread_id").notNull().references(() => threads.id, { onDelete: "cascade" }),
  credentialUserId: uuid("credential_user_id").references(() => users.id, { onDelete: "set null" }),
  text: text("text").notNull(),
  replyTo: uuid("reply_to"),
  depth: integer("depth").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  deliveredAt: timestamp("delivered_at", { withTimezone: true }),
}, (t) => [
  index("agent_messages_inbox_idx").on(t.threadId, t.createdAt, t.id),
  // For the cascade: without it, deleting a thread reads every message.
  index("agent_messages_from_idx").on(t.fromThreadId),
]);

/** Background ownership and terminal results survive parent turns and reconnects. */
export const agentRuns = pgTable("agent_runs", {
  id: text("id").primaryKey(),
  parentThreadId: uuid("parent_thread_id").notNull().references(() => threads.id, { onDelete: "cascade" }),
  childThreadId: uuid("child_thread_id").notNull().references(() => threads.id, { onDelete: "cascade" }),
  background: boolean("background").notNull().default(false),
  status: text("status").notNull().default("running"),
  provider: text("provider").notNull(),
  model: text("model"),
  routing: text("routing"),
  result: text("result"),
  /** Restart continues in a row (`agent.subagent_resumed`), capped as a main session's are. */
  attempts: integer("attempts").notNull().default(0),
  /** When a restart last continued it: the cap's window counts from here. */
  resumedAt: timestamp("resumed_at", { withTimezone: true }),
}, (t) => [
  index("agent_runs_parent_idx").on(t.parentThreadId),
  // For the cascade, as above.
  index("agent_runs_child_idx").on(t.childThreadId),
]);

/**
 * Runs (plan15 L1): a goal with a budget above turns, projected from the
 * `run.*` events in its owner thread's stream. At most one live run per
 * thread. `session_index` is the last session started; `session_open`
 * whether it has not ended yet, which restart recovery carries on under
 * the same index.
 */
export const runs = pgTable("runs", {
  id: uuid("id").primaryKey(),
  /** The owner thread: the session the person started the run from. */
  threadId: uuid("thread_id").notNull().references(() => threads.id, { onDelete: "cascade" }),
  projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  createdByUserId: uuid("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
  /** The person's words, unchanged. */
  goal: text("goal").notNull(),
  /** planning | running | waiting | paused | done | failed | stopped */
  status: text("status").notNull().default("planning"),
  /** question | limit | cpu | restart | budget | no_progress | needs_person, while `waiting`. */
  waitReason: text("wait_reason"),
  resumeAt: timestamp("resume_at", { withTimezone: true }),
  waitDetail: text("wait_detail"),
  budget: jsonb("budget").$type<RunBudget>().notNull(),
  spent: jsonb("spent").$type<RunSpent>().notNull().default({ seconds: 0, costUsd: 0, sessions: 0 }),
  sessionIndex: integer("session_index").notNull().default(0),
  sessionOpen: boolean("session_open").notNull().default(false),
  sessionStartedAt: timestamp("session_started_at", { withTimezone: true }),
  /** The turn the open session started with. */
  sessionTurnId: uuid("session_turn_id"),
  /** When a session last flipped a feature or changed the tree. */
  lastProgressAt: timestamp("last_progress_at", { withTimezone: true }),
  /** Sessions in a row without progress: two make the run wait `no_progress`. */
  stalledSessions: integer("stalled_sessions").notNull().default(0),
  /** The work tree's tree id at the last session's end: the no-progress guard's diff. */
  lastTree: text("last_tree"),
  lastCheckpoint: text("last_checkpoint"),
  /** compact | reset | auto */
  contextPolicy: text("context_policy").notNull().default("auto"),
  /** per_feature | end | both */
  evaluate: text("evaluate").notNull().default("end"),
  autoApprove: boolean("auto_approve").notNull().default(false),
  /** Feature-list changes waiting for the person's approval. */
  pendingProposals: jsonb("pending_proposals").$type<RunProposal[]>().notNull().default([]),
  summary: text("summary"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  /** When its hidden checkpoint refs were deleted, 30 days after it ended. */
  checkpointsPrunedAt: timestamp("checkpoints_pruned_at", { withTimezone: true }),
}, (t) => [
  index("runs_thread_idx").on(t.threadId),
  index("runs_project_idx").on(t.projectId),
  uniqueIndex("runs_live_thread_idx").on(t.threadId).where(sql`status in ('planning', 'running', 'waiting', 'paused')`),
]);

/**
 * A run's feature list (plan15 L2), the source of truth `features.json` is
 * rendered from. Only the harness and the evaluator set `passing`.
 */
export const runFeatures = pgTable("run_features", {
  runId: uuid("run_id").notNull().references(() => runs.id, { onDelete: "cascade" }),
  featureId: text("feature_id").notNull(),
  title: text("title").notNull(),
  /** ui | api | infra | docs | platform */
  category: text("category").notNull().default("platform"),
  priority: integer("priority").notNull().default(2),
  position: integer("position").notNull().default(0),
  steps: jsonb("steps").$type<string[]>().notNull().default([]),
  acceptance: jsonb("acceptance").$type<RunAcceptance>().notNull().default({ commands: [], browser: false }),
  requires: jsonb("requires").$type<string[]>().notNull().default([]),
  /** open | in_progress | submitted | passing | failing | needs_person */
  status: text("status").notNull().default("open"),
  attempts: integer("attempts").notNull().default(0),
  evidence: jsonb("evidence").$type<RunEvidence>(),
  notes: jsonb("notes").$type<RunFeatureNote[]>().notNull().default([]),
  claimCheckpoint: text("claim_checkpoint"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.runId, t.featureId] })]);

/** Reviews and councils a message asked for, projected from their events. */
export const agentDeliberations = pgTable("agent_deliberations", {
  id: uuid("id").primaryKey(),
  threadId: uuid("thread_id").notNull().references(() => threads.id, { onDelete: "cascade" }),
  projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  /** `peer_review`, `council`, or a run's `evaluation` (plan15 L5b). */
  kind: text("kind").notNull(),
  /** The answer reviewed, or the council's held turn. */
  turnId: uuid("turn_id"),
  /** running | completed | failed | cancelled */
  status: text("status").notNull().default("running"),
  directive: jsonb("directive"),
  members: jsonb("members").$type<Record<string, unknown>[]>().notNull().default([]),
  /** A review's verdicts by reviewer, or a council's positions by round and its conclusion. */
  result: jsonb("result").$type<Record<string, unknown>>().notNull().default({}),
  costUsd: doublePrecision("cost_usd").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
}, (t) => [
  index("agent_deliberations_thread_idx").on(t.threadId, t.createdAt),
  index("agent_deliberations_project_idx").on(t.projectId),
  index("agent_deliberations_running_idx").on(t.status).where(sql`status = 'running'`),
]);

/**
 * Each project's code index (plan7 §3): its main checkout, indexed by
 * codebase-memory-mcp under `cbm_name` (always `ucch_<projectId>`). Session
 * worktrees are never indexed; a session gets this index plus the files it
 * changed.
 *
 * `state` is `CodeIndexState`. `last_error` keeps CBM's error as it came,
 * e.g. its `resource_limit_exceeded` object.
 */
export const codeIndexProjects = pgTable("code_index_projects", {
  projectId: uuid("project_id")
    .primaryKey()
    .references(() => projects.id, { onDelete: "cascade" }),
  cbmName: text("cbm_name").notNull(),
  rootPath: text("root_path").notNull(),
  state: text("state").notNull().default("none"),
  indexedSha: text("indexed_sha"),
  indexedAt: timestamp("indexed_at", { withTimezone: true }),
  nodes: integer("nodes"),
  edges: integer("edges"),
  sizeBytes: bigint("size_bytes", { mode: "number" }),
  lastError: jsonb("last_error"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * A project workspace's cross-project linking (plan7 §3): the last
 * `cross-repo-intelligence` run over its projects. `cross_state` is
 * `CodeIndexCrossState`; `cross_outcome` is CBM's summary of the run.
 */
export const codeIndexWorkspaces = pgTable("code_index_workspaces", {
  workspaceId: uuid("workspace_id")
    .primaryKey()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  crossState: text("cross_state").notNull().default("never"),
  crossRanAt: timestamp("cross_ran_at", { withTimezone: true }),
  crossEdges: integer("cross_edges"),
  crossOutcome: jsonb("cross_outcome"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// -- UCCH Nodes (plan10) -------------------------------------------------------

/**
 * A machine that holds workspaces: a headless node that dialled in, or
 * `local`, main itself. A node proves who it is with the Ed25519 key it made
 * on first boot; only the public half is here.
 */
export const nodes = pgTable(
  "nodes",
  {
    /** `local`, or a uuid for a headless node. */
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    hostname: text("hostname"),
    /** `linux`, `windows` or `darwin`. */
    os: text("os"),
    arch: text("arch"),
    /** base64 raw Ed25519 public key; null for `local`. */
    publicKey: text("public_key").unique(),
    /** `pending`, `active`, `draining`, `disabled` or `revoked`. */
    status: text("status").notNull().default("active"),
    /** `always_on` or `intermittent`. */
    availability: text("availability").notNull().default("always_on"),
    labels: jsonb("labels").$type<string[]>().notNull().default([]),
    version: text("version"),
    capabilities: jsonb("capabilities").$type<string[]>().notNull().default([]),
    /** The last heartbeat's `NodeCapacity`, written at most once a minute. */
    capacity: jsonb("capacity"),
    /** Where other nodes can reach this one directly for replication; null: through main. */
    directUrl: text("direct_url"),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    /**
     * `server` (a headless node an admin added, or `local`) or `personal`
     * (a UCCH Native desktop signed in by one person, plan14 §1). A personal
     * node is always `intermittent` and is never chosen to hold a workspace
     * or its second copy.
     */
    kind: text("kind").notNull().default("server"),
    /** A personal node's owner; deleting the account deletes the node. Null for servers. */
    ownerUserId: uuid("owner_user_id").references(() => users.id, { onDelete: "cascade" }),
    /** What a personal node said it is when it signed in ("Arch Linux · thinkpad"); `name` is what its owner calls it. */
    deviceLabel: text("device_label"),
    /** The node-link protocol its last hello spoke (`NODE_PROTOCOL`). */
    protocol: integer("protocol"),
    /** A desktop's app layer (the bundle sha or `0.<run>.0`) and Electron shell versions, from its hello. */
    appVersion: text("app_version"),
    shellVersion: text("shell_version"),
    /** New native projects on this device allow control from the web (plan14 D8). */
    remoteControlDefault: boolean("remote_control_default").notNull().default(false),
    /** `prefer`, `normal`, `less` or `manual`: how an automatic choice of server counts it (plan17 D7). */
    placementWeight: text("placement_weight").notNull().default("normal"),
    /** What a person's own computer has that a task may need: its system, its graphics card. */
    abilities: jsonb("abilities").$type<string[]>().notNull().default([]),
    /** The harnesses signed in on a person's own computer, with their models: the choices of a new session there. */
    harnesses: jsonb("harnesses").$type<{ provider: string; models: { id: string; name: string }[] }[]>().notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("nodes_status_idx").on(t.status),
    // Account → Devices: one person's devices.
    index("nodes_owner_idx").on(t.ownerUserId).where(sql`${t.ownerUserId} is not null`),
  ],
);

/**
 * Which personal device holds a clone of which `sync` project (plan14 §2).
 * The project stays `sync` while any row is left.
 */
export const projectDevices = pgTable(
  "project_devices",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    nodeId: text("node_id")
      .notNull()
      .references(() => nodes.id, { onDelete: "cascade" }),
    /** Where the clone lives on the device, in the device's own path syntax. */
    localPath: text("local_path").notNull(),
    /** `cloning`, `in_sync`, `behind`, `offline`, `conflict` or `detached`. */
    state: text("state").notNull().default("cloning"),
    /** The last project version the device synced to. */
    lastVersion: bigint("last_version", { mode: "number" }).notNull().default(0),
    /** On Windows, run this project's terminals and agents through WSL2 (plan14 §5). */
    wsl: boolean("wsl").notNull().default(false),
    wslDistro: text("wsl_distro"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.nodeId] }), index("project_devices_node_idx").on(t.nodeId)],
);

/**
 * The version vector of each file of a `sync` project (plan14 §3): which
 * place changed it how many times, `{ [nodeId]: counter }` with main as
 * `local`. Two vectors neither of which dominates are a conflict.
 * A deleted file keeps its row (`deleted`), so a stale device cannot bring
 * it back.
 */
export const projectFileVersions = pgTable(
  "project_file_versions",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** Project-relative, `/`-separated. */
    path: text("path").notNull(),
    vector: jsonb("vector").$type<Record<string, number>>().notNull().default({}),
    /** The content's sha256 (hex); empty for a deleted file. */
    sha256: text("sha256").notNull().default(""),
    size: bigint("size", { mode: "number" }).notNull().default(0),
    /** The writer's mtime (ms), carried so a pull keeps it. */
    mtime: bigint("mtime", { mode: "number" }),
    deleted: boolean("deleted").notNull().default(false),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.path] }),
    // A device's pull: what changed in a project since it last looked.
    index("project_file_versions_updated_idx").on(t.projectId, t.updatedAt),
  ],
);

/**
 * Files a Sync project kept from both sides of a concurrent edit (plan14 §3):
 * main's content stayed at `path`, the other side's was saved at
 * `conflict_path` (`.ucch-conflicts/<time>/<path>`). Listed in the project
 * header and the Placement view until resolved (keep mine, keep theirs,
 * discard).
 */
export const syncConflicts = pgTable(
  "sync_conflicts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    conflictPath: text("conflict_path").notNull(),
    /** Whose copy lost: a device's node id, or `local` for main. No foreign key, so the record outlives the device. */
    nodeId: text("node_id").notNull(),
    sha256: text("sha256").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    /** `mine`, `theirs` or `discard`. */
    resolution: text("resolution"),
  },
  (t) => [
    uniqueIndex("sync_conflicts_copy_idx").on(t.projectId, t.conflictPath),
    index("sync_conflicts_open_idx").on(t.projectId).where(sql`${t.resolvedAt} is null`),
  ],
);

/**
 * Events a device uploaded from its outbox (plan14 §3), keyed by
 * `(origin_node_id, local_seq)` so a re-upload gets the seq it got the first
 * time. `branch_turn_id` is set for events filed as a branch turn ("ran
 * offline on <device>") because the device no longer held the lease.
 */
export const syncEventUploads = pgTable(
  "sync_event_uploads",
  {
    originNodeId: text("origin_node_id").notNull(),
    localSeq: bigint("local_seq", { mode: "number" }).notNull(),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => threads.id, { onDelete: "cascade" }),
    /** The seq main gave it; null only between the claim and the append in one upload. */
    seq: integer("seq"),
    epoch: integer("epoch").notNull(),
    branchTurnId: text("branch_turn_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.originNodeId, t.localSeq] }), index("sync_event_uploads_thread_idx").on(t.threadId, t.seq)],
);

/**
 * Usage a UCCH Native device recorded for its Native projects (plan14 §4),
 * uploaded as daily roll-ups over the node link. One row per device, day,
 * model and project key; a re-upload replaces the row, so uploading the same
 * roll-up twice counts it once. `project_key` is a hash of the project
 * unless the owner allowed names (`project_name`).
 */
export const deviceUsageDays = pgTable(
  "device_usage_days",
  {
    nodeId: text("node_id")
      .notNull()
      .references(() => nodes.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The UTC calendar day. */
    day: date("day", { mode: "string" }).notNull(),
    model: text("model").notNull(),
    projectKey: text("project_key").notNull(),
    projectName: text("project_name"),
    requests: integer("requests").notNull().default(0),
    inputTokens: doublePrecision("input_tokens").notNull().default(0),
    outputTokens: doublePrecision("output_tokens").notNull().default(0),
    cacheReadTokens: doublePrecision("cache_read_tokens").notNull().default(0),
    cacheWriteTokens: doublePrecision("cache_write_tokens").notNull().default(0),
    costUsd: doublePrecision("cost_usd").notNull().default(0),
    timeSpentMs: doublePrecision("time_spent_ms").notNull().default(0),
    sessions: integer("sessions").notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.nodeId, t.day, t.model, t.projectKey] }), index("device_usage_days_user_day_idx").on(t.userId, t.day)],
);

/**
 * What main knows of a Native project (plan14 §2, §4): its id on the device,
 * its name and whether it may be driven from the web. No code, no threads.
 */
export const nativeProjectStubs = pgTable(
  "native_project_stubs",
  {
    nodeId: text("node_id")
      .notNull()
      .references(() => nodes.id, { onDelete: "cascade" }),
    /** The project's id in the device's own database. */
    projectId: uuid("project_id").notNull(),
    name: text("name").notNull(),
    remoteControl: boolean("remote_control").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.nodeId, t.projectId] })],
);

/** A one-time token that lets one machine join as a node. Only its hash is kept. */
export const nodeJoinTokens = pgTable(
  "node_join_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tokenHash: text("token_hash").notNull().unique(),
    name: text("name").notNull(),
    availability: text("availability").notNull().default("always_on"),
    labels: jsonb("labels").$type<string[]>().notNull().default([]),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    nodeId: text("node_id").references(() => nodes.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("node_join_tokens_expires_idx").on(t.expiresAt)],
);

/** Each copy of a workspace: one primary, and with redundancy one secondary. */
export const workspaceReplicas = pgTable(
  "workspace_replicas",
  {
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    nodeId: text("node_id")
      .notNull()
      .references(() => nodes.id, { onDelete: "cascade" }),
    /** `primary` or `secondary`. */
    role: text("role").notNull(),
    /** `syncing`, `in_sync`, `stale` or `failed`. */
    state: text("state").notNull().default("syncing"),
    /** The last primary journal entry this copy has applied. */
    journalSeq: bigint("journal_seq", { mode: "number" }).notNull().default(0),
    lagBytes: bigint("lag_bytes", { mode: "number" }).notNull().default(0),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    error: text("error"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.nodeId] }), index("workspace_replicas_node_idx").on(t.nodeId)],
);

/**
 * Copies left on a server a project moved off, deleted after a day. The
 * rows outlive the project: its old files still have to go.
 */
export const placementCleanups = pgTable(
  "placement_cleanups",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The placement key the files were written under: a project's or session's id, or `repo-<project>` for commits kept there. */
    scope: text("scope").notNull(),
    nodeId: text("node_id")
      .notNull()
      .references(() => nodes.id, { onDelete: "cascade" }),
    roots: jsonb("roots").$type<string[]>().notNull(),
    deleteAfter: timestamp("delete_after", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("placement_cleanups_due_idx").on(t.deleteAfter)],
);

/** A `.ucchws` backup of a workspace: settings and resources, no code (plan10 H). */
export const workspaceBackups = pgTable(
  "workspace_backups",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").references(() => workspaces.id, { onDelete: "set null" }),
    /** Kept so a backup of a deleted workspace still says what it was. */
    workspaceName: text("workspace_name").notNull(),
    sourceNodeId: text("source_node_id"),
    /** `main`, `node:<id>` or `store:<resourceStoreId>`. */
    target: text("target").notNull(),
    path: text("path").notNull(),
    size: bigint("size", { mode: "number" }).notNull().default(0),
    sha256: text("sha256").notNull().default(""),
    formatVersion: integer("format_version").notNull().default(1),
    encrypted: boolean("encrypted").notNull().default(false),
    /** `manual`, `schedule` or `pre_move`. */
    trigger: text("trigger").notNull().default("manual"),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
  },
  (t) => [index("workspace_backups_workspace_idx").on(t.workspaceId, t.createdAt)],
);

/**
 * The version of each CLI login folder main holds (plan10 E). Nodes cache a
 * version and fetch a newer one when theirs is behind; the refresh lease lets
 * one node at a time run with a token about to expire.
 */
export const credentialSync = pgTable(
  "credential_sync",
  {
    subject: text("subject").notNull(),
    provider: text("provider").notNull(),
    dirName: text("dir_name").notNull(),
    version: bigint("version", { mode: "number" }).notNull().default(1),
    contentSha256: text("content_sha256").notNull().default(""),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    leaseNodeId: text("lease_node_id"),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.subject, t.provider, t.dirName] })],
);

/** Which version of a login folder each node has cached. */
export const nodeCredentialCache = pgTable(
  "node_credential_cache",
  {
    nodeId: text("node_id")
      .notNull()
      .references(() => nodes.id, { onDelete: "cascade" }),
    subject: text("subject").notNull(),
    provider: text("provider").notNull(),
    dirName: text("dir_name").notNull(),
    version: bigint("version", { mode: "number" }).notNull(),
    syncedAt: timestamp("synced_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.nodeId, t.subject, t.provider, t.dirName] })],
);

/**
 * Tool output kept out of the model's context (plan12 Phase 1): a result
 * over `CAPTURE_THRESHOLD_BYTES` is stored here whole, the model sees its
 * head, tail and this row's id (`out_…`), and `output_search` /
 * `output_read` get the rest back. Scoped to its thread and deleted with it.
 */
export const toolOutputs = pgTable(
  "tool_outputs",
  {
    /** The handle the model sees: `out_` and ten base32 characters. */
    id: text("id").primaryKey(),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => threads.id, { onDelete: "cascade" }),
    turnId: uuid("turn_id").references(() => turns.id, { onDelete: "set null" }),
    tool: text("tool").notNull(),
    /** The command, URL or path the output came from. */
    title: text("title").notNull().default(""),
    bytes: integer("bytes").notNull(),
    lines: integer("lines").notNull(),
    storedBytes: integer("stored_bytes").notNull(),
    /** Over `OUTPUT_MAX_STORED_BYTES`: only the first part is stored. */
    truncated: boolean("truncated").notNull().default(false),
    /**
     * How the command ended, where the harness ran it itself (a run
     * evaluator's `run_evidence_command`, plan15 L5b): a pass verdict may cite
     * only outputs that exited 0. Null where the exit is not known.
     */
    exitCode: integer("exit_code"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("tool_outputs_thread_idx").on(t.threadId, t.createdAt),
    // Deleting a chat deletes its turns, and each one looks here for its outputs.
    index("tool_outputs_turn_idx").on(t.turnId),
  ],
);

/**
 * A stored output in pieces of at most 16 KB, cut at line boundaries: a
 * `tsvector` must stay under 1 MB with positions under 16,384, and
 * `ts_headline` is run on the few top pieces only.
 */
export const toolOutputChunks = pgTable(
  "tool_output_chunks",
  {
    outputId: text("output_id")
      .notNull()
      .references(() => toolOutputs.id, { onDelete: "cascade" }),
    ord: integer("ord").notNull(),
    /** The 1-based line the piece starts on. */
    firstLine: integer("first_line").notNull(),
    body: text("body").notNull(),
    // 'simple', not 'english': output is code, paths and logs, where stemming hurts.
    tsv: tsvector("tsv").generatedAlwaysAs(sql`to_tsvector('simple', "body")`),
  },
  (t) => [
    primaryKey({ columns: [t.outputId, t.ord] }),
    index("tool_output_chunks_tsv_idx").using("gin", t.tsv),
    index("tool_output_chunks_trgm_idx").using("gin", sql`${t.body} gin_trgm_ops`),
  ],
);

/**
 * Work asked of, or for, another UCCH (plan17 D6): one row on each side with
 * the same id. It outlives the chat: deleting a session empties its columns
 * here, so a stop can still reach the host.
 */
export const delegations = pgTable(
  "delegations",
  {
    /** Made by the asking side. */
    id: uuid("id").notNull(),
    /** `origin`: this side asked. `host`: this side runs it. */
    role: text("role").notNull(),
    /** `task` | `session` | `move` (`DelegationKind`). */
    kind: text("kind").notNull(),
    /** The subagent's run at the origin, whose card shows it. */
    agentRunId: text("agent_run_id").references(() => agentRuns.id, { onDelete: "set null" }),
    /** The origin's mirror of the session, or the session itself at the host. */
    threadId: uuid("thread_id").references(() => threads.id, { onDelete: "set null" }),
    /** The project it is about on this side. */
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "set null" }),
    /** Whose work it is: on main, the owner of the device at the other end. */
    ownerUserId: uuid("owner_user_id").references(() => users.id, { onDelete: "cascade" }),
    /** The device at the other end; null on a device, whose other end is main. Not a reference: a removed device is an answer, not a cascade. */
    peerNodeId: text("peer_node_id"),
    peerName: text("peer_name"),
    remoteThreadId: text("remote_thread_id"),
    remoteHash: text("remote_hash"),
    /** `DelegationState`. */
    state: text("state").notNull(),
    /** `DelegationAccess`: what the origin asked for, and at the host, what is used. */
    access: text("access").notNull(),
    title: text("title").notNull().default(""),
    baseSha: text("base_sha"),
    resultSha: text("result_sha"),
    /** The last of the host's events the origin has stored. */
    cursor: integer("cursor").notNull().default(-1),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    deadlineAt: timestamp("deadline_at", { withTimezone: true }),
    /** `DelegationReason`, with `error` in words. */
    reason: text("reason"),
    error: text("error"),
    /** What each side needs to go on after a restart; shaped by `apps/server/src/delegation/store.ts`. */
    data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
    /** The origin said it has the result. */
    ackedAt: timestamp("acked_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.id, t.role] }),
    index("delegations_thread_idx").on(t.threadId),
    index("delegations_run_idx").on(t.agentRunId),
    index("delegations_project_idx").on(t.projectId),
    index("delegations_open_idx").on(t.role, t.state),
  ],
);

/**
 * What a computer's owner lets the cloud have done there (plan17 D5). The
 * rows on the computer decide; main's are a copy it publishes, to show.
 */
export const delegationGrants = pgTable(
  "delegation_grants",
  {
    id: uuid("id").notNull().primaryKey().defaultRandom(),
    /** The computer; `local` in its own database. */
    nodeId: text("node_id").notNull(),
    ownerUserId: uuid("owner_user_id").references(() => users.id, { onDelete: "cascade" }),
    /** One project on the computer; null for all of them. On main it names nothing, so `projectName` shows it. */
    projectId: uuid("project_id"),
    projectName: text("project_name"),
    /** `DelegationAccess`: the most a task may do. */
    access: text("access").notNull().default("strict"),
    askEachTime: boolean("ask_each_time").notNull().default(true),
    /** Permission requests may be answered from the web too. */
    remoteApproval: boolean("remote_approval").notNull().default(false),
    maxConcurrent: integer("max_concurrent").notNull().default(1),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("delegation_grants_node_idx").on(t.nodeId)],
);

/**
 * An agent's uses of the project's environment variables that a person is
 * asked about (`apps/server/src/env-use.ts`). `spec` is the exact request
 * or command, with `@{ENV-NAME}` where a value goes: no value and no
 * project key is ever kept here.
 */
export const envUseRequests = pgTable(
  "env_use_requests",
  {
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    threadId: uuid("thread_id").notNull().references(() => threads.id, { onDelete: "cascade" }),
    turnId: uuid("turn_id"),
    /** `EnvUseSpec`. */
    spec: jsonb("spec").$type<Record<string, unknown>>().notNull(),
    /** sha256 of `spec` and the variables' ids: the same use asked again finds its open request. */
    fingerprint: text("fingerprint").notNull(),
    variables: jsonb("variables").$type<{ id: string; name: string }[]>().notNull(),
    /** `pending`, `approved` (not used yet), `used`, `denied` or `cancelled`. */
    status: text("status").notNull().default("pending"),
    answeredByUserId: uuid("answered_by_user_id").references(() => users.id, { onDelete: "set null" }),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("env_use_requests_thread_idx").on(t.threadId, t.status), index("env_use_requests_project_idx").on(t.projectId, t.status)],
);

/**
 * A session's task queue (`apps/server/src/session-queue.ts`), kept so that
 * a restart carries it on. One per session: a new queue replaces the last.
 */
export const sessionQueues = pgTable("session_queues", {
  threadId: uuid("thread_id").primaryKey().references(() => threads.id, { onDelete: "cascade" }),
  /** `running`, `stopping`, `stopped`, `done` or `failed`. */
  status: text("status").notNull(),
  /** `QueueItem[]`, in order. */
  items: jsonb("items").$type<Record<string, unknown>[]>().notNull(),
  /** What each task is sent as, by task id; null once the queue has ended. */
  messages: jsonb("messages").$type<Record<string, { text: string; images?: MessageImage[] }>>(),
  /** `QueueAgent`: the harness, model and effort. */
  agent: jsonb("agent").$type<Record<string, unknown>>().notNull(),
  startedByUserId: uuid("started_by_user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  /** Tasks that failed in a row, up to now. */
  failures: integer("failures").notNull().default(0),
  /** The session's last event before the running task's message went; null when it was not tried yet. */
  sentAfter: integer("sent_after"),
  /** Why it stopped before its end, when nobody asked it to. */
  reason: text("reason"),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
  endedAt: timestamp("ended_at", { withTimezone: true }),
});
