import type { AddressCheck, ServerAddressView, SetupState } from "@ucch/protocol"

/** First setup (`/setup`) and the server's address (Admin → Integrations). */
async function call<T>(url: string, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method,
    credentials: "include",
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  })
  const data = (await response.json().catch(() => null)) as (T & { error?: string }) | null
  if (response.status === 429) throw new Error("Too many tries. Wait a minute, then try again.")
  if (!response.ok || !data) throw new Error(data?.error ?? "Could not reach the server. Try again.")
  return data
}

export const fetchSetup = () => call<SetupState>("/api/setup")
export const checkSetupAddress = (code: string, origin: string) => call<AddressCheck>("/api/setup/check", "POST", { code, origin })
export const finishSetup = (input: { code: string; origin: string; email?: string; password?: string }) =>
  call<{ origin: string }>("/api/setup", "POST", input)

export const fetchServerAddress = () => call<ServerAddressView>("/api/server/address")
export const checkServerAddress = (origin: string) => call<AddressCheck>("/api/server/address/check", "POST", { origin })
export const saveServerAddress = (origin: string) => call<ServerAddressView>("/api/server/address", "PATCH", { origin })
