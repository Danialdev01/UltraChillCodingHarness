"use client"

import { useQuery } from "@tanstack/react-query"

import { qk } from "@/lib/query-keys"

/** Settings → Preferences: whether each session the person starts gets a branch of its own. */
export async function fetchSessionBranches(): Promise<boolean> {
  const response = await fetch("/api/settings", { credentials: "include" })
  if (!response.ok) throw new Error("Could not load settings.")
  return ((await response.json()) as { sessionBranches?: boolean }).sessionBranches === true
}

export function useSessionBranches(enabled = true) {
  return useQuery({ queryKey: qk.sessionBranches, queryFn: fetchSessionBranches, enabled, networkMode: "always" })
}
