import type { ConnectSettingsPatch, ConnectView, PairingAccess } from "@ucch/protocol"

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
