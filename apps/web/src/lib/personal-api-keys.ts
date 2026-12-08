/**
 * Personal API keys (Settings -> API access): tokens another app sends as
 * `Authorization: Bearer ucch_pat_...` to call the REST API as this account.
 * The token is returned once, by `createPersonalApiKey`, and never again.
 */

export type PersonalApiKeyAccess = "read" | "write"

export interface PersonalApiKey {
  id: string
  name: string
  prefix: string
  access: PersonalApiKeyAccess
  expiresAt: string | null
  lastUsedAt: string | null
  createdAt: string
}

async function fail(response: Response, fallback: string): Promise<never> {
  const body = (await response.json().catch(() => ({}))) as { error?: string }
  throw new Error(body.error ?? fallback)
}

export async function fetchPersonalApiKeys(): Promise<PersonalApiKey[]> {
  const response = await fetch("/api/api-keys", { credentials: "include", cache: "no-store" })
  if (!response.ok) await fail(response, "Could not load your API keys.")
  return ((await response.json()) as { keys: PersonalApiKey[] }).keys
}

export async function createPersonalApiKey(input: {
  name: string
  access: PersonalApiKeyAccess
  expiresInDays: number | null
}): Promise<{ key: PersonalApiKey; token: string }> {
  const response = await fetch("/api/api-keys", {
    method: "POST",
    credentials: "include",
    cache: "no-store",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  })
  if (!response.ok) await fail(response, "Could not create the API key.")
  return (await response.json()) as { key: PersonalApiKey; token: string }
}

export async function revokePersonalApiKey(id: string): Promise<void> {
  const response = await fetch(`/api/api-keys/${encodeURIComponent(id)}`, {
    method: "DELETE",
    credentials: "include",
  })
  if (!response.ok) await fail(response, "Could not revoke the API key.")
}
