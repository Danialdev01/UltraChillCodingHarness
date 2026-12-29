"use client"

import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { Loader2Icon, TruckIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { qk } from "@/lib/query-keys"
import { useLiveResource } from "@/lib/realtime"
import { fetchSessionMove, isMoving, stopSessionMove } from "@/lib/session-move"

/** Over the message box while a session moves to another server, or when its last move failed. */
export function SessionMoveBanner({ hash, projectId }: { hash: string; projectId: string }) {
  const query = useQuery({
    queryKey: qk.placement.session(hash),
    queryFn: () => fetchSessionMove(hash),
    retry: false,
    refetchInterval: (q) => (isMoving(q.state.data?.progress ?? null) ? 2_000 : false),
  })
  useLiveResource("session_placement", () => void query.refetch(), projectId)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [hidden, setHidden] = React.useState<string | null>(null)
  const progress = query.data?.progress ?? null
  const moving = isMoving(progress)
  if (!progress || (!moving && progress.phase !== "failed") || (!moving && hidden === progress.message)) return null

  const stop = async () => {
    setBusy(true)
    setError(null)
    try {
      await stopSessionMove(hash)
      await query.refetch()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="bg-card/60 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border px-3 py-2 text-xs" data-testid="session-move">
      {moving ? <Loader2Icon className="text-muted-foreground size-3.5 shrink-0 animate-spin" aria-hidden /> : <TruckIcon className="text-destructive size-3.5 shrink-0" aria-hidden />}
      <p role="status" className="min-w-0 flex-1 break-words">
        {moving ? progress.message : `This session was not moved. ${progress.message}`}
      </p>
      {moving && query.data?.canMove && progress.phase !== "swap" && (
        <Button size="sm" variant="outline" className="h-7 text-xs" disabled={busy} onClick={() => void stop()}>
          Stop the move
        </Button>
      )}
      {!moving && (
        <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setHidden(progress.message)}>
          Dismiss
        </Button>
      )}
      {error && <p role="alert" className="text-destructive w-full">{error}</p>}
    </div>
  )
}
