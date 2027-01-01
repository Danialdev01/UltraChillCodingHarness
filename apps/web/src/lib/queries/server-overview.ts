"use client"

import { useQueries, useQuery } from "@tanstack/react-query"
import type { ServerOverview } from "@ucch/protocol"

import { fetchOverview } from "@/lib/database-tools-api"
import { qk } from "@/lib/query-keys"

/** Servers asked at the same time. Each is somebody's database, and some are far away. */
const AT_ONCE = 4
const TIMEOUT_MS = 10_000

let free = AT_ONCE
const waiting: (() => void)[] = []

async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  if (free > 0) free--
  else await new Promise<void>((resolve) => waiting.push(resolve))
  try {
    return await work()
  } finally {
    const next = waiting.shift()
    if (next) next()
    else free++
  }
}

/**
 * What a server says about itself and its databases. Persisted, so the last
 * known figures are on screen at once, and asked again on every visit.
 */
const overviewQuery = (connectionId: string) => ({
  queryKey: qk.database.overview(connectionId),
  queryFn: () =>
    inTurn(async (): Promise<ServerOverview> => {
      const timeout = AbortSignal.timeout(TIMEOUT_MS)
      try {
        return await fetchOverview(connectionId, timeout)
      } catch (error) {
        throw timeout.aborted ? new Error("No answer within 10 seconds.") : error
      }
    }),
  staleTime: 0,
  retry: false,
  meta: { persist: true },
})

export const useServerOverview = (connectionId: string) => useQuery(overviewQuery(connectionId))
export const useServerOverviews = (connectionIds: readonly string[]) => useQueries({ queries: connectionIds.map(overviewQuery) })

/** Uptime as a person would say it: the two largest units. */
export function uptimeText(seconds: number): string {
  const days = Math.floor(seconds / 86_400)
  const hours = Math.floor((seconds % 86_400) / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  return days > 0 ? `${days}d ${hours}h` : hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`
}
