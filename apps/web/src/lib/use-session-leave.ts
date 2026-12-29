"use client"

import { useQuery } from "@tanstack/react-query"

import { qk } from "@/lib/query-keys"
import { useLiveResource } from "@/lib/realtime"
import { fetchSessionLeave, leaveStatus } from "@/lib/session-leave"

/** A session's last move to a computer or the cloud, kept current. */
export function useSessionLeave(hash: string | null, projectId: string) {
  const query = useQuery({
    queryKey: qk.delegation.leave(hash ?? ""),
    queryFn: () => fetchSessionLeave(hash!),
    enabled: hash !== null,
    retry: false,
    // Whether the other side can be reached is not announced: looked at again while it matters.
    refetchInterval: (q) => (q.state.data?.move && leaveStatus(q.state.data.move)?.open ? 5_000 : false),
  })
  useLiveResource("delegation", () => void (hash && query.refetch()), projectId)
  const move = query.data?.move ?? null
  return { move, status: move && leaveStatus(move), refetch: query.refetch }
}
