"use client"

import * as React from "react"
import { useQueryClient } from "@tanstack/react-query"
import { ClockIcon, Loader2Icon, PauseIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { ScheduledResume } from "@ucch/protocol"
import { usePausedSession } from "@/lib/queries/workspace-sessions"
import { qk } from "@/lib/query-keys"
import { describePause } from "@/lib/session-sidebar"
import { formatResume, fromLocalInput, toLocalInput } from "@/lib/resume-time"

/** A time to carry on at, with the button that sets it. */
export function ResumeTimeField({
  initial,
  busy,
  label,
  onSubmit,
}: {
  initial: number
  busy: boolean
  label: string
  onSubmit: (at: string) => void
}) {
  const [value, setValue] = React.useState(() => toLocalInput(initial))
  const at = fromLocalInput(value)
  return (
    <form
      className="flex flex-wrap items-center gap-1.5"
      onSubmit={(e) => {
        e.preventDefault()
        if (at) onSubmit(at)
      }}
    >
      <Input
        type="datetime-local"
        aria-label="Continue at"
        className="h-7 w-auto text-xs md:text-xs"
        value={value}
        min={toLocalInput(Date.now())}
        disabled={busy}
        onChange={(e) => setValue(e.target.value)}
      />
      <Button type="submit" size="sm" className="h-7 text-xs" disabled={busy || !at}>
        {busy && <Loader2Icon className="animate-spin" />}
        {label}
      </Button>
    </form>
  )
}

/** A session waiting to carry on after a usage limit: when, and the ways to change that. */
export function ResumeCard({
  resume,
  harness,
  onUpdate,
}: {
  resume: ScheduledResume
  harness: string
  /** A new time, or null to cancel. */
  onUpdate: (resumeId: string, at: string | null) => Promise<void>
}) {
  const [busy, setBusy] = React.useState(false)
  const [editing, setEditing] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  const update = async (at: string | null) => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await onUpdate(resume.resumeId, at)
      setEditing(false)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      role="status"
      data-testid="resume-card"
      className="border-border composer-glass flex flex-col gap-2 rounded-lg border px-3 py-2.5 text-xs"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
        <ClockIcon className="text-muted-foreground size-3.5 shrink-0" />
        <span className="min-w-0 flex-1">
          Continues on {harness} at <span className="font-medium">{formatResume(resume.at)}</span>
        </span>
        <div className="flex flex-wrap gap-1.5">
          <Button type="button" size="sm" variant="outline" className="h-7 text-xs" disabled={busy} onClick={() => void update(new Date().toISOString())}>
            Continue now
          </Button>
          <Button type="button" size="sm" variant="outline" className="h-7 text-xs" disabled={busy} onClick={() => setEditing((open) => !open)}>
            Change time
          </Button>
          <Button type="button" size="sm" variant="ghost" className="h-7 text-xs" disabled={busy} onClick={() => void update(null)}>
            Cancel
          </Button>
        </div>
      </div>
      {editing && <ResumeTimeField initial={Date.parse(resume.at)} busy={busy} label="Set time" onSubmit={(at) => void update(at)} />}
      {error && <p className="text-destructive">{error}</p>}
    </div>
  )
}

/**
 * A session paused for the server's resources (plan6): its turn frozen
 * while CPU is at the limit, or stopped (for memory, or by a restart) and
 * waiting to continue on its own session. Either continues by itself;
 * "Resume now" overrides the limits once.
 */
export function PausedCard({
  reason,
  detail,
  frozen,
  onResumeNow,
  onCancel,
}: {
  /** Null when only the session list says it is paused, and not why. */
  reason: "cpu" | "memory" | "restart" | "provider" | null
  /** What to say instead of the reason's own line. */
  detail?: string
  /** The turn is still open, frozen; otherwise it waits to continue. */
  frozen: boolean
  /** `over`: the server has nothing paused any more. */
  onResumeNow: () => Promise<"resumed" | "over">
  /** Drops the pending continue. Absent for a frozen turn: Stop does that. */
  onCancel?: () => Promise<void>
}) {
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [over, setOver] = React.useState(false)
  const run = async (action: () => Promise<"resumed" | "over" | void>) => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      if ((await action()) === "over") setOver(true)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  if (over) return null
  const text = detail ?? describePause(reason, frozen)
  return (
    <div
      role="status"
      data-testid="paused-card"
      className="border-warning/40 composer-glass flex flex-col gap-2 rounded-lg border px-3 py-2.5 text-xs"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
        <PauseIcon className="text-warning size-3.5 shrink-0" />
        <span className="min-w-0 flex-1">{text}</span>
        <div className="flex flex-wrap gap-1.5">
          <Button type="button" size="sm" variant="outline" className="h-7 text-xs" disabled={busy} onClick={() => void run(onResumeNow)}>
            {busy && <Loader2Icon className="animate-spin" />}
            {reason === "provider" ? "Try now" : "Resume now"}
          </Button>
          {onCancel && (
            <Button type="button" size="sm" variant="ghost" className="h-7 text-xs" disabled={busy} onClick={() => void run(onCancel)}>
              Cancel
            </Button>
          )}
        </div>
      </div>
      {error && <p className="text-destructive">{error}</p>}
    </div>
  )
}

/**
 * The paused card for a session its sidebar card calls paused while the
 * chat's own events say nothing of it. Nothing when the sidebar does not,
 * or when the chat saw the turn end (`finished`): then it is the list that is
 * behind, and it is read again.
 */
export function PausedBySidebar({
  workspaceId,
  threadId,
  finished,
  onResumeNow,
}: {
  workspaceId: string
  threadId: string
  finished: boolean
  onResumeNow: () => Promise<"resumed" | "over">
}) {
  const session = usePausedSession(workspaceId, threadId)
  const queryClient = useQueryClient()
  const behind = Boolean(session) && finished
  React.useEffect(() => {
    if (behind) void queryClient.invalidateQueries({ queryKey: qk.sessions.workspace(workspaceId, true) })
  }, [behind, queryClient, workspaceId])
  if (!session || finished) return null
  return <PausedCard reason={session.pausedFor ?? null} frozen={session.status === "paused"} onResumeNow={onResumeNow} />
}
