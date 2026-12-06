import type { AssignableRole, CodeIndexWorkspaceStatus, CodeLinksView, CredentialPolicy, ServerCodeIndexSettingsPatch, ServerCodeIndexView, ServerIntegrationSettingsPatch, ServerIntegrationsView, ServerResourceSettings, ServerResourcesView, UsageBilling, UsageRange, UsageReport, WorkspaceAgentSettings, WorkspaceRole } from "@ucch/protocol";

/**
 * The workspace writes the switcher and its Manage dialog make. REST rather
 * than commands: workspaces are organisation, not project activity (see the
 * server's `WorkspaceService`).
 */

async function send(url: string, init: RequestInit): Promise<void> {
  const response = await fetch(url, {
    credentials: "include",
    ...init,
    headers: { "content-type": "application/json", ...init.headers },
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? "Something went wrong.");
  }
}

export function updateWorkspace(
  workspaceId: string,
  patch: { name?: string; archived?: boolean; logo?: string | null; logoBackground?: string | null },
): Promise<void> {
  return send(`/api/workspaces/${workspaceId}`, { method: "PATCH", body: JSON.stringify(patch) });
}

/** Only an empty workspace; the server refuses one that still has projects. */
export function deleteWorkspace(workspaceId: string): Promise<void> {
  return send(`/api/workspaces/${workspaceId}`, { method: "DELETE", body: "{}" });
}

/** Longest side of a stored logo. Twice the switcher's 32px, for sharp HiDPI. */
const LOGO_SIZE = 128;

/**
 * Shrinks an image file to a `LOGO_SIZE` square data URL, cropped to the
 * centre, as WebP. Done here so the server only ever stores a few KB, and so SVG and
 * other formats arrive as the plain raster the server accepts.
 */
export async function logoDataUrl(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode().catch(() => {
      throw new Error("That file is not an image this browser can read.");
    });
    const width = image.naturalWidth || LOGO_SIZE;
    const height = image.naturalHeight || LOGO_SIZE;
    const side = Math.min(width, height);
    const canvas = document.createElement("canvas");
    canvas.width = LOGO_SIZE;
    canvas.height = LOGO_SIZE;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not read the image.");
    context.imageSmoothingQuality = "high";
    // Transparent parts stay transparent (WebP and PNG keep alpha): the
    // background behind them is the workspace's own setting, changeable
    // without uploading the logo again.
    context.drawImage(
      image,
      (width - side) / 2,
      (height - side) / 2,
      side,
      side,
      0,
      0,
      LOGO_SIZE,
      LOGO_SIZE,
    );
    // WebP at a fraction of PNG's size; a browser without a WebP encoder
    // hands back PNG instead, which the server takes.
    const dataUrl = canvas.toDataURL("image/webp", 0.9);
    if (dataUrl.length > 64 * 1024) throw new Error("That image is too detailed for a logo.");
    return dataUrl;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** "3 projects", "1 session". */
export function countLabel(workspace: { kind: string; projectCount: number }): string {
  const noun = workspace.kind === "session" ? "session" : "project";
  return `${workspace.projectCount} ${noun}${workspace.projectCount === 1 ? "" : "s"}`;
}

// -- Members, invites and the harness subscription ---------------------------

async function json<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, {
    credentials: "include",
    ...init,
    headers: { "content-type": "application/json", ...init.headers },
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? "Something went wrong.");
  }
  return (response.status === 204 ? undefined : await response.json()) as T;
}

export interface WorkspaceMember {
  userId: string;
  login: string;
  name: string | null;
  email: string | null;
  avatarUrl: string | null;
  role: WorkspaceRole;
  canCreateProject: boolean | null;
  canCreateSession: boolean | null;
  joinedAt: string;
}

export interface WorkspaceInvite {
  id: string;
  role: AssignableRole;
  expiresAt: string;
  uses: number;
  maxUses: number | null;
  createdAt: string;
  /** Set for an invite made by adding someone by email: only that address may use it. */
  email: string | null;
  /** An email invite's token, so its link can be copied again; null for an open link. */
  token: string | null;
}

/** Adding a member answers with them, or -- for an address with no account -- an invite to send. */
export type AddMemberResult = { userId: string } | { invited: { token: string; invite: WorkspaceInvite } };

/** What the join page shows before someone signs in. */
export interface JoinPreview {
  workspaceName: string;
  ownerName: string;
  role: AssignableRole;
}

/** The join page for an email invite: open to someone with no account yet. */
export function joinUrl(token: string): string {
  return `${window.location.origin}/join/${encodeURIComponent(token)}`;
}

export function previewJoin(token: string): Promise<JoinPreview> {
  return json(`/api/join/${encodeURIComponent(token)}`);
}

export function identifyForJoin(token: string, email: string): Promise<{ next: EmailStep; minPassword: number }> {
  return json(`/api/join/${encodeURIComponent(token)}/identify`, { method: "POST", body: JSON.stringify({ email }) });
}

export function signInToJoin(
  token: string,
  email: string,
  password: string,
): Promise<{ workspaceId: string; workspaceHash: string }> {
  return json(`/api/join/${encodeURIComponent(token)}/sign-in`, {
    method: "POST",
    body: JSON.stringify({ email, password }),
  });
}

/** After typing an address on a link sent to it: make a password, type it, or use GitHub. */
export type EmailStep = "set-password" | "password" | "github";

export interface InvitePreview {
  workspaceId: string;
  workspaceHash: string;
  workspaceName: string;
  ownerName: string;
  role: AssignableRole;
  alreadyMember: boolean;
}

export interface WorkspaceHarnessSettings {
  credentialPolicy: CredentialPolicy;
  credentials: { openrouter: boolean };
  /** How the workspace's agents run; see `WorkspaceAgentSettings`. */
  agent: WorkspaceAgentSettings;
}

export async function listMembers(workspaceId: string): Promise<WorkspaceMember[]> {
  return (await json<{ members: WorkspaceMember[] }>(`/api/workspaces/${workspaceId}/members`)).members;
}

export function addMember(workspaceId: string, identifier: string, role: AssignableRole): Promise<AddMemberResult> {
  return json(`/api/workspaces/${workspaceId}/members`, {
    method: "POST",
    body: JSON.stringify({ identifier, role }),
  });
}

export function updateMember(
  workspaceId: string,
  userId: string,
  patch: { role?: AssignableRole; canCreateProject?: boolean | null; canCreateSession?: boolean | null },
): Promise<unknown> {
  return json(`/api/workspaces/${workspaceId}/members/${userId}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

/** Removes a member, or -- with your own id -- leaves the workspace. */
export function removeMember(workspaceId: string, userId: string): Promise<unknown> {
  return json(`/api/workspaces/${workspaceId}/members/${userId}`, { method: "DELETE", body: "{}" });
}

export async function listInvites(workspaceId: string): Promise<WorkspaceInvite[]> {
  return (await json<{ invites: WorkspaceInvite[] }>(`/api/workspaces/${workspaceId}/invites`)).invites;
}

export function createInvite(
  workspaceId: string,
  input: { role: AssignableRole; expiresInDays: number; maxUses: number | null },
): Promise<{ token: string; invite: WorkspaceInvite }> {
  return json(`/api/workspaces/${workspaceId}/invites`, { method: "POST", body: JSON.stringify(input) });
}

export function revokeInvite(workspaceId: string, inviteId: string): Promise<unknown> {
  return json(`/api/workspaces/${workspaceId}/invites/${inviteId}`, { method: "DELETE", body: "{}" });
}

/** The address someone opens to join: shown once, when the link is made. */
export function inviteUrl(token: string): string {
  return `${window.location.origin}/invite/${encodeURIComponent(token)}`;
}

export function previewInvite(token: string): Promise<InvitePreview> {
  return json(`/api/invites/${encodeURIComponent(token)}`);
}

export function acceptInvite(token: string): Promise<{ workspaceId: string; workspaceHash: string }> {
  return json(`/api/invites/${encodeURIComponent(token)}/accept`, { method: "POST", body: "{}" });
}

export function fetchHarnessSettings(workspaceId: string): Promise<WorkspaceHarnessSettings> {
  return json(`/api/workspaces/${workspaceId}/settings`);
}

export function setCredentialPolicy(
  workspaceId: string,
  credentialPolicy: CredentialPolicy,
): Promise<WorkspaceHarnessSettings> {
  return json(`/api/workspaces/${workspaceId}/settings`, {
    method: "PATCH",
    body: JSON.stringify({ credentialPolicy }),
  });
}

/** Replaces the agent-settings sections `patch` names; admins only. */
export function setAgentSettings(
  workspaceId: string,
  patch: Partial<WorkspaceAgentSettings>,
): Promise<WorkspaceHarnessSettings> {
  return json(`/api/workspaces/${workspaceId}/settings`, {
    method: "PATCH",
    body: JSON.stringify({ agent: patch }),
  });
}

/** Stores, or with `null` clears, one of the workspace's dedicated credentials. */
export function setWorkspaceCredential(
  workspaceId: string,
  kind: "openrouter",
  value: string | null,
): Promise<WorkspaceHarnessSettings> {
  return json(`/api/workspaces/${workspaceId}/credentials/${kind}`, {
    method: "PUT",
    body: JSON.stringify({ value }),
  });
}

/** Settings → Admin → Usage: the workspace's bill over a range, in the reader's time zone. */
export function fetchUsageReport(
  workspaceId: string,
  range: UsageRange,
  timeZone: string,
  billing: UsageBilling = "all",
): Promise<UsageReport> {
  const params = new URLSearchParams({ range, tz: timeZone, billing });
  return json(`/api/workspaces/${workspaceId}/usage-report?${params}`);
}

/** Every workspace's usage, or one person's (`userId`): server admins only. */
export function fetchServerUsageReport(
  range: UsageRange,
  timeZone: string,
  billing: UsageBilling = "all",
  userId?: string | null,
): Promise<UsageReport> {
  const params = new URLSearchParams({ range, tz: timeZone, billing });
  if (userId) params.set("userId", userId);
  return json(`/api/usage-report?${params}`);
}

/** The signed-in person's own usage, across every workspace. */
export function fetchMyUsageReport(range: UsageRange, timeZone: string, billing: UsageBilling = "all"): Promise<UsageReport> {
  const params = new URLSearchParams({ range, tz: timeZone, billing });
  return json(`/api/me/usage-report?${params}`);
}

/** The server-wide CPU and memory limits, with live figures (plan6 §1). */
export function fetchServerResources(): Promise<ServerResourcesView> {
  return json(`/api/server/resources`);
}

/** Changes the server's limits; server admins only. */
export function setServerResources(patch: Partial<ServerResourceSettings>): Promise<ServerResourcesView> {
  return json(`/api/server/resources`, { method: "PATCH", body: JSON.stringify(patch) });
}

/** The workspace's code index (plan7 §7): each project's index and the linking run. */
export function fetchCodeIndexStatus(workspaceId: string): Promise<CodeIndexWorkspaceStatus> {
  return json(`/api/workspaces/${workspaceId}/code-index`);
}

/** Reindexes one project, or every project of the workspace without one. */
export function reindexCode(workspaceId: string, projectId?: string): Promise<CodeIndexWorkspaceStatus> {
  return json(`/api/workspaces/${workspaceId}/code-index/reindex`, {
    method: "POST",
    body: JSON.stringify(projectId ? { projectId } : {}),
  });
}

/** The links the code index found between the workspace's projects. */
export function fetchCodeLinks(workspaceId: string): Promise<CodeLinksView> {
  return json(`/api/workspaces/${workspaceId}/code-index/links`);
}

/** The server's code index: its settings, binary and queue (Admin → Usage & resources). */
export function fetchServerCodeIndex(): Promise<ServerCodeIndexView> {
  return json(`/api/server/code-index`);
}

/** Changes the code index settings; server admins only. */
export function setServerCodeIndex(patch: ServerCodeIndexSettingsPatch): Promise<ServerCodeIndexView> {
  return json(`/api/server/code-index`, { method: "PATCH", body: JSON.stringify(patch) });
}

/** The server's integrations, such as its draw.io server (Admin → Integrations). */
export function fetchServerIntegrations(): Promise<ServerIntegrationsView> {
  return json(`/api/server/integrations`);
}

/** Changes the integrations; server admins only. */
export function setServerIntegrations(patch: ServerIntegrationSettingsPatch): Promise<ServerIntegrationsView> {
  return json(`/api/server/integrations`, { method: "PATCH", body: JSON.stringify(patch) });
}

/** "Resume now" on a session paused for the server's limits. */
export function resumeSessionNow(projectHash: string, threadId: string): Promise<{ ok: true }> {
  return json(`/api/projects/${projectHash}/threads/${threadId}/resume-now`, { method: "POST", body: "{}" });
}

/** A session's progress file (plan6 §5): how many of its steps are ticked. */
export function fetchSessionProgress(
  projectHash: string,
  threadId: string,
): Promise<{ path: string; progress: { done: number; total: number; next: string | null } | null }> {
  return json(`/api/projects/${projectHash}/threads/${threadId}/progress`);
}
