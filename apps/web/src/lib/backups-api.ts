/**
 * Workspace backups and importing a `.ucchws` over the API (plan10 H3–H5).
 */

import { ApiError } from "@/lib/connect-api"

export type BackupFrequency = "off" | "daily" | "weekly"

export interface BackupSettings {
  frequency: BackupFrequency
  /** UTC, HH:MM. */
  time: string
  weekday: number
  target: string
  keep: number
}

export interface BackupTarget {
  value: string
  label: string
  online: boolean
  /** Why this target cannot hold the workspace's backups, or null. */
  refused: string | null
}

export interface WorkspaceBackup {
  id: string
  target: string
  size: number
  sha256: string
  encrypted: boolean
  trigger: "manual" | "schedule" | "pre_move"
  createdAt: string
  sourceNodeId: string | null
}

export interface BackupOverview {
  settings: BackupSettings
  hasPassphrase: boolean
  primaryNodeId: string
  targets: BackupTarget[]
  backups: WorkspaceBackup[]
}

export interface ImportManifest {
  formatVersion: number
  exportedAt: string
  ucchVersion: string
  sourceNode: { id: string; name: string }
  workspace: { id: string; slug: string; name: string }
  counts: Record<string, number>
  secrets: "included" | "omitted"
}

export interface ImportReport {
  workspaceId: string
  workspaceHash: string
  workspaceName: string
  projects: { name: string; projectId: string | null; repoUrl: string | null; status: "cloning" | "empty" | "failed"; error?: string; gitAccount: string | null }[]
  members: { email: string; outcome: "added" | "invited" | "skipped"; reason?: string }[]
  knowledgeDocuments: number
  notes: number
  resourceFiles: number
  secrets: "restored" | "skipped_no_passphrase" | "none_in_backup"
  /** Everything left out, in words. */
  skipped: string[]
}

export const UCCHWS_CONTENT_TYPE = "application/x-ucchws"

async function call<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, {
    credentials: "include",
    cache: "no-store",
    ...init,
    headers: typeof init.body === "string" ? { "content-type": "application/json", ...init.headers } : init.headers,
  })
  const body = (await response.json().catch(() => ({}))) as { error?: string; code?: string; existing?: { id: string; name: string } }
  if (!response.ok) {
    // The workspace an earlier import of the same file made, on DUPLICATE_IMPORT.
    throw Object.assign(new ApiError(body.error ?? `request failed (${response.status})`, response.status, body.code), { existing: body.existing })
  }
  return body as T
}

const base = (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/backups`

export function getBackups(workspaceId: string): Promise<BackupOverview> {
  return call<BackupOverview>(base(workspaceId))
}

export function saveBackupSettings(workspaceId: string, settings: BackupSettings): Promise<{ settings: BackupSettings }> {
  return call(`${base(workspaceId)}/settings`, { method: "PUT", body: JSON.stringify(settings) })
}

/** A new passphrase for scheduled backups, shown once. */
export function newBackupPassphrase(workspaceId: string): Promise<{ passphrase: string }> {
  return call(`${base(workspaceId)}/passphrase`, { method: "POST", body: "{}" })
}

export function clearBackupPassphrase(workspaceId: string): Promise<{ ok: true }> {
  return call(`${base(workspaceId)}/passphrase`, { method: "DELETE" })
}

export function backupNow(
  workspaceId: string,
  input: { passphrase?: string; useSavedPassphrase?: boolean; target?: string },
): Promise<{ backup: WorkspaceBackup }> {
  return call(base(workspaceId), { method: "POST", body: JSON.stringify(input) })
}

export function deleteBackup(workspaceId: string, backupId: string): Promise<{ ok: true }> {
  return call(`${base(workspaceId)}/${encodeURIComponent(backupId)}`, { method: "DELETE" })
}

export function backupDownloadUrl(workspaceId: string, backupId: string): string {
  return `${base(workspaceId)}/${encodeURIComponent(backupId)}/download`
}

/** What is in a backup file, before importing it. */
export function inspectBackup(file: Blob): Promise<{ manifest: ImportManifest & { files: number }; hasSecrets: boolean }> {
  return call("/api/workspaces/import/inspect", { method: "POST", body: file, headers: { "content-type": UCCHWS_CONTENT_TYPE } })
}

export function importBackup(
  file: Blob,
  options: { targetNodeId: string; secondaryNodeId?: string | null; name?: string; passphrase?: string; onDuplicate?: "replace" | "keep_both" },
): Promise<{ report: ImportReport }> {
  const query = new URLSearchParams({ targetNodeId: options.targetNodeId })
  if (options.secondaryNodeId) query.set("secondaryNodeId", options.secondaryNodeId)
  if (options.name) query.set("name", options.name)
  if (options.onDuplicate) query.set("onDuplicate", options.onDuplicate)
  const headers: Record<string, string> = { "content-type": UCCHWS_CONTENT_TYPE }
  if (options.passphrase) headers["x-backup-passphrase"] = encodeURIComponent(options.passphrase)
  return call(`/api/workspaces/import?${query}`, { method: "POST", body: file, headers })
}

export function triggerLabel(trigger: WorkspaceBackup["trigger"]): string {
  return trigger === "schedule" ? "Scheduled" : trigger === "pre_move" ? "Before a move" : "Manual"
}
