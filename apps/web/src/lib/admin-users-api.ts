/** Settings → Admin → Users: every account on the server (`/api/admin/users`). */

import type { Membership } from "@ucch/protocol"
import type { AccountAccess } from "@ucch/protocol/plain"

export interface AdminUser {
  id: string
  email: string | null
  login: string
  name: string | null
  avatarUrl: string | null
  createdAt: string
  lastSeenAt: string | null
  activeSessions: number
  hasPassword: boolean
  hasGithub: boolean
  canCreateWorkspaces: boolean
  suspended: boolean
  isServerAdmin: boolean
  /** Named in `SERVER_ADMIN_EMAILS`: an admin the page cannot change. */
  adminByConfig: boolean
  /** What the account may reach; a server admin reaches everything regardless. */
  access: AccountAccess
  isSelf: boolean
  ownedWorkspaces: number
  storageBytes: number
  /** Null: no limit. */
  storageQuotaBytes: number | null
}

export interface AdminUserWorkspace {
  id: string
  name: string
  membership: Membership | null
}

export type EditableWorkspaceMembership = Omit<Membership, "role"> & {
  role: Exclude<Membership["role"], "owner">
}

export interface AdminUserCreate {
  email: string
  password: string
  name?: string
  canCreateWorkspaces?: boolean
  storageQuotaBytes?: number | null
}

export type AdminUserPatch = Partial<{
  isServerAdmin: boolean
  access: Partial<AccountAccess>
  name: string | null
  email: string
  canCreateWorkspaces: boolean
  suspended: boolean
  storageQuotaBytes: number | null
}>

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    credentials: "include",
    ...init,
    headers: init.body ? { "content-type": "application/json", ...init.headers } : init.headers,
  })
  const body = (await response.json().catch(() => ({}))) as { error?: string }
  if (!response.ok) throw new Error(body.error ?? `request failed (${response.status})`)
  return body as T
}

export async function listAdminUsers(): Promise<AdminUser[]> {
  return (await call<{ users: AdminUser[] }>("/api/admin/users")).users
}

export async function createAdminUser(input: AdminUserCreate): Promise<AdminUser> {
  return (await call<{ user: AdminUser }>("/api/admin/users", { method: "POST", body: JSON.stringify(input) })).user
}

export async function updateAdminUser(id: string, patch: AdminUserPatch): Promise<AdminUser> {
  return (await call<{ user: AdminUser }>(`/api/admin/users/${id}`, { method: "PATCH", body: JSON.stringify(patch) }))
    .user
}

export async function resetAdminUserPassword(id: string, password: string): Promise<void> {
  await call(`/api/admin/users/${id}/password`, { method: "POST", body: JSON.stringify({ password }) })
}

export async function deleteAdminUser(id: string): Promise<void> {
  await call(`/api/admin/users/${id}`, { method: "DELETE" })
}

export async function listAdminUserWorkspaces(id: string): Promise<AdminUserWorkspace[]> {
  return (await call<{ workspaces: AdminUserWorkspace[] }>(`/api/admin/users/${id}/workspaces`)).workspaces
}

export async function saveAdminUserWorkspace(id: string, workspaceId: string, membership: EditableWorkspaceMembership | null): Promise<void> {
  await call(`/api/admin/users/${id}/workspaces/${workspaceId}`, { method: "PUT", body: JSON.stringify({ membership }) })
}

export async function createRegistrationLink(email: string): Promise<{ token: string; expiresAt: string }> {
  return call("/api/admin/users/registration-links", { method: "POST", body: JSON.stringify({ email }) })
}

export async function registerWithLink(token: string, username: string, password: string): Promise<void> {
  await call("/api/auth/register", { method: "POST", body: JSON.stringify({ token, username, password }) })
}

/** A password to hand someone: 16 characters with no look-alikes (0/O, 1/l/I). */
export function generatePassword(length = 16): string {
  const alphabet = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"
  const bytes = crypto.getRandomValues(new Uint32Array(length))
  return Array.from(bytes, (n) => alphabet[n % alphabet.length]).join("")
}

const GB = 1024 ** 3

/** A quota as the form edits it: gigabytes, "" for no limit. */
export function quotaToGb(bytes: number | null): string {
  if (bytes === null) return ""
  const gb = bytes / GB
  return String(Math.round(gb * 100) / 100)
}

/** The form's gigabytes back to bytes; null for blank. NaN for nonsense, which the form refuses. */
export function gbToQuota(text: string): number | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  const gb = Number(trimmed)
  return Number.isFinite(gb) && gb > 0 ? Math.round(gb * GB) : Number.NaN
}
