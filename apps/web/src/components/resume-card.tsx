"use client"

import * as React from "react"
import { ClockIcon, Loader2Icon, PauseIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { ScheduledResume } from "@ucch/protocol"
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
      className="border-border bg-muted/40 flex flex-col gap-2 rounded-lg border px-3 py-2.5 text-xs"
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
  frozen,
  onResumeNow,
  onCancel,
}: {
  reason: "cpu" | "memory" | "restart"
  /** The turn is still open, frozen; otherwise it waits to continue. */
  frozen: boolean
  onResumeNow: () => Promise<void>
  /** Drops the pending continue. Absent for a frozen turn: Stop does that. */
  onCancel?: () => Promise<void>
}) {
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const run = async (action: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await action()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  const text =
    reason === "restart"
      ? "The server restarted during this turn. Nothing was lost; it continues by itself in a moment."
      : frozen
        ? `Paused: the server is at its ${reason === "memory" ? "memory" : "CPU"} limit. It resumes by itself once there is room.`
        : `Paused: the server was at its ${reason === "memory" ? "memory" : "CPU"} limit. It continues on the same session once there is room.`
  return (
    <div
      role="status"
      data-testid="paused-card"
      className="border-warning/40 bg-warning/10 flex flex-col gap-2 rounded-lg border px-3 py-2.5 text-xs"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
        <PauseIcon className="text-warning size-3.5 shrink-0" />
        <span className="min-w-0 flex-1">{text}</span>
        <div className="flex flex-wrap gap-1.5">
          <Button type="button" size="sm" variant="outline" className="h-7 text-xs" disabled={busy} onClick={() => void run(onResumeNow)}>
            {busy && <Loader2Icon className="animate-spin" />}
            Resume now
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
