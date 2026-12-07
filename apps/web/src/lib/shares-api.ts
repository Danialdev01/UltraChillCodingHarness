/**
 * Links to a project's files for people outside it (`file-shares-routes.ts`
 * on the server): making them from the file tree, managing them from
 * Workspace Settings → Sharing, and the visitor's side on `/s/{token}`.
 */

import { projectApiUrl, type ProjectTarget } from "./project-target";
import type { EmailStep } from "./workspace-api";

export type ShareAccess = "view" | "edit";
/** `members`: anyone signed in who belongs to the project's workspace; `publicAccess` is their access. */
export type ShareAudience = "public" | "users" | "members";

export interface ShareRecipient {
  email: string;
  access: ShareAccess;
}

export interface ShareInput {
  audience: ShareAudience;
  /** Read when the audience is public or members. */
  publicAccess: ShareAccess;
  /** Read only when the audience is named people. */
  recipients: ShareRecipient[];
}

export interface FileShare {
  id: string;
  projectId: string;
  projectHash: string;
  projectName: string;
  paths: string[];
  audience: ShareAudience;
  publicAccess: ShareAccess;
  recipients: ShareRecipient[];
  createdBy: { id: string; name: string } | null;
  createdAt: string;
  /** Null when the server cannot show the link again (no SECRET_KEY). */
  token: string | null;
}

/** What a visitor to a share is shown. */
export interface SharedView {
  projectName: string;
  paths: string[];
  access: ShareAccess;
  audience: ShareAudience;
  signedInAs: string | null;
  /** Lets a shared website's sandboxed page load its own files for a while; see `sharedSiteUrl`. */
  siteGrant: string;
}

/** A named-people link the visitor has not signed in to yet. */
export class ShareSignInRequired extends Error {
  constructor(
    message: string,
    readonly projectName: string,
    readonly signedInAs: string | null,
  ) {
    super(message);
    this.name = "ShareSignInRequired";
  }
}

async function call<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, {
    credentials: "include",
    ...init,
    headers: { "content-type": "application/json", ...init.headers },
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as {
      error?: string;
      signIn?: boolean;
      projectName?: string;
      signedInAs?: string | null;
    };
    if (response.status === 401 && body.signIn) {
      throw new ShareSignInRequired(body.error ?? "Sign in to open this link.", body.projectName ?? "", body.signedInAs ?? null);
    }
    throw new Error(body.error ?? "Something went wrong.");
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export function shareUrl(token: string): string {
  return `${window.location.origin}/s/${encodeURIComponent(token)}`;
}

// -- The owner's side -----------------------------------------------------------

export function createShare(
  target: ProjectTarget,
  paths: readonly string[],
  input: ShareInput,
): Promise<{ token: string; share: FileShare }> {
  // Always the project's own files: a link outlives any one session's tree.
  const hash = typeof target === "string" ? target : target.hash;
  return call(projectApiUrl(hash, "shares"), { method: "POST", body: JSON.stringify({ paths, ...input }) });
}

/** The shares a member can open in the workspace: members-only links, links naming them, and their own. */
export async function listSharedWithMe(workspaceId: string): Promise<FileShare[]> {
  return (await call<{ shares: FileShare[] }>(`/api/workspaces/${workspaceId}/shared`)).shares;
}

export async function listShares(workspaceId: string): Promise<FileShare[]> {
  return (await call<{ shares: FileShare[] }>(`/api/workspaces/${workspaceId}/shares`)).shares;
}

export async function updateShare(workspaceId: string, shareId: string, input: ShareInput): Promise<FileShare> {
  return (
    await call<{ share: FileShare }>(`/api/workspaces/${workspaceId}/shares/${shareId}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    })
  ).share;
}

export function revokeShare(workspaceId: string, shareId: string): Promise<void> {
  return call(`/api/workspaces/${workspaceId}/shares/${shareId}`, { method: "DELETE" });
}

// -- The visitor's side ---------------------------------------------------------

const base = (token: string) => `/api/shares/${encodeURIComponent(token)}`;

export function openShare(token: string): Promise<SharedView> {
  return call(base(token));
}

export function identifyForShare(token: string, email: string): Promise<{ next: EmailStep; minPassword: number }> {
  return call(`${base(token)}/identify`, { method: "POST", body: JSON.stringify({ email }) });
}

export function signInToShare(token: string, email: string, password: string): Promise<{ ok: true }> {
  return call(`${base(token)}/sign-in`, { method: "POST", body: JSON.stringify({ email, password }) });
}

export function readSharedFile(token: string, path: string): Promise<{ content: string; version: string }> {
  return call(`${base(token)}/file?${new URLSearchParams({ path })}`);
}

export function saveSharedFile(
  token: string,
  path: string,
  content: string,
  ifVersion: string | null,
): Promise<{ version: string }> {
  return call(`${base(token)}/file`, {
    method: "PUT",
    body: JSON.stringify({ path, content, ...(ifVersion ? { ifVersion } : {}) }),
  });
}

export function sharedRawUrl(token: string, path: string, download = false): string {
  return `${base(token)}/raw?${new URLSearchParams({ path, ...(download ? { download: "1" } : {}) })}`;
}

/**
 * A shared web page, rendered: served sandboxed in its own origin, so its
 * relative links (CSS, scripts, pictures) resolve to the other shared files.
 */
export function sharedSiteUrl(token: string, grant: string, path: string): string {
  return `${base(token)}/site/${encodeURIComponent(grant)}/${path.split("/").map(encodeURIComponent).join("/")}`;
}
