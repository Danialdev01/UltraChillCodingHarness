import type { ComputerHarness, DelegationAccess, DelegationGrant, SessionDelegation } from "@ucch/protocol"

import { ApiError } from "@/lib/connect-api"

/**
 * Work on a person's own computer (plan17 D5): what a computer allows, which
 * only its desktop app can set; sessions started there from here; and how
 * such a session is doing.
 */

export async function call<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    credentials: "include",
    cache: "no-store",
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  })
  const answer = (await response.json().catch(() => ({}))) as { error?: string; code?: string }
  if (!response.ok) throw new ApiError(answer.error ?? `request failed (${response.status})`, response.status, answer.code)
  return answer as T
}

export interface Computer {
  id: string
  name: string
  online: boolean
  /** Its UCCH is new enough. */
  delegates: boolean
  /** It can work directly in a project's own folder. Absent from an older server. */
  places?: boolean
  /** What sessions there can run on, by the sign-ins that computer has; empty until it has said. */
  harnesses?: ComputerHarness[]
  abilities: string[]
}

export const fetchComputers = () => call<{ computers: Computer[] }>("/api/account/computers").then((r) => r.computers)
export const startComputerSession = (projectHash: string, input: { nodeId: string; text: string; title?: string; provider?: string; model?: string }) =>
  call<{ hash: string; threadId: string }>(`/api/projects/${encodeURIComponent(projectHash)}/computer-sessions`, "POST", input)

export const fetchDeviceGrants = (nodeId: string) => call<{ grants: DelegationGrant[] }>(`/api/account/device-nodes/${encodeURIComponent(nodeId)}/grants`).then((r) => r.grants)
export const revokeDeviceGrant = (nodeId: string, grantId: string) => call(`/api/account/device-nodes/${encodeURIComponent(nodeId)}/grants`, "POST", { revoke: grantId })

export const fetchSessionDelegation = (hash: string) => call<{ delegation: SessionDelegation | null }>(`/api/sessions/${encodeURIComponent(hash)}/delegation`).then((r) => r.delegation)
export const finishSessionDelegation = (hash: string) => call(`/api/sessions/${encodeURIComponent(hash)}/delegation/finish`, "POST", {})

// -- On the computer itself --

export interface HostedWork {
  id: string
  title: string
  kind: "task" | "session" | "move"
  state: string
  access: DelegationAccess
  project: string
  projectId: string | null
  from: string | null
  bytes: number | null
  until: string | null
  hash: string | null
}
export interface OwnGrant {
  id: string
  projectId: string | null
  projectName: string | null
  access: DelegationAccess
  askEachTime: boolean
  remoteApproval: boolean
  maxConcurrent: number
  expiresAt: string
}
export interface ComputerWork {
  enabled: boolean
  signedIn: boolean
  grants: OwnGrant[]
  projects: { id: string; name: string }[]
  waiting: HostedWork[]
  running: HostedWork[]
}

export const fetchComputerWork = () => call<ComputerWork>("/api/native/delegation")
export const disallowWork = (id: string) => call(`/api/native/delegation/grants/${id}`, "DELETE")
export const stopWork = (id?: string) => call("/api/native/delegation/stop", "POST", id ? { id } : {})
