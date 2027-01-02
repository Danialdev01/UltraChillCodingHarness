/**
 * `@ucch/protocol/plain`: the constants and helpers the browser uses, with
 * no zod in them.
 *
 * The barrel builds every schema when it loads, so a page that wanted one
 * label carried all of zod. Code shipped to the browser imports values from
 * here and types from the barrel (`import type`); the zod modules take what
 * they share with it from here, so the two cannot drift. Types are imported
 * as types only, which leaves nothing of those modules at runtime.
 */

export * from "./tokens.js";
export * from "./paths.js";
export * from "./session-branches.js";
export * from "./media.js";
export * from "./generation.js";
export * from "./avatar.js";
export * from "./hostname.js";
export * from "./server-address.js";
export * from "./notes.js";
export * from "./knowledge-limits.js";
export * from "./note-text.js";
export * from "./note-links.js";
export * from "./note-query.js";
export * from "./tasks.js";
export * from "./keys.js";
export * from "./env-ref.js";
export * from "./text-replacement.js";
export * from "./stop-reasons.js";
export * from "./project-command-limits.js";
export * from "./effort.js";
export * from "./runtime-names.js";
export * from "./usage-ranges.js";
export * from "./usage-history.js";
export * from "./usage-context.js";
export * from "./frameworks.js";
export * from "./model-routing.js";
export * from "./agent-directives.js";
export * from "./model-profiles.js";
export * from "./subagent-routing.js";
export * from "./tool-output.js";
export * from "./skills.js";

/** The most the per-project terminal setting (`WorkspaceAgentSettings.terminals`) may be set to. */
export const MAX_TERMINALS_PER_PROJECT = 50;

/** The most the tabs-per-session setting (`WorkspaceAgentSettings.browser`) may be set to. */
export const MAX_BROWSER_TABS_PER_SESSION = 20;
export * from "./widgets.js";
export * from "./docker.js";
export * from "./design.js";
export * from "./git-providers.js";
export * from "./context-budget.js";
export * from "./attachments.js";
export * from "./settled-sessions.js";
export * from "./project-board.js";
export * from "./orchestrator.js";

/** In place of a server's id or name: the one with the most room (plan17 D7). */
export const AUTO_SERVER = "auto";

// --- Projects ----------------------------------------------------------------

/** What a project can be for; `ProjectMode` is the schema. */
export const PROJECT_MODES = ["research", "development", "creative_design"] as const;
type ProjectMode = (typeof PROJECT_MODES)[number];

export const PROJECT_MODE_LABELS: Record<ProjectMode, string> = {
  research: "Research",
  development: "Development",
  creative_design: "Creative design",
};

// --- The socket --------------------------------------------------------------

/** The most a `terminal_input` frame carries; a longer paste is sent in pieces. */
export const TERMINAL_INPUT_MAX = 64 * 1024;

/**
 * A thread's newest durable events: what the server replays when a thread
 * is subscribed to, and what the browser keeps of one. One number, so the
 * browser never keeps less than it was sent.
 */
export const THREAD_WINDOW = 1000;

/** In the socket URL's `caps`: this client reads `replay` frames. */
export const REPLAY_CAP = "replay1";

/**
 * In `caps`, with `REPLAY_CAP`: this client takes a long thread's newest
 * turns first, and the rest after the subscription is answered.
 */
export const REPLAY_TAIL_CAP = "replaytail1";

/** How many of a thread's newest turns come before the subscription is answered. */
export const REPLAY_TAIL_TURNS = 3;

// --- Databases ---------------------------------------------------------------

/** The servers a connection can be to; `DatabaseEngine` is the schema. */
export const DATABASE_ENGINES = ["mysql", "postgresql"] as const;
type DatabaseEngine = (typeof DATABASE_ENGINES)[number];

export const DEFAULT_DB_PORTS: Record<DatabaseEngine, number> = {
  mysql: 3306,
  postgresql: 5432,
};

export const DATABASE_ENGINE_LABELS: Record<DatabaseEngine, string> = {
  mysql: "MySQL",
  postgresql: "PostgreSQL",
};

/**
 * The name of a development database a project asks the harness to create;
 * `DevDatabaseName` is the schema.
 *
 * Narrower than either engine allows, on purpose: lower-case, starting with a
 * letter, letters/digits/underscores only. It is the same identifier on MySQL
 * and PostgreSQL without quoting, and it is safe in a URL and a `.env` file.
 */
export const DEV_DATABASE_NAME = /^[a-z][a-z0-9_]{0,62}$/;

/** Turns a project name into a database name a person would probably pick. */
export function suggestDevDatabaseName(projectName: string): string {
  const cleaned = projectName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^[^a-z]+/, "")
    .replace(/_+$/, "")
    .slice(0, 63);
  return cleaned;
}

export const ROW_PAGE_SIZES = [25, 50, 100, 250, 500] as const;

// The data grid and the database tools; `database-tools.ts` says what each is for.
export const FILTER_OPS = [
  "contains", "not_contains", "is", "is_not", "any_of", "starts_with", "ends_with",
  "gt", "lt", "gte", "lte", "between", "empty", "not_empty", "is_null", "not_null",
] as const;
/** The longest `query` parameter a grid sends; a URL longer than this is cut by proxies. */
export const GRID_QUERY_MAX = 6000;
export const TOTAL_FNS = ["count", "distinct", "sum", "avg", "min", "max"] as const;
export const BATCH_ROWS_MAX = 1000;
/** Functions an insert may wrap a value in; each engine knows some of them. */
export const INSERT_FUNCTIONS = {
  mysql: ["NOW", "CURDATE", "CURTIME", "UTC_TIMESTAMP", "UNIX_TIMESTAMP", "UUID", "MD5", "SHA1", "SHA2", "UPPER", "LOWER", "TRIM", "HEX", "UNHEX", "TO_BASE64", "FROM_BASE64", "INET_ATON", "INET_NTOA"],
  postgresql: ["NOW", "CURRENT_DATE", "CURRENT_TIME", "GEN_RANDOM_UUID", "MD5", "UPPER", "LOWER", "TRIM"],
} as const;
/** Those that take no argument. */
export const NULLARY_FUNCTIONS: readonly string[] = ["NOW", "CURDATE", "CURTIME", "UTC_TIMESTAMP", "UNIX_TIMESTAMP", "UUID", "CURRENT_DATE", "CURRENT_TIME", "GEN_RANDOM_UUID"];
export const SEARCH_MODES = ["phrase", "any", "all", "exact"] as const;
export const DB_OBJECTS = ["trigger", "procedure", "function", "event"] as const;
export const MAINTENANCE = {
  mysql: ["analyze", "check", "optimize", "repair"],
  postgresql: ["analyze", "vacuum", "vacuum_full", "reindex"],
} as const;
export const FK_RULES = ["NO ACTION", "RESTRICT", "CASCADE", "SET NULL", "SET DEFAULT"] as const;

export const MYSQL_PRIVILEGES = [
  "SELECT", "INSERT", "UPDATE", "DELETE", "CREATE", "DROP", "ALTER", "INDEX", "REFERENCES",
  "CREATE VIEW", "SHOW VIEW", "TRIGGER", "EXECUTE", "EVENT", "CREATE ROUTINE", "ALTER ROUTINE",
  "LOCK TABLES", "CREATE TEMPORARY TABLES", "ALL",
] as const;
export const PG_PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER", "ALL"] as const;

/** What an account may be given over the whole server: privileges on MySQL, role attributes on PostgreSQL. */
export const SERVER_PRIVILEGES = {
  mysql: [...MYSQL_PRIVILEGES, "CREATE USER", "PROCESS", "RELOAD", "FILE", "SHUTDOWN", "SUPER", "SHOW DATABASES", "REPLICATION CLIENT", "REPLICATION SLAVE"],
  postgresql: ["SUPERUSER", "CREATEDB", "CREATEROLE", "REPLICATION"],
} as const;

export function privilegesFor(engine: DatabaseEngine): readonly string[] {
  return engine === "mysql" ? MYSQL_PRIVILEGES : PG_PRIVILEGES;
}

// --- Workspace roles ---------------------------------------------------------

/** Who a person can be in a workspace; `WorkspaceRole` is the schema, and says what each is. */
export const WORKSPACE_ROLES = ["owner", "admin", "member", "viewer"] as const;

export const WORKSPACE_PERMISSIONS = [
  "workspace.view",
  "workspace.manage",
  "workspace.delete",
  "members.manage",
  "credentials.manage",
  "project.create",
  "project.write",
  "session.create",
] as const;

type WorkspaceRole = (typeof WORKSPACE_ROLES)[number];
type WorkspacePermission = (typeof WORKSPACE_PERMISSIONS)[number];

export interface Membership {
  role: WorkspaceRole;
  /** Null follows the role's default. */
  canCreateProject: boolean | null;
  canCreateSession: boolean | null;
}

const ALL: readonly WorkspacePermission[] = WORKSPACE_PERMISSIONS;

export const ROLE_PERMISSIONS: Record<WorkspaceRole, readonly WorkspacePermission[]> = {
  owner: ALL,
  admin: ALL.filter((p) => p !== "workspace.delete"),
  member: ["workspace.view", "project.create", "project.write", "session.create"],
  viewer: ["workspace.view"],
};

export function can(membership: Membership | null | undefined, permission: WorkspacePermission) {
  if (!membership) return false;
  // The owner's overrides are ignored so the owner can never lock themselves out.
  if (membership.role !== "owner") {
    if (permission === "project.create" && membership.canCreateProject !== null) {
      return membership.canCreateProject;
    }
    if (permission === "session.create" && membership.canCreateSession !== null) {
      return membership.canCreateSession;
    }
  }
  return ROLE_PERMISSIONS[membership.role].includes(permission);
}

export function permissionsOf(membership: Membership | null | undefined): WorkspacePermission[] {
  return ALL.filter((p) => can(membership, p));
}

/**
 * Whether `actor` may change or remove `target`'s membership. Nobody touches
 * the owner; an admin manages members and viewers but not other admins.
 */
export function canManageMember(actor: Membership | null | undefined, target: Membership) {
  if (!can(actor, "members.manage") || !actor) return false;
  if (target.role === "owner") return false;
  if (actor.role === "owner") return true;
  return target.role !== "admin";
}

/** The role an actor may hand out: an admin cannot mint other admins. */
export function canAssignRole(actor: Membership | null | undefined, role: WorkspaceRole) {
  if (!actor || !can(actor, "members.manage") || role === "owner") return false;
  return actor.role === "owner" || role !== "admin";
}

// --- Account access ----------------------------------------------------------

/**
 * The parts of a workspace a server admin can close off per account
 * (Settings -> Admin -> Users), across every workspace the account is in:
 * the Terminal section's SSH servers and their credentials, saved database
 * connections, the knowledge base (shared notes and document bases), and
 * resource files.
 */
export const ACCOUNT_AREAS = ["terminal", "database", "knowledge", "resources"] as const;
export type AccountArea = (typeof ACCOUNT_AREAS)[number];

/**
 * How far an account reaches into an area. `full` leaves the workspace role
 * to decide; `view` caps it at reading; `none` hides the area. A cap, never
 * a grant: a viewer with `full` is still a viewer.
 */
export const ACCOUNT_AREA_LEVELS = ["none", "view", "full"] as const;
export type AccountAreaLevel = (typeof ACCOUNT_AREA_LEVELS)[number];

export interface AccountAccess {
  terminal: AccountAreaLevel;
  database: AccountAreaLevel;
  knowledge: AccountAreaLevel;
  resources: AccountAreaLevel;
  /**
   * Starting a session and sending messages in one: an account that may not
   * talk to the agent has no use for a new session, and one that may start
   * sessions but not write in them would make empty ones.
   */
  chat: boolean;
}

export const FULL_ACCOUNT_ACCESS: AccountAccess = {
  terminal: "full",
  database: "full",
  knowledge: "full",
  resources: "full",
  chat: true,
};

/**
 * Reads `users.access` as stored: a partial object, where anything missing
 * or unrecognised is `full`, so an account nobody restricted -- and every
 * account from before access existed -- keeps everything.
 */
export function normalizeAccountAccess(raw: unknown): AccountAccess {
  const source = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const level = (value: unknown): AccountAreaLevel =>
    (ACCOUNT_AREA_LEVELS as readonly unknown[]).includes(value) ? (value as AccountAreaLevel) : "full";
  return {
    terminal: level(source.terminal),
    database: level(source.database),
    knowledge: level(source.knowledge),
    resources: level(source.resources),
    chat: source.chat !== false,
  };
}

/** Whether an area's level lets an account read (`view`) or also change (`full`). */
export function accountAreaAllows(access: AccountAccess, area: AccountArea, need: "view" | "full"): boolean {
  const level = access[area];
  if (level === "full") return true;
  return level === "view" && need === "view";
}

// --- Resources (see resources.ts) ---

/** The id of the store every workspace has: its own disk storage on the server. */
export const WORKSPACE_STORE_ID = "workspace";

/**
 * A key a person may name: relative, `/`-separated, no empty, `.` or `..`
 * segments, no NUL or backslash. "" is the store's root and is only valid
 * where a folder is meant.
 */
export function normalizeResourceKey(key: string): string | null {
  if (key.includes("\0") || key.includes("\\")) return null;
  const trimmed = key.replace(/^\/+|\/+$/g, "");
  if (trimmed === "") return "";
  const parts = trimmed.split("/");
  if (parts.some((p) => p === "" || p === "." || p === ".." || p.length > 255)) return null;
  if (trimmed.length > 1024) return null;
  return parts.join("/");
}

/** The drag data type a resource row sets; the chat and the file tree accept it. */
export const RESOURCE_DRAG_TYPE = "application/x-ucch-resource";
export * from "./plan-mode.js";
export * from "./harness-instructions.js";
export * from "./ssh-paths.js";
export * from "./effort-routing.js";
export * from "./failure.js";
export * from "./delegation-plain.js";
export * from "./repo-key.js";
