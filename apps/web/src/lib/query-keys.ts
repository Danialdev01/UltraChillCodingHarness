/**
 * Every client-cache key, in one place.
 *
 * Hooks read with these and the realtime bridge (`realtime-cache.ts`)
 * invalidates with them, so an event and the view it should refresh can
 * never disagree about a key's spelling. Each family starts with its domain,
 * so `invalidateQueries({ queryKey: qk.tasks.all })` reaches every list of
 * tasks however it was filtered.
 */
export const qk = {
  /** The model catalogue and the harness cards, as every picker reads them. */
  models: ["models"] as const,
  providers: ["providers"] as const,
  /** The account's "New branch for every session" (Settings → Preferences). */
  sessionBranches: ["session-branches"] as const,
  bootstrap: (ws?: string | null) => ["bootstrap", ws ?? null] as const,
  workspaces: { all: ["workspaces"] as const },
  /** The server's integrations (Admin → Integrations): the draw.io server. */
  serverIntegrations: ["server-integrations"] as const,
  /** Where people open the server (Admin → Integrations). */
  serverAddress: ["server-address"] as const,
  projects: {
    all: ["projects"] as const,
    list: (workspaceId: string) => ["projects", "list", workspaceId] as const,
    /** The Projects page's cards. */
    board: (workspaceId: string) => ["projects", "board", workspaceId] as const,
  },
  /** One project as its pages show it (`lib/queries/project.ts`); `qk.project.all` reaches every one. */
  project: Object.assign((projectHash: string) => ["project", projectHash] as const, { all: ["project"] as const }),
  connections: {
    all: ["connections"] as const,
    list: (workspaceId: string) => ["connections", "list", workspaceId] as const,
  },
  /** The Terminal section: a workspace's SSH hosts, and each host's folders. */
  sshHosts: {
    all: ["ssh-hosts"] as const,
    list: (workspaceId: string) => ["ssh-hosts", "list", workspaceId] as const,
    folder: (hostId: string, path: string) => ["ssh-hosts", "folder", hostId, path] as const,
    host: (hostId: string) => ["ssh-hosts", "folder", hostId] as const,
  },
  database: {
    all: ["database"] as const,
    overview: (connectionId: string) => ["database", "overview", connectionId] as const,
    tables: (connectionId: string, db: string) => ["database", "tables", connectionId, db] as const,
  },
  sessions: {
    all: ["sessions"] as const,
    list: (projectHash: string) => ["sessions", "list", projectHash] as const,
    /** Every session in a workspace, for the sidebar; `sessions.all` reaches it too. */
    workspace: (workspaceId: string, archived = false) => ["sessions", "workspace", workspaceId, archived] as const,
    /** The sidebar's Orchestrator tab: each project's, with its staff. */
    orchestrators: (workspaceId: string) => ["sessions", "orchestrators", workspaceId] as const,
    /** What sessions wait on a person for: one project's, or with null everywhere. */
    enquiries: (projectHash: string | null) => ["sessions", "enquiries", projectHash] as const,
    /** What one session has spent, for its sidebar preview. */
    usage: (threadId: string) => ["sessions", "usage", threadId] as const,
  },
  /** Tasks (`/task`): the person's own lists, a workspace's, one task, and the Inbox count. */
  tasks: {
    all: ["tasks"] as const,
    mine: (view: string) => ["tasks", "mine", view] as const,
    workspace: (workspaceHash: string, projectHash: string | null) => ["tasks", "ws", workspaceHash, projectHash] as const,
    one: (id: string) => ["tasks", "one", id] as const,
    counts: () => ["tasks", "counts"] as const,
    /** Not under "tasks": a change to a task does not change what its files say. */
    referenceText: (projectHash: string, kind: string, id: string) => ["task-reference-text", projectHash, kind, id] as const,
  },
  diagrams: { list: (projectHash: string) => ["diagrams", projectHash] as const },
  notes: {
    all: ["notes"] as const,
    tree: (projectHash: string) => ["notes", "tree", projectHash] as const,
  },
  keys: {
    all: ["keys"] as const,
    // "env": the list is `{ configured, vars }` now, not the array cached as "list" before.
    list: (projectHash: string) => ["keys", "env", projectHash] as const,
    /** What agents ask to use, and what they may for a session. */
    use: (projectHash: string) => ["keys", "use", projectHash] as const,
  },
  activity: { all: ["activity"] as const },
  adminUsers: { all: ["admin-users"] as const },
  /** The account's signed-in devices, waiting ones included (Settings → Account → Devices). */
  devices: { all: ["devices"] as const },
  /** The account's UCCH Native desktops (Settings → Account → Desktop apps). */
  deviceNodes: { all: ["device-nodes"] as const, grants: (id: string) => ["device-nodes", id, "grants"] as const },
  /** Work between this server and a person's computer (plan17 D5). */
  delegation: { all: ["delegation"] as const, computer: ["delegation", "computer"] as const, computers: ["delegation", "computers"] as const, device: ["delegation", "device"] as const, here: (project: string) => ["delegation", "here", project] as const, folders: ["delegation", "folders"] as const, session: (hash: string) => ["delegation", "session", hash] as const, leave: (hash: string) => ["delegation", "leave", hash] as const },
  /** The account's personal API keys (Settings → API access). */
  personalApiKeys: { all: ["personal-api-keys"] as const },
  /** The account's webhooks (Settings → API access), and one's recent deliveries. */
  webhooks: { all: ["webhooks"] as const, deliveries: (id: string) => ["webhooks", id, "deliveries"] as const },
  /** The account's skills (Settings → Skills); one with its body for the editor. */
  skills: { all: ["skills"] as const, one: (id: string) => ["skills", id] as const },
  /** UCCH Connect's tunnel and settings (Settings → Admin → Remote access). */
  connect: { all: ["connect"] as const },
  /** Settings → Admin → Servers (plan10 I6); `one` is a server's own page. */
  reliability: () => ["reliability"] as const,
  servers: { all: ["servers"] as const, one: (id: string) => ["servers", "one", id] as const },
  placement: { all: ["placement"] as const, one: (workspaceId: string) => ["placement", workspaceId] as const,
    /** Which server each project and session of a workspace is on. */
    servers: (workspaceId: string) => ["placement", "servers", workspaceId] as const,
    project: (hash: string) => ["placement", "project", hash] as const,
    session: (hash: string) => ["placement", "session", hash] as const,
    choices: (projectId: string) => ["placement", "choices", projectId] as const },
  /** The account's own settings (`GET /api/settings`). */
  accountSettings: () => ["account-settings"] as const,
  /** A workspace's settings (`/api/workspaces/{id}/settings`): what its new sessions open on, among others. */
  workspaceSettings: (workspaceId: string) => ["workspace-settings", workspaceId] as const,
  members: {
    all: ["members"] as const,
    list: (workspaceId: string) => ["members", "list", workspaceId] as const,
  },
  git: {
    all: ["git"] as const,
    /** One tree's status, branches or first page of history: a project's checkout, or a session's worktree. */
    read: (read: "status" | "branches" | "log", projectHash: string, session?: string | null) =>
      ["git", read, projectHash, session ?? null] as const,
    /** What a session's folder still has to merge, and into which branch. Under `all`. */
    landing: (projectHash: string, session: string | null) => ["git", "landing", projectHash, session] as const,
    /** A file as HEAD has it, for the editor's change gutter. Under `all`, so a commit refreshes it. */
    headContent: (projectHash: string, session: string | null | undefined, path: string) =>
      ["git", "head-content", projectHash, session ?? null, path] as const,
  },
  /** A tree's code reviews (OM7.8): the checkout's, or a session worktree's. */
  reviews: (projectHash: string, session?: string | null) => ["reviews", projectHash, session ?? null] as const,
  /** The project's pull requests on its host: a list by state, one by number, its comments. */
  pulls: {
    all: (projectHash: string) => ["pulls", projectHash] as const,
    list: (projectHash: string, state: string) => ["pulls", projectHash, "list", state] as const,
    one: (projectHash: string, number: number) => ["pulls", projectHash, "one", number] as const,
    comments: (projectHash: string, number: number) => ["pulls", projectHash, "comments", number] as const,
  },
  files: {
    all: ["files"] as const,
    tree: (projectHash: string, session?: string | null) => ["files", "tree", projectHash, session ?? null] as const,
    /** A file read ahead of its click; only ever a first look, never the copy edited. */
    ahead: (target: unknown, path: string) => ["files", "ahead", target, path] as const,
  },
  /** How loaded the server holding a workspace is (`/api/workspaces/{id}/host`), for the rail's gauge. */
  hostLoad: { all: ["host-load"] as const, workspace: (workspaceId: string, threadId?: string) => ["host-load", workspaceId, threadId ?? null] as const },
  quotas: {
    all: ["quotas"] as const,
    /** Every account's reading, for the rail. */
    accounts: ["quotas", "accounts"] as const,
    credits: (keyId: string) => ["quotas", "credits", keyId] as const,
    // Keyed by the account too, so switching accounts reads the new one at once.
    thread: (threadId: string, provider: string, profileId: string | null) =>
      ["quotas", "thread", threadId, provider, profileId] as const,
  },
  /** A project's command buttons, from `.agent/commands.json`. */
  commands: {
    all: ["commands"] as const,
    list: (projectHash: string) => ["commands", projectHash] as const,
  },
  /** The caller's terminals in a project (`GET /api/projects/:id/terminals`). */
  terminals: {
    all: ["terminals"] as const,
    list: (projectId: string) => ["terminals", projectId] as const,
  },
  /** A project's shared browser: its sessions and tabs (`GET /api/projects/:hash/browser`). */
  browser: {
    all: ["browser"] as const,
    list: (projectHash: string) => ["browser", projectHash] as const,
  },
  /** A project's runtime versions, from `.agent/runtimes.json` and the server's installs. */
  runtimes: {
    all: ["runtimes"] as const,
    list: (projectHash: string) => ["runtimes", projectHash] as const,
    /** Its framework profile (`.agent/framework.json`), refetched with the runtimes it sits beside. */
    framework: (projectHash: string) => ["runtimes", projectHash, "framework"] as const,
  },
} as const;
