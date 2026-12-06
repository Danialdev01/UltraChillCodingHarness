"use client"

import { useQuery } from "@tanstack/react-query"
import { CONTEXT_HANDOFF_PERCENT_DEFAULT, handoffRatioOf } from "@ucch/protocol/plain"

import { qk } from "@/lib/query-keys"

/** The Auto handoff preference as `GET /api/settings` reports it. */
export interface ContextHandoffSetting {
  /** The percent in force: the account's choice, or the default. */
  percent: number
  /** Whether the account chose it, rather than the default showing through. */
  chosen: boolean
}

export async function fetchContextHandoff(): Promise<ContextHandoffSetting> {
  const response = await fetch("/api/settings", { credentials: "include" })
  if (!response.ok) throw new Error("Could not load settings.")
  const body = (await response.json()) as { contextHandoffPercent?: number; contextHandoffChosen?: boolean }
  return { percent: body.contextHandoffPercent ?? CONTEXT_HANDOFF_PERCENT_DEFAULT, chosen: body.contextHandoffChosen ?? false }
}

/** Sets it, or with null goes back to the default. */
export async function saveContextHandoff(percent: number | null): Promise<ContextHandoffSetting> {
  const response = await fetch("/api/settings/context-handoff", {
    method: "PUT",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ percent }),
  })
  const body = (await response.json().catch(() => ({}))) as {
    contextHandoffPercent?: number
    contextHandoffChosen?: boolean
    error?: string
  }
  if (!response.ok) throw new Error(body.error ?? `save failed: ${response.status}`)
  return { percent: body.contextHandoffPercent ?? CONTEXT_HANDOFF_PERCENT_DEFAULT, chosen: body.contextHandoffChosen ?? false }
}

export const contextHandoffQuery = {
  queryKey: [...qk.accountSettings(), "context-handoff"] as const,
  queryFn: fetchContextHandoff,
  staleTime: 60_000,
}

/** Where the server compacts this account's sessions between turns, as a share of the window. */
export function useContextHandoffRatio(): number {
  const { data } = useQuery(contextHandoffQuery)
  return handoffRatioOf(data?.percent ?? null)
}
