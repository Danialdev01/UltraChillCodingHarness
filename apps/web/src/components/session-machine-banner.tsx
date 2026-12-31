"use client"

import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { LaptopIcon, Loader2Icon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { fetchSessionDelegation, finishSessionDelegation } from "@/lib/delegation-api"
import { sessionStatus } from "@/lib/delegation-text"
import { qk } from "@/lib/query-keys"
import { useLiveResource } from "@/lib/realtime"
import { cn } from "@/lib/utils"

/** Over the message box of a session that runs on the person's own computer: how it is there, what waits for it, and how to end it. */
export function SessionMachineBanner({ hash, projectId }: { hash: string; projectId: string }) {
  const query = useQuery({
    queryKey: qk.delegation.session(hash),
    queryFn: () => fetchSessionDelegation(hash),
    // Whether the computer is online is not announced: looked at again while it matters.
    refetchInterval: (q) => (q.state.data && sessionStatus(q.state.data).open ? 15_000 : false),
  })
  useLiveResource("delegation", () => void query.refetch(), projectId)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const d = query.data
  if (!d || (d.kind !== "session" && d.kind !== "place")) return null
  const inFolder = d.kind === "place"
  const status = sessionStatus(d)
  const waiting = inFolder && !d.online ? d.queued : []
  // In its own folder and online, there is nothing to say that the conversation and the dot do not.
  if (inFolder && status.tone === "quiet" && waiting.length === 0) return null
  const finish = async () => {
    setBusy(true)
    setError(null)
    try {
      await finishSessionDelegation(hash)
      await query.refetch()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="bg-card/60 flex flex-col gap-2 rounded-lg border px-3 py-2 text-xs" data-testid="session-machine">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <LaptopIcon className={cn("size-3.5 shrink-0", status.tone === "wait" ? "text-warning" : status.tone === "bad" ? "text-destructive" : "text-muted-foreground")} aria-hidden />
        <p role="status" className={cn("min-w-0 flex-1 break-words", status.tone === "bad" && "text-destructive")}>{status.text}</p>
        {!inFolder && status.open && d.mine && (
          <Button size="sm" variant="outline" className="h-7 text-xs" disabled={busy} onClick={() => void finish()} title="Ends the session there and puts its changes on a branch here">
            {busy && <Loader2Icon className="animate-spin" />}
            Finish and bring changes back
          </Button>
        )}
      </div>
      {waiting.map((text, i) => (
        <div key={i} className="flex min-w-0 items-baseline gap-2 border-t pt-2" data-testid="queued-message">
          <span className="text-warning shrink-0">Waiting for {d.machine}</span>
          <p className="text-muted-foreground max-h-24 min-w-0 flex-1 overflow-y-auto break-words whitespace-pre-wrap">{text}</p>
        </div>
      ))}
      {d.task && waiting.length === 0 && <p className="text-muted-foreground max-h-24 overflow-y-auto break-words whitespace-pre-wrap">{d.task}</p>}
      {d.branch && d.base && <p className="text-muted-foreground font-mono break-all">git cherry-pick {d.base.slice(0, 12)}..{d.branch}</p>}
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </div>
  )
}
