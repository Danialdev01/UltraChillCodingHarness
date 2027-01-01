import type { LiveResource } from "@ucch/protocol";

/**
 * What a successful write through the REST API means, for the activity log
 * and for the other tabs that need to refetch.
 *
 * The routes with something richer to say -- notes, files,
 * whose logs carry diffs and whose notices carry content -- write their own
 * entries and are listed in `SELF_AUDITED`. Everything else that changes
 * something is described here once, from the route's pattern, so a new route
 * is either in this table or visibly falls through to the generic line.
 *
 * Only names and identifiers are read from a body, never values: a key's
 * secret, a password or a SQL statement does not belong in a history that is
 * shown to everyone on the project.
 */

export interface RouteChange {
  action: string;
  targetType: string;
  targetId?: string | null;
  summary: string;
  details?: Record<string, unknown>;
  /** What the other tabs should refetch. */
  resource?: LiveResource;
  /** Account changes have no project; project ones are found from `:hash`. */
  scope: "project" | "account";
}

type Params = Record<string, string | undefined>;
type Body = Record<string, unknown> | undefined;

type Describe = (params: Params, body: Body, query: Params) => Omit<RouteChange, "scope"> & {
  scope?: RouteChange["scope"];
};

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value.slice(0, 200) : undefined;

const quoted = (value: unknown, fallback: string): string => {
  const s = str(value);
  return s ? `“${s}”` : fallback;
};

/** Routes that write their own, richer entries. Not logged twice. */
export const SELF_AUDITED = new Set([
  // A collab save -- a note, a file -- logged as the edit it is (index.ts).
  "POST /api/internal/collab/saved",
  "POST /api/internal/collab/files/write",
  "POST /api/projects/:hash/notes",
  "PATCH /api/projects/:hash/notes/:noteId",
  "POST /api/projects/:hash/notes/:noteId/move",
  "DELETE /api/projects/:hash/notes/:noteId",
  // A workspace's shared notes log themselves (workspace-notes-routes.ts).
  "POST /api/workspaces/:id/notes",
  "PATCH /api/workspaces/:id/notes/:noteId",
  "POST /api/workspaces/:id/notes/:noteId/move",
  "DELETE /api/workspaces/:id/notes/:noteId",
  "PUT /api/projects/:hash/file",
  "POST /api/projects/:hash/file",
  // A copy from Resources logs itself as the file it created.
  "POST /api/projects/:hash/file/from-resource",
  // A desktop file dropped on the tree logs itself as the file it created.
  "POST /api/projects/:hash/file/upload",
  "POST /api/projects/:hash/file/copy",
  // A Word or Excel document saved from the editor, as bytes.
  "PUT /api/projects/:hash/file/bytes",
  "PATCH /api/projects/:hash/file",
  "DELETE /api/projects/:hash/file",
  // The Tasks board writes its own entries (tasks-routes.ts).
  "POST /api/projects/:hash/tasks",
  "PATCH /api/projects/:hash/tasks/:taskId",
  "POST /api/projects/:hash/tasks/:taskId/move",
  "POST /api/projects/:hash/tasks/:taskId/feedback",
  "POST /api/projects/:hash/tasks/:taskId/retry",
  "DELETE /api/projects/:hash/tasks/:taskId",
  // Logged only when a session was actually removed: `?ifEmpty=1` often keeps it.
  "DELETE /api/projects/:hash/sessions/:sessionHash",
  // The account's API keys: `api_key.created` / `.replaced` / `.removed` /
  // `.revealed` / `.copied`, exactly one each (account-keys-routes.ts).
  "PUT /api/account/keys/:provider",
  "DELETE /api/account/keys/:provider",
  "POST /api/account/keys/:provider/reveal",
  "PUT /api/settings/openrouter",
  "PUT /api/settings/resend",
  // Git accounts: `git_account.*`, exactly one each (git-accounts-routes.ts).
  "PUT /api/settings/github",
  // An import from UCCH Native logs itself as the project it creates.
  "POST /api/project-imports/:id/project",
  "POST /api/account/git-accounts",
  "PATCH /api/account/git-accounts/:id",
  "DELETE /api/account/git-accounts/:id",
]);

/** Writes that change nothing anyone would call a change. */
const IGNORED = new Set([
  "POST /api/ws-ticket",
  // The collab service redeeming a ticket, and reading a file to open it.
  "POST /api/internal/collab/authorize",
  "POST /api/internal/collab/files/read",
  "POST /api/auth/login",
  // First setup: there is nobody yet for it to be logged to, and trying an address changes nothing.
  "POST /api/setup",
  "POST /api/setup/check",
  "POST /api/server/address/check",
  "POST /api/auth/logout",
  // The steps of an import before there is a project (project-import-routes.ts).
  "POST /api/project-imports",
  "PUT /api/project-imports/:id/bundle",
  "POST /api/project-imports/:id/push",
  "DELETE /api/project-imports/:id",
  // The desktop's own import: the commit it makes is the record.
  "POST /api/native/import/:hash/prepare",
  "POST /api/native/import/:hash/finish",
  // Answering or stopping the server agent: the commands it runs are the record.
  "POST /api/remote-chats/:chatId/permission",
  "POST /api/remote-chats/:chatId/stop",
  // A message taken off the server agent's queue never reached it.
  "DELETE /api/remote-chats/:chatId/queue/:queueId",
  // Staging a file for the server agent is part of the message it rides with.
  "POST /api/remote-chats/:chatId/uploads",
  "DELETE /api/remote-chats/:chatId/uploads/:uploadId",
  // Confirming a password changes nothing; the reveal it unlocks is logged.
  "POST /api/account/reauth",
  // Checking a project key, or reading one value with it, changes nothing.
  "POST /api/projects/:hash/env/unlock",
  "POST /api/projects/:hash/env/vars/:varId/reveal",
  // Staging an attachment or an image is part of the message or page it is
  // for, which is what gets logged.
  "POST /api/workspaces/:id/notes/assets",
  "POST /api/projects/:hash/uploads",
  "DELETE /api/projects/:hash/uploads/:id",
  "POST /api/projects/:hash/notes/assets",
  // Dictation turns a clip into draft text; the message it ends up in is logged.
  "POST /api/projects/:hash/transcribe",
  // Drafting a commit message fills the form; the commit it ends up in is logged.
  "POST /api/projects/:hash/git/commit-message",
  // A diagram generation announces its own start and end (see index.ts).
  "POST /api/projects/:hash/diagrams/:kind/generate",
  // Asking the Antigravity CLI for its quota reads; it changes nothing (plan11).
  "POST /api/account/quotas/antigravity/refresh",
]);

const TABLE: Record<string, Describe> = {
  // -- Environment variables --------------------------------------------------
  "POST /api/projects/:hash/env/project-key": () => ({
    action: "project_key.setup",
    targetType: "project",
    summary: "Set up the project key",
    resource: "keys",
  }),
  "PUT /api/projects/:hash/env/project-key": () => ({
    action: "project_key.change",
    targetType: "project",
    summary: "Changed the project key",
    resource: "keys",
  }),
  "DELETE /api/projects/:hash/env/project-key": () => ({
    action: "project_key.reset",
    targetType: "project",
    summary: "Reset the project key, removing every environment variable",
    resource: "keys",
  }),
  "POST /api/projects/:hash/env/vars": (_p, b) => ({
    action: "env_var.create",
    targetType: "env_var",
    summary: `Saved environment variable ${quoted(b?.name, "")}`.trim(),
    resource: "keys",
  }),
  "PATCH /api/projects/:hash/env/vars/:varId": (p, b) => ({
    action: "env_var.update",
    targetType: "env_var",
    targetId: p.varId,
    summary: `Changed environment variable ${quoted(b?.name, "")}`.trim(),
    details: { fields: Object.keys(b ?? {}).filter((k) => k !== "value" && k !== "secret" && k !== "projectKey") },
    resource: "keys",
  }),
  "DELETE /api/projects/:hash/env/vars/:varId": (p) => ({
    action: "env_var.delete",
    targetType: "env_var",
    targetId: p.varId,
    summary: "Deleted an environment variable",
    resource: "keys",
  }),

  // -- Project ---------------------------------------------------------------
  "PUT /api/projects/:hash/preview": (_p, b) => ({
    action: "project.preview",
    targetType: "project",
    summary: typeof b?.port === "number" ? `Set the preview port to ${b.port}` : "Changed the preview",
    resource: "project_settings",
  }),
  "PUT /api/projects/:hash/accounts/default/:provider": (p) => ({
    action: "project.account_default",
    targetType: "project",
    summary: `Changed the default ${p.provider ?? ""} account`.replace("  ", " "),
    resource: "project_settings",
  }),
  "PUT /api/projects/:hash/accounts/required-context": (_p, b) => ({
    action: "project.required_context",
    targetType: "project",
    summary: typeof b?.context === "string" ? `Required ${b.context} accounts` : "Accepted any account",
    resource: "project_settings",
  }),
  "PATCH /api/projects/:hash/public": (_p, b) => ({
    action: "project.public",
    targetType: "project",
    summary: b?.enabled === false ? "Unpublished the public site" : "Changed the public site",
    resource: "project_settings",
  }),
  "PATCH /api/projects/:hash/omp-trust": (_p, b) => ({
    action: "project.omp_trust",
    targetType: "project",
    summary: b?.trusted === true ? "Marked the project trusted for OMP" : "Marked the project untrusted for OMP",
    resource: "project_settings",
  }),
  "PUT /api/projects/:hash/commands": (_p, b) => ({
    action: "commands.save",
    targetType: "project",
    summary: `Saved the command buttons (${Array.isArray(b?.commands) ? b.commands.length : 0})`,
    resource: "commands",
  }),
  "PUT /api/projects/:hash/runtimes": (_p, b) => {
    const chosen = (b?.runtimes ?? {}) as Record<string, unknown>;
    const php = str(chosen.php);
    return {
      action: "runtimes.save",
      targetType: "project",
      summary: php ? `Set PHP to ${php}` : "Saved the runtime versions",
      resource: "runtimes",
    };
  },
  "POST /api/projects/:hash/runtimes/:runtime/install": (p, b) => ({
    action: "runtimes.install",
    targetType: "runtime",
    targetId: p.runtime ?? null,
    summary: `Installing ${p.runtime === "php" ? "PHP" : (p.runtime ?? "a runtime")}${str(b?.version) ? ` ${str(b?.version)}` : " (update)"}`,
    resource: "runtimes",
  }),
  "DELETE /api/projects/:hash/runtimes/:runtime/:version": (p) => ({
    action: "runtimes.uninstall",
    targetType: "runtime",
    targetId: p.runtime ?? null,
    summary: `Removed ${p.runtime === "php" ? "PHP" : (p.runtime ?? "a runtime")} ${p.version ?? ""}`.trim(),
    resource: "runtimes",
  }),
  "PUT /api/projects/:hash/task-settings": (_p, b) => {
    const autoRun = b?.autoRun as { enabled?: unknown; time?: unknown; timezone?: unknown } | undefined;
    return {
      action: "task.settings",
      targetType: "project",
      summary:
        autoRun?.enabled === true
          ? `Turned on Auto Run Tasks at ${String(autoRun.time)} (${String(autoRun.timezone)})`
          : "Saved the task automation settings",
      resource: "project_settings",
    };
  },
  "DELETE /api/projects/:hash": () => ({
    action: "project.delete",
    targetType: "project",
    summary: "Deleted the project",
    resource: "projects",
    scope: "account",
  }),
  "POST /api/projects/:hash/session-settle": () => ({
    action: "session.settle",
    targetType: "project",
    summary: "Settled the session",
    resource: "projects",
    scope: "account",
  }),
  "DELETE /api/workspaces/:id/settled-sessions": (p) => ({
    action: "workspace.settled_sessions_delete",
    targetType: "workspace",
    targetId: p.id,
    summary: "Deleted the data of every settled session",
    resource: "projects",
    scope: "account",
  }),
  "POST /api/workspaces": (_p, b) => ({
    action: "workspace.create",
    targetType: "workspace",
    summary: `Created workspace ${quoted(b?.name, "")}`.trim(),
    resource: "projects",
    scope: "account",
  }),
  "PATCH /api/workspaces/:id": (p, b) => ({
    action: b?.archived === true ? "workspace.archive" : b?.archived === false ? "workspace.unarchive" : "workspace.update",
    targetType: "workspace",
    targetId: p.id,
    summary:
      b?.archived === true
        ? "Archived a workspace"
        : b?.archived === false
          ? "Restored an archived workspace"
          : `Renamed a workspace to ${quoted(b?.name, "")}`.trim(),
    resource: "projects",
    scope: "account",
  }),
  "DELETE /api/workspaces/:id": (p) => ({
    action: "workspace.delete",
    targetType: "workspace",
    targetId: p.id,
    summary: "Deleted an empty workspace",
    resource: "projects",
    scope: "account",
  }),
  // -- Workspace sharing -----------------------------------------------------
  "POST /api/workspaces/:id/members": (p, b) => ({
    action: "workspace.member_add",
    targetType: "workspace",
    targetId: p.id,
    summary: `Added ${quoted(b?.identifier, "a member")} as ${str(b?.role) ?? "member"}`,
    resource: "workspace_members",
    scope: "account",
  }),
  "PATCH /api/workspaces/:id/members/:userId": (p, b) => ({
    action: "workspace.member_update",
    targetType: "workspace",
    targetId: p.id,
    summary: str(b?.role) ? `Changed a member's role to ${str(b?.role)}` : "Changed a member's permissions",
    resource: "workspace_members",
    scope: "account",
  }),
  "DELETE /api/workspaces/:id/members/:userId": (p) => ({
    action: "workspace.member_remove",
    targetType: "workspace",
    targetId: p.id,
    summary: "Removed a member from a workspace",
    resource: "workspace_members",
    scope: "account",
  }),
  "POST /api/workspaces/:id/invites": (p, b) => ({
    action: "workspace.invite_create",
    targetType: "workspace",
    targetId: p.id,
    summary: `Created an invite link for a ${str(b?.role) ?? "member"}`,
    resource: "workspace_members",
    scope: "account",
  }),
  "DELETE /api/workspaces/:id/invites/:inviteId": (p) => ({
    action: "workspace.invite_revoke",
    targetType: "workspace",
    targetId: p.id,
    summary: "Revoked an invite link",
    resource: "workspace_members",
    scope: "account",
  }),
  "POST /api/invites/:token/accept": () => ({
    action: "workspace.join",
    targetType: "workspace",
    summary: "Joined a workspace by invite link",
    resource: "projects",
    scope: "account",
  }),
  "PATCH /api/workspaces/:id/settings": (p) => ({
    action: "workspace.agent_settings",
    targetType: "workspace",
    targetId: p.id,
    summary: "Changed the workspace's agent settings",
    resource: "workspace_members",
    scope: "account",
  }),
  "PATCH /api/server/address": (_p, b) => ({
    action: "server.address_changed",
    targetType: "account",
    summary: `Changed the server's address to ${quoted(b?.origin, "a new one")}`,
    resource: "account_settings",
    scope: "account",
  }),
  "PATCH /api/server/resources": (_p, b) => ({
    action: "server.resource_limits",
    targetType: "account",
    summary: b?.enabled === false ? "Turned the server's CPU and memory limits off" : "Changed the server's CPU and memory limits",
    resource: "account_settings",
    scope: "account",
  }),
  "POST /api/server/docker/containers/:id/:action": (p) => ({
    action: `server.docker_${p.action ?? "action"}`,
    targetType: "account",
    targetId: p.id ?? null,
    summary: `${p.action === "remove" ? "Removed" : p.action === "start" ? "Started" : p.action === "restart" ? "Restarted" : "Stopped"} Docker container ${(p.id ?? "").slice(0, 12)}`,
    resource: "account_settings",
    scope: "account",
  }),
  "PATCH /api/projects/:hash": (_p, b) => ({
    action: "project.rename",
    targetType: "project",
    summary: `Renamed to ${quoted(b?.name, "")}`.trim(),
    resource: "projects",
  }),
  "POST /api/projects/:hash/diagrams/:kind/generate": (p) => ({
    action: "diagram.generate",
    targetType: "diagram",
    targetId: p.kind,
    summary: `Regenerated the ${p.kind ?? ""} diagram`.replace("  ", " "),
  }),
  "POST /api/projects/:hash/uploads/:id/attach": (p, b) => ({
    action: "file.attach",
    targetType: "file",
    targetId: str(b?.path) ?? p.id,
    summary: `Placed an attachment at ${str(b?.path) ?? "the workspace"}`,
  }),

  // -- Git -------------------------------------------------------------------
  "POST /api/projects/:hash/git/stage": () => ({ action: "git.stage", targetType: "git", summary: "Staged changes" }),
  "POST /api/projects/:hash/git/unstage": () => ({ action: "git.unstage", targetType: "git", summary: "Unstaged changes" }),
  "POST /api/projects/:hash/git/discard": () => ({ action: "git.discard", targetType: "git", summary: "Discarded changes" }),
  "POST /api/projects/:hash/git/commit": (_p, b) => ({
    action: "git.commit",
    targetType: "git",
    summary: `Committed ${quoted(b?.summary, "changes")}`,
  }),
  "POST /api/projects/:hash/git/checkout": (_p, b) => ({
    action: "git.checkout",
    targetType: "branch",
    targetId: str(b?.branch) ?? null,
    summary: `Switched to ${str(b?.branch) ?? "a branch"}`,
  }),
  "POST /api/projects/:hash/git/branches": (_p, b) => ({
    action: "git.branch",
    targetType: "branch",
    targetId: str(b?.name) ?? null,
    summary: `Created branch ${str(b?.name) ?? ""}`.trim(),
  }),
  "POST /api/projects/:hash/git/pull": () => ({ action: "git.pull", targetType: "git", summary: "Pulled" }),
  "POST /api/projects/:hash/git/push": () => ({ action: "git.push", targetType: "git", summary: "Pushed" }),
  "POST /api/projects/:hash/git/remote": () => ({ action: "git.remote", targetType: "git", summary: "Changed the remote" }),
  "PUT /api/projects/:hash/git/remote": () => ({ action: "git.remote", targetType: "git", summary: "Changed the remote" }),
  "DELETE /api/projects/:hash/git/remote": () => ({ action: "git.remote", targetType: "git", summary: "Removed the remote" }),
  // Moves the remote-tracking branches, which the Git view shows.
  "POST /api/projects/:hash/git/fetch": () => ({ action: "git.fetch", targetType: "git", summary: "Fetched from the remote" }),
  "POST /api/projects/:hash/git/resolve": (_p, b) => ({
    action: "git.resolve",
    targetType: "file",
    targetId: str(b?.path) ?? null,
    summary: `Resolved a conflict${str(b?.path) ? ` in ${str(b?.path)}` : ""}`,
  }),
  "POST /api/projects/:hash/git/landing": () => ({ action: "git.land", targetType: "git", summary: "Merged a session's work" }),
  "POST /api/projects/:hash/git/landing/branch": (_p, b) => ({
    action: "git.branch",
    targetType: "branch",
    targetId: str(b?.name) ?? null,
    summary: b?.create === true ? `Saved a session's work as the branch ${str(b.name) ?? ""}`.trim() : `Moved a session to ${str(b?.name) ?? "another branch"}`,
  }),
  "POST /api/projects/:hash/git/landing/fix": () => ({ action: "git.land_fix", targetType: "git", summary: "Asked the agent to resolve a merge" }),
  "POST /api/projects/:hash/git/landing/push": () => ({ action: "git.push", targetType: "git", summary: "Pushed" }),
  "POST /api/projects/:hash/git/merge/abort": () => ({ action: "git.merge_abort", targetType: "git", summary: "Aborted the merge" }),
  "POST /api/projects/:hash/git/merge": (_p, b) => ({
    action: "git.merge",
    targetType: "branch",
    targetId: str(b?.branch) ?? null,
    summary: `Merged ${str(b?.branch) ?? "a branch"}${b?.squash === true ? " (squashed)" : ""}`,
  }),
  "POST /api/projects/:hash/git/pulls": (_p, b) => ({
    action: "git.pull_request_create",
    targetType: "pull_request",
    summary: `Opened a pull request ${quoted(b?.title, "")}`.trim(),
  }),
  "POST /api/projects/:hash/git/pulls/:number/comments": (p) => ({
    action: "git.pull_request_comment",
    targetType: "pull_request",
    targetId: p.number ?? null,
    summary: `Commented on pull request #${p.number ?? "?"}`,
  }),
  "POST /api/projects/:hash/git/pulls/:number/reviews": (p, b) => ({
    action: "git.pull_request_review",
    targetType: "pull_request",
    targetId: p.number ?? null,
    summary: `${b?.event === "approve" ? "Approved" : b?.event === "request_changes" ? "Requested changes on" : "Reviewed"} pull request #${p.number ?? "?"}`,
  }),
  "POST /api/projects/:hash/git/pulls/:number/merge": (p, b) => ({
    action: "git.pull_request_merge",
    targetType: "pull_request",
    targetId: p.number ?? null,
    summary: `Merged pull request #${p.number ?? "?"}${str(b?.method) && b?.method !== "merge" ? ` (${str(b?.method)})` : ""}`,
  }),
  "POST /api/projects/:hash/git/pulls/:number/state": (p, b) => ({
    action: b?.state === "closed" ? "git.pull_request_close" : "git.pull_request_reopen",
    targetType: "pull_request",
    targetId: p.number ?? null,
    summary: `${b?.state === "closed" ? "Closed" : "Reopened"} pull request #${p.number ?? "?"}`,
  }),

  // -- Account and settings --------------------------------------------------
  "PUT /api/account/name": () => account("account.name", "Changed the display name"),
  "PUT /api/account/email": () => account("account.email", "Changed the email address"),
  "PUT /api/account/password": () => account("account.password", "Changed the password"),
  "PUT /api/account/avatar": () => account("account.avatar", "Changed the avatar"),
  "DELETE /api/account/devices/:id": () => account("account.devices", "Signed out a device"),
  "POST /api/account/devices/sign-out-others": () => account("account.devices", "Signed out every other device"),
  "POST /api/account/skills": (_p, b) =>
    account("account.skills", typeof b?.skillMd === "string" ? "Imported a skill" : `Added skill ${quoted(b?.name, "")}`.trim()),
  "PUT /api/account/skills/:id": (_p, b) => account("account.skills", `Changed skill ${quoted(b?.name, "")}`.trim()),
  "PATCH /api/account/skills/:id/enabled": (_p, b) =>
    account("account.skills", b?.enabled === false ? "Turned a skill off" : "Turned a skill on"),
  "DELETE /api/account/skills/:id": () => account("account.skills", "Deleted a skill"),
  "POST /api/account/skills/:id/approve": () => account("account.skills", "Approved a flagged skill"),
  "POST /api/account/skills/:id/audit": () => account("account.skills", "Audited a skill again"),
  "POST /api/account/skills/audit-all": () => account("account.skills", "Audited every skill again"),
  "PUT /api/account/skill-usage": (_p, b) =>
    account("account.skills", b?.mode === "permission" ? "Skills now ask before use" : "Skills are now used automatically"),
  "POST /api/account/skills/chat": () => account("account.skills", "Opened the Skills chat"),
  "PUT /api/settings/agent-permission-mode": () => account("settings.permissions", "Changed the agent permission mode"),
  "PUT /api/settings/context-handoff": (_p, b) =>
    account(
      "settings.context_handoff",
      typeof b?.percent === "number" ? `Set auto handoff to ${b.percent}% of the context window` : "Reset auto handoff to the default",
    ),
  "PUT /api/settings/session-branches": (_p, b) =>
    account("settings.session_branches", b?.enabled === true ? "Turned on a new branch for every session" : "Turned off a new branch for every session"),
  "PUT /api/settings/summary-agent": () => account("settings.summary_agent", "Changed the summary agent"),
  "PUT /api/settings/default-model": () => account("settings.model", "Changed the default model"),
  "PUT /api/settings/default-provider": () => account("settings.provider", "Changed the default provider"),
  "POST /api/admin/harness-update": () => account("settings.harness_update", "Updated the agent harness CLIs"),
  "DELETE /api/providers/:id/credentials": (p) => account("settings.credentials", `Signed out of ${p.id ?? "a provider"}`),
  "POST /api/api-keys": (_p, b) => account("api_access.key", `Made the API key ${quoted(b?.name, "")}`.trim()),
  "DELETE /api/api-keys/:id": () => account("api_access.key", "Revoked an API key"),
  // Named, never by address: some receivers put a token in it.
  "POST /api/webhooks": (_p, b) => account("api_access.webhook", `Added the webhook ${quoted(b?.name, "")}`.trim()),
  "PATCH /api/webhooks/:id": (_p, b) =>
    account("api_access.webhook", b?.enabled === false ? "Turned a webhook off" : b?.enabled === true ? "Turned a webhook on" : "Changed a webhook"),
  "DELETE /api/webhooks/:id": () => account("api_access.webhook", "Deleted a webhook"),
  "POST /api/webhooks/:id/secret": () => account("api_access.webhook", "Replaced a webhook's signing secret"),
  "POST /api/webhooks/:id/test": () => account("api_access.webhook", "Sent a test to a webhook"),
  "POST /api/webhooks/:id/deliveries/:deliveryId/resend": () => account("api_access.webhook", "Sent a webhook delivery again"),
  "POST /api/agent-profiles": (_p, b) => account("settings.profiles", `Added ${str(b?.provider) ?? "a"} account ${quoted(b?.label, "")}`.trim()),
  "PATCH /api/agent-profiles/:id": () => account("settings.profiles", "Changed a subscription account"),
  "DELETE /api/agent-profiles/:id": () => account("settings.profiles", "Deleted a subscription account"),
  "PUT /api/agent-profiles/:id/session-timer": (_p, b) => account("settings.profiles", b?.cron ? "Set a session timer schedule" : "Turned a session timer off"),
  "POST /api/agent-profiles/:id/session-timer/run": () => account("settings.profiles", "Started a session timer by hand"),
  "DELETE /api/agent-profiles/:id/credentials": () => account("settings.credentials", "Signed a subscription account out"),
  // Antigravity's sign-in (plan11). Never the code, nor the link: only that it happened.
  "POST /api/agent-profiles/:id/antigravity-login": () => account("settings.credentials", "Started signing in to Antigravity"),
  "POST /api/agent-profiles/:id/antigravity-login/:attemptId/code": () => account("settings.credentials", "Signed in to Antigravity"),
  "DELETE /api/agent-profiles/:id/antigravity-login/:attemptId": () => account("settings.credentials", "Cancelled signing in to Antigravity"),

  // -- SSH hosts (the Terminal section) -----------------------------------------
  // Paths only, never contents: a file's bytes or an agent's message stay out of the history.
  "POST /api/workspaces/:id/ssh-hosts": (_p, b) => ssh("ssh.host_add", `Added server ${quoted(b?.name, "")}`.trim(), undefined, "ssh_hosts"),
  "PATCH /api/ssh-hosts/:id": (p) => ssh("ssh.host_update", "Changed a server", p.id, "ssh_hosts"),
  "POST /api/ssh-hosts/:id/retrust": (p) => ssh("ssh.host_retrust", "Re-trusted a server's host key", p.id, "ssh_hosts"),
  "DELETE /api/ssh-hosts/:id": (p) => ssh("ssh.host_remove", "Removed a server", p.id, "ssh_hosts"),
  "POST /api/ssh-hosts/:id/terminals": (p) => ssh("ssh.terminal_open", "Opened a terminal on a server", p.id),
  "POST /api/ssh-hosts/:id/files": (p, _b, q) => ssh("ssh.file_upload", `Uploaded ${str(q.path) ?? "a file"} to a server`, p.id),
  "PUT /api/ssh-hosts/:id/files/text": (p, b) => ssh("ssh.file_save", `Saved ${str(b?.path) ?? "a file"} on a server`, p.id),
  "POST /api/ssh-hosts/:id/files/folder": (p, b) => ssh("ssh.folder_create", `Created folder ${str(b?.path) ?? ""} on a server`.replace("  ", " "), p.id),
  "PATCH /api/ssh-hosts/:id/files/move": (p, b) =>
    ssh("ssh.file_move", `Moved ${str(b?.from) ?? "a file"} to ${str(b?.to) ?? "another path"} on a server`, p.id),
  "DELETE /api/ssh-hosts/:id/files": (p, _b, q) => ssh("ssh.file_delete", `Deleted ${str(q.path) ?? "a file"} on a server`, p.id),
  "POST /api/ssh-hosts/:id/chat": (p) => ssh("ssh.agent_message", "Asked the agent to work on a server", p.id),
  "DELETE /api/remote-chats/:chatId": (p) => ({
    action: "ssh.agent_chat_delete",
    targetType: "remote_chat",
    targetId: p.chatId ?? null,
    summary: "Deleted a conversation with the server agent",
    scope: "account",
  }),

  // -- Database connections --------------------------------------------------
  "POST /api/workspaces/:id/database-connections": (_p, b) =>
    database("database.connect", `Added connection ${quoted(b?.name, "")}`.trim()),
  "PATCH /api/database-connections/:id": (p) => database("database.update", "Changed a database connection", p.id),
  "DELETE /api/database-connections/:id": (p) => database("database.disconnect", "Removed a database connection", p.id),
  "POST /api/database-connections/:id/databases": (p, b) =>
    database("database.create", `Created database ${str(b?.name) ?? ""}`.trim(), p.id),
  "DELETE /api/database-connections/:id/databases/:db": (p) =>
    database("database.drop", `Dropped database ${p.db ?? ""}`.trim(), p.id),
};

function ssh(action: string, summary: string, id?: string, resource?: LiveResource): ReturnType<Describe> {
  return {
    action,
    targetType: "ssh_host",
    targetId: id ?? null,
    summary,
    ...(resource ? { resource } : {}),
    scope: "account",
  };
}

function account(action: string, summary: string): ReturnType<Describe> {
  return { action, targetType: "account", summary, resource: "account_settings", scope: "account" };
}

function database(action: string, summary: string, id?: string): ReturnType<Describe> {
  return {
    action,
    targetType: "database",
    targetId: id ?? null,
    summary,
    resource: "database_connections",
    scope: "account",
  };
}

/** What is done to a whole server; `database_data` with no table, as anything on it may have changed. */
const DB_SERVER = "/api/database-connections/:id/server";

function describeDbServer(url: string, params: Params): ReturnType<Describe> | null {
  if (!url.startsWith(DB_SERVER)) return null;
  const rest = url.slice(DB_SERVER.length);
  const [action, summary] = rest.startsWith("/users")
    ? ["users", "Changed an account on a database server"]
    : rest.startsWith("/processes")
      ? ["process", "Stopped a process on a database server"]
      : rest.startsWith("/variables")
        ? ["variable", `Changed ${params.name ?? "a variable"} on a database server`]
        : rest === "/import"
          ? ["import", "Imported into a database server"]
          : rest.startsWith("/databases")
            ? ["operate", `Renamed, copied or changed database ${params.name ?? ""}`.trim()]
            : ["sql", "Ran SQL on a database server"];
  return database(`database.server.${action}`, summary!, params.id);
}

/** The database manager's routes, one prefix with many shapes under it. */
const DB_MANAGER = "/api/database-connections/:id/db/:db";

function describeDbManager(method: string, url: string, params: Params): ReturnType<Describe> | null {
  if (!url.startsWith(DB_MANAGER)) return null;
  const rest = url.slice(DB_MANAGER.length);
  const where = `${params.db ?? "a database"}${params.table ? `.${params.table}` : ""}`;
  const verb =
    rest === "/sql"
      ? "Ran SQL on"
      : rest === "/import"
        ? "Imported into"
        : rest.includes("/rows")
          ? { POST: "Inserted rows into", PATCH: "Updated rows in", DELETE: "Deleted rows from" }[method]
          : rest.includes("/columns")
            ? { POST: "Added a column to", PATCH: "Changed a column of", DELETE: "Dropped a column from" }[method]
            : rest.includes("/indexes")
              ? { POST: "Added an index to", DELETE: "Dropped an index from" }[method]
              : rest.endsWith("/truncate")
                ? "Truncated"
                : rest.endsWith("/maintenance")
                  ? "Ran maintenance on"
                : rest.endsWith("/copy")
                  ? "Copied or moved"
                : rest.includes("/foreign-keys")
                  ? "Changed the foreign keys of"
                : rest.endsWith("/options") || rest.endsWith("/privileges")
                  ? "Changed the settings of"
                : rest.startsWith("/objects")
                  ? "Changed or ran a routine, trigger or event in"
                : rest.startsWith("/users")
                  ? "Changed database users on"
                  : rest.startsWith("/tables")
                    ? { POST: "Created a table in", PATCH: "Changed table", DELETE: "Dropped table" }[method]
                    : undefined;
  return {
    ...database(
      `database.${rest.split("/").filter((s) => s && !s.startsWith(":"))[0] ?? "change"}`,
      `${verb ?? "Changed"} ${where}`,
    ),
    // Which open table views should refetch: one table, or with no table in
    // the route, every view of the database.
    targetId: `${params.id ?? ""}/${params.db ?? ""}/${params.table ?? ""}`,
    resource: "database_data",
  };
}

/**
 * What a successful write means, or null when it is not one to log: a read,
 * a route that logs itself, or one in `IGNORED`. A write nobody described
 * still gets a plain line rather than none.
 */
export function describeRoute(
  method: string,
  url: string | undefined,
  params: Params,
  body: unknown,
  query: Params = {},
): RouteChange | null {
  if (!url || !["POST", "PUT", "PATCH", "DELETE"].includes(method)) return null;
  const key = `${method} ${url}`;
  if (SELF_AUDITED.has(key) || IGNORED.has(key)) return null;
  // The public API's own writes are commands, logged as the same command from a tab is.
  if (url.startsWith("/api/v1/")) return null;
  const record = body && typeof body === "object" && !Buffer.isBuffer(body) ? (body as Body) : undefined;
  const described = TABLE[key]?.(params, record, query) ?? describeDbManager(method, url, params) ?? describeDbServer(url, params);
  if (described) {
    return {
      scope: url.startsWith("/api/projects/:hash") ? "project" : "account",
      // Every git route changes what the Git view shows, in every tab.
      ...(described.action.startsWith("git.") ? { resource: "git" as const } : {}),
      ...described,
    };
  }
  if (!url.startsWith("/api/")) return null;
  return {
    action: `${method.toLowerCase()} ${url}`,
    targetType: "route",
    summary: `${method} ${url.replace("/api/", "")}`,
    scope: url.startsWith("/api/projects/:hash") ? "project" : "account",
  };
}
