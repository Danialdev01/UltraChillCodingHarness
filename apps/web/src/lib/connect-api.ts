import type {
  ConnectSettingsPatch,
  ConnectView,
  PairingAccess,
  PendingDeviceSignIn,
  PersonalDevice,
  UpdatePersonalDevice,
} from "@ucch/protocol"

/**
 * UCCH Connect over the API (plan9): Settings → Admin → Remote access,
 * pairing a device, and approving a new one.
 */

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message)
  }
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    credentials: "include",
    cache: "no-store",
    ...init,
    headers: init.body ? { "content-type": "application/json", ...init.headers } : init.headers,
  })
  const body = (await response.json().catch(() => ({}))) as { error?: string; code?: string }
  if (!response.ok) throw new ApiError(body.error ?? `request failed (${response.status})`, response.status, body.code)
  return body as T
}

/** Whether an error asks for the password again (`REAUTH_REQUIRED`). */
export function needsReauth(error: unknown): boolean {
  return error instanceof ApiError && error.code === "REAUTH_REQUIRED"
}

// -- Settings → Admin → Remote access -----------------------------------------

export function fetchConnect(): Promise<ConnectView> {
  return call<ConnectView>("/api/admin/connect")
}

export function saveConnect(patch: ConnectSettingsPatch): Promise<ConnectView> {
  return call<ConnectView>("/api/admin/connect", { method: "PUT", body: JSON.stringify(patch) })
}

export function startConnect(): Promise<ConnectView> {
  return call<ConnectView>("/api/admin/connect/start", { method: "POST" })
}

export function stopConnect(): Promise<ConnectView> {
  return call<ConnectView>("/api/admin/connect/stop", { method: "POST" })
}

export async function signOutRemoteDevices(): Promise<number> {
  return (await call<{ signedOut: number }>("/api/admin/connect/sign-out-remote", { method: "POST" })).signedOut
}

// -- Pairing -------------------------------------------------------------------

export interface Pairing {
  id: string
  /** The link to open on the new device; the token is in its fragment. */
  url: string
  access: PairingAccess
  expiresAt: string
  /** False when the link points at a local address another device cannot reach. */
  reachableRemotely: boolean
}

export function createPairing(access: PairingAccess, label?: string): Promise<Pairing> {
  return call<Pairing>("/api/account/pairings", { method: "POST", body: JSON.stringify({ access, label: label || undefined }) })
}

export function fetchPairing(id: string): Promise<{ id: string; usedAt: string | null; expiresAt: string }> {
  return call(`/api/account/pairings/${encodeURIComponent(id)}`)
}

export async function cancelPairing(id: string): Promise<void> {
  await call(`/api/account/pairings/${encodeURIComponent(id)}`, { method: "DELETE" })
}

/** Spends a pairing link's token; the session cookie arrives with the answer. */
export async function redeemPairing(token: string): Promise<void> {
  await call("/api/pair/redeem", { method: "POST", body: JSON.stringify({ token }) })
}

// -- Approving new devices -------------------------------------------------------

export type ApprovalStatus =
  | { state: "approved" }
  | { state: "pending"; code: string; expiresAt: string }
  | { state: "signed_out" }

export function fetchApprovalStatus(): Promise<ApprovalStatus> {
  return call<ApprovalStatus>("/api/auth/approval-status")
}

export async function approveDeviceByCode(code: string): Promise<void> {
  await call("/api/account/devices/approve", { method: "POST", body: JSON.stringify({ code }) })
}

export async function approveDevice(id: string): Promise<void> {
  await call(`/api/account/devices/${encodeURIComponent(id)}/approve`, { method: "POST" })
}

export async function signOut(): Promise<void> {
  await call("/api/auth/logout", { method: "POST" })
}

// -- UCCH Native desktops (plan14 §1) ------------------------------------------

/** What a desktop asking to sign in with this code says about itself. */
export function fetchPendingDeviceSignIn(code: string): Promise<PendingDeviceSignIn> {
  return call<PendingDeviceSignIn>(`/api/nodes/device/pending?code=${encodeURIComponent(code)}`)
}

export async function approveDeviceSignIn(code: string): Promise<PersonalDevice> {
  return (await call<{ device: PersonalDevice }>("/api/nodes/device/approve", { method: "POST", body: JSON.stringify({ code }) })).device
}

export async function denyDeviceSignIn(code: string): Promise<void> {
  await call("/api/nodes/device/deny", { method: "POST", body: JSON.stringify({ code }) })
}

export async function fetchDeviceNodes(): Promise<PersonalDevice[]> {
  return (await call<{ devices: PersonalDevice[] }>("/api/account/device-nodes")).devices
}

export async function updateDeviceNode(id: string, patch: UpdatePersonalDevice): Promise<PersonalDevice> {
  return (await call<{ device: PersonalDevice }>(`/api/account/device-nodes/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) })).device
}

export async function signOutDeviceNode(id: string): Promise<void> {
  await call(`/api/account/device-nodes/${encodeURIComponent(id)}`, { method: "DELETE" })
}

export interface DeviceTotal {
  nodeId: string
  name: string
  tokens: number
  requests: number
  costUsd: number
  sessions: number
  timeSpentMs: number
}

export function deviceUsage(days: number) {
  return call<{ since: string; devices: DeviceTotal[] }>(`/api/account/device-usage?days=${days}`)
}

export interface NativeStub {
  projectId: string
  name: string
  remoteControl: boolean
  device: { id: string; name: string; online: boolean }
}

export function nativeProjects() {
  return call<{ projects: NativeStub[] }>("/api/account/native-projects")
}

export interface SyncState {
  mode: "cloud" | "sync" | "native"
  devices: { nodeId: string; name: string; state: string; behind?: number }[]
  conflicts: { path: string; conflictPath: string }[]
  runnerNodeId?: string | null
  interrupted?: boolean
}

export type SyncAction =
  | { action: "enable"; nodeId: string; workspaceId: string }
  | { action: "clone"; nodeId: string; localPath: string }
  | { action: "detach" | "remove"; nodeId: string }
  | { action: "runner"; nodeId: string | null; threadId: string }
  | { action: "mine" | "theirs" | "discard"; conflictPath: string }

const projectApi = (hash: string) => `/api/projects/${encodeURIComponent(hash)}`

export function readSync(hash: string, threadId?: string) {
  return call<SyncState>(`${projectApi(hash)}/sync${threadId ? "?threadId=" + encodeURIComponent(threadId) : ""}`)
}

export function changeSync(hash: string, action: SyncAction) {
  return call<unknown>(`${projectApi(hash)}/sync`, { method: "POST", body: JSON.stringify(action) })
}

export function remoteControl(hash: string, enabled?: boolean) {
  return call<{ enabled: boolean }>(`${projectApi(hash)}/remote-control`, enabled === undefined ? {} :
    { method: "PATCH", body: JSON.stringify({ enabled }) })
}

export async function openRemote(stub: NativeStub) {
  const { url } = await call<{ url: string }>(`/api/account/native-projects/${encodeURIComponent(stub.projectId)}/open`, {
    method: "POST", body: JSON.stringify({ nodeId: stub.device.id }),
  })
  const target = new URL(url, location.origin)
  if (!url || target.origin !== location.origin) throw new Error("Invalid remote project address.")
  location.assign(target.href)
}
