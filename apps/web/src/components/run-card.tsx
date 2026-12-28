"use client"

import * as React from "react"
import {
  CheckIcon,
  CircleCheckBigIcon,
  HandIcon,
  ListChecksIcon,
  Loader2Icon,
  MinusIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  RepeatIcon,
  RotateCcwIcon,
  SquareIcon,
} from "lucide-react"
import type { RunFeature, RunProposal } from "@ucch/protocol"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { formatResume } from "@/lib/resume-time"
import {
  describeRunState,
  featureCounts,
  formatDuration,
  formatHours,
  formatUsd,
  proposalLines,
  spentSeconds,
  type RunView,
} from "@/lib/run-state"
import { cn } from "@/lib/utils"

/** Runs an action once at a time, with its error kept for the card to show. */
function useAction() {
  const [busy, setBusy] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const run = async (key: string, action: () => Promise<void>) => {
    if (busy) return
    setBusy(key)
    setError(null)
    try {
      await action()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }
  return { busy, error, run }
}

/** Now, every 30 s while `ticking`: the open session's time counts as it goes. */
function useNow(ticking: boolean): number {
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    if (!ticking) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [ticking])
  return now
}

export type RunControl = "run.pause" | "run.resume" | "run.stop"
export interface RunExtension {
  addHours?: number
  addUsd?: number
  addSessions?: number
}

/**
 * The run above the composer (plan15 L1): its goal, features passed out of
 * the total, time and cost against the budget, what it is doing or waiting
 * for, and the person's controls.
 */
export function RunCard({
  run,
  onControl,
  onExtend,
}: {
  run: RunView
  onControl: (type: RunControl) => Promise<void>
  onExtend: (extension: RunExtension) => Promise<void>
}) {
  const { busy, error, run: act } = useAction()
  const [extending, setExtending] = React.useState(run.waitReason === "budget")
  const [confirmStop, setConfirmStop] = React.useState(false)
  const now = useNow(run.sessionOpen)
  const { passing, total } = featureCounts(run)
  const seconds = spentSeconds(run, now)
  const { budget } = run
  const sessions = Math.max(run.spent.sessions, run.sessionIndex)
  const waiting = run.status === "waiting"
  const paused = run.status === "paused"
  const warn = waiting && run.waitReason !== "limit" && run.waitReason !== "cpu" && run.waitReason !== "restart" && run.waitReason !== "provider"

  React.useEffect(() => {
    if (run.waitReason === "budget") setExtending(true)
  }, [run.waitReason])

  return (
    <div
      role="status"
      aria-label="Run"
      data-testid="run-card"
      className={cn(
        "composer-glass flex flex-col gap-2 rounded-lg border px-3 py-2.5 text-xs",
        warn ? "border-warning/40" : paused ? "border-border" : "border-ucch-active/50",
      )}
    >
      <div className="flex items-start gap-2">
        {paused ? (
          <PauseIcon className="text-muted-foreground mt-0.5 size-3.5 shrink-0" />
        ) : waiting ? (
          <PauseIcon className={cn("mt-0.5 size-3.5 shrink-0", warn ? "text-warning" : "text-muted-foreground")} />
        ) : (
          <RepeatIcon className="text-ucch-active mt-0.5 size-3.5 shrink-0" />
        )}
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="line-clamp-2 font-medium" title={run.goal ?? undefined}>
            {run.goal ?? "Keep going until done"}
          </span>
          <span className="text-muted-foreground">
            {describeRunState(run)}
            {run.resumeAt && <> · continues at {formatResume(run.resumeAt)}</>}
            {run.waitDetail && <> · {run.waitDetail}</>}
          </span>
          <span className="text-muted-foreground tabular-nums">
            {total > 0 ? `${passing} of ${total} features passing` : "No feature list yet"}
            {" · "}
            {formatDuration(seconds)} of {formatHours(budget.maxHours)}
            {" · "}
            {budget.maxUsd === null ? `${formatUsd(run.spent.costUsd)} spent` : `${formatUsd(run.spent.costUsd)} of ${formatUsd(budget.maxUsd)}`}
            {" · "}
            session {sessions} of {budget.maxSessions}
            {run.partial && " · earlier history not loaded"}
          </span>
        </div>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {paused || waiting ? (
          <Button type="button" size="sm" variant="outline" className="h-7 gap-1.5 text-xs" disabled={busy !== null} onClick={() => void act("resume", () => onControl("run.resume"))}>
            {busy === "resume" ? <Loader2Icon className="size-3.5 animate-spin" /> : <PlayIcon className="size-3.5" />}
            Resume
          </Button>
        ) : null}
        {!paused && (
          <Button type="button" size="sm" variant="outline" className="h-7 gap-1.5 text-xs" disabled={busy !== null} onClick={() => void act("pause", () => onControl("run.pause"))}>
            {busy === "pause" ? <Loader2Icon className="size-3.5 animate-spin" /> : <PauseIcon className="size-3.5" />}
            Pause
          </Button>
        )}
        <Button type="button" size="sm" variant="outline" className="h-7 gap-1.5 text-xs" disabled={busy !== null} onClick={() => setExtending((open) => !open)} aria-expanded={extending}>
          <PlusIcon className="size-3.5" />
          Extend budget
        </Button>
        {confirmStop ? (
          <>
            <Button type="button" size="sm" variant="destructive" className="h-7 gap-1.5 text-xs" disabled={busy !== null} onClick={() => void act("stop", () => onControl("run.stop"))}>
              {busy === "stop" ? <Loader2Icon className="size-3.5 animate-spin" /> : <SquareIcon className="size-3.5" />}
              Stop the run for good
            </Button>
            <Button type="button" size="sm" variant="ghost" className="h-7 text-xs" disabled={busy !== null} onClick={() => setConfirmStop(false)}>
              Keep it
            </Button>
          </>
        ) : (
          <Button type="button" size="sm" variant="ghost" className="h-7 gap-1.5 text-xs" disabled={busy !== null} onClick={() => setConfirmStop(true)}>
            <SquareIcon className="size-3.5" />
            Stop
          </Button>
        )}
      </div>
      {extending && (
        <ExtendForm
          hasUsdCap={budget.maxUsd !== null}
          busy={busy === "extend"}
          onSubmit={(extension) =>
            void act("extend", async () => {
              await onExtend(extension)
              setExtending(false)
            })
          }
        />
      )}
      {error && <p className="text-destructive">{error}</p>}
    </div>
  )
}

/** Hours, dollars and sessions to add. A run with no money cap keeps none. */
function ExtendForm({ hasUsdCap, busy, onSubmit }: { hasUsdCap: boolean; busy: boolean; onSubmit: (extension: RunExtension) => void }) {
  const [hours, setHours] = React.useState("2")
  const [usd, setUsd] = React.useState(hasUsdCap ? "10" : "")
  const [sessions, setSessions] = React.useState("10")
  const positive = (value: string) => {
    const n = Number(value)
    return value.trim() && Number.isFinite(n) && n > 0 ? n : undefined
  }
  const extension: RunExtension = {
    ...(positive(hours) ? { addHours: positive(hours) } : {}),
    ...(hasUsdCap && positive(usd) ? { addUsd: positive(usd) } : {}),
    ...(positive(sessions) ? { addSessions: Math.round(positive(sessions)!) } : {}),
  }
  const empty = Object.keys(extension).length === 0
  const field = (label: string, value: string, set: (v: string) => void, step: string) => (
    <label className="text-muted-foreground flex items-center gap-1">
      +
      <Input
        type="number"
        inputMode="decimal"
        min="0"
        step={step}
        aria-label={`Add ${label}`}
        className="h-7 w-16 text-xs md:text-xs"
        value={value}
        disabled={busy}
        onChange={(e) => set(e.target.value)}
      />
      {label}
    </label>
  )
  return (
    <form
      className="flex flex-wrap items-center gap-x-3 gap-y-1.5"
      onSubmit={(e) => {
        e.preventDefault()
        if (!empty) onSubmit(extension)
      }}
    >
      {field("hours", hours, setHours, "0.5")}
      {hasUsdCap && field("USD", usd, setUsd, "1")}
      {field("sessions", sessions, setSessions, "1")}
      <Button type="submit" size="sm" className="h-7 text-xs" disabled={busy || empty}>
        {busy && <Loader2Icon className="animate-spin" />}
        Extend
      </Button>
    </form>
  )
}

const SOURCE_LABEL: Record<RunProposal["source"], string> = {
  planner: "The planner proposes this feature list",
  agent: "The agent proposes changes to the feature list",
  plan: "Feature list imported from the plan",
  tasks: "Feature list imported from the Tasks board",
  person: "Changes to the feature list",
}

/**
 * The approval diff card (plan15 L2): a proposed feature list, or changes
 * to it, that wait for the person. Approve applies them as proposed.
 */
export function RunApprovalCard({
  run,
  proposal,
  onDecide,
}: {
  run: RunView
  proposal: RunProposal
  onDecide: (approve: boolean) => Promise<void>
}) {
  const { busy, error, run: act } = useAction()
  const lines = proposalLines(run, proposal)
  const count = (op: string) => lines.filter((line) => line.op === op).length
  const summary = [
    count("add") && `${count("add")} added`,
    count("edit") && `${count("edit")} edited`,
    count("remove") && `${count("remove")} removed`,
  ].filter(Boolean).join(", ")
  return (
    <div
      role="alertdialog"
      aria-label="Approve the feature list"
      data-testid="run-approval"
      className="border-ucch-active/50 composer-glass flex flex-col gap-2 rounded-lg border px-3 py-2.5 text-xs"
    >
      <div className="flex items-start gap-2">
        <ListChecksIcon className="text-ucch-active mt-0.5 size-3.5 shrink-0" />
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="font-medium">{SOURCE_LABEL[proposal.source]}</span>
          <span className="text-muted-foreground">{summary || "No changes"}. The run carries on once you approve.</span>
        </div>
      </div>
      <ul className="flex max-h-56 flex-col gap-1 overflow-y-auto pr-1">
        {lines.map((line) => {
          const Icon = line.op === "add" ? PlusIcon : line.op === "edit" ? PencilIcon : MinusIcon
          return (
            <li key={`${line.op}:${line.featureId}`} className="flex items-start gap-1.5">
              <Icon
                className={cn(
                  "mt-0.5 size-3.5 shrink-0",
                  line.op === "add" ? "text-success" : line.op === "remove" ? "text-destructive" : "text-muted-foreground",
                )}
                aria-label={line.op === "add" ? "Added" : line.op === "edit" ? "Edited" : "Removed"}
              />
              <div className="flex min-w-0 flex-col">
                <span className={cn(line.op === "remove" && "line-through")}>{line.title}</span>
                {line.details.map((detail, i) => (
                  <span key={i} className="text-muted-foreground break-words">
                    {detail}
                  </span>
                ))}
              </div>
            </li>
          )
        })}
      </ul>
      <div className="flex flex-wrap gap-1.5">
        <Button type="button" size="sm" className="h-7 gap-1.5 text-xs" disabled={busy !== null} onClick={() => void act("approve", () => onDecide(true))}>
          {busy === "approve" ? <Loader2Icon className="size-3.5 animate-spin" /> : <CheckIcon className="size-3.5" />}
          Approve
        </Button>
        <Button type="button" size="sm" variant="outline" className="h-7 text-xs" disabled={busy !== null} onClick={() => void act("decline", () => onDecide(false))}>
          {busy === "decline" && <Loader2Icon className="size-3.5 animate-spin" />}
          Decline
        </Button>
      </div>
      {error && <p className="text-destructive">{error}</p>}
    </div>
  )
}

/**
 * Every feature only the person can settle, in one card (plan15 L2): never
 * one card per item. Mark passing once checked by hand, or reopen it for
 * another session.
 */
export function RunNeedsPersonCard({
  features,
  onSettle,
}: {
  features: readonly RunFeature[]
  onSettle: (featureId: string, status: "open" | "passing") => Promise<void>
}) {
  const { busy, error, run: act } = useAction()
  return (
    <div
      role="alertdialog"
      aria-label="Features that need you"
      data-testid="run-needs-person"
      className="border-warning/40 composer-glass flex flex-col gap-2 rounded-lg border px-3 py-2.5 text-xs"
    >
      <div className="flex items-start gap-2">
        <HandIcon className="text-warning mt-0.5 size-3.5 shrink-0" />
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="font-medium">
            {features.length === 1 ? "1 feature needs you" : `${features.length} features need you`}
          </span>
          <span className="text-muted-foreground">They cannot be done or checked here. Mark one passing once you have checked it, or reopen it for another session.</span>
        </div>
      </div>
      <ul className="flex max-h-56 flex-col gap-1.5 overflow-y-auto pr-1">
        {features.map((feature) => {
          const reason = feature.notes.findLast((note) => note.by !== "person")?.text
          return (
            <li key={feature.id} className="flex flex-wrap items-start gap-x-2 gap-y-1">
              <div className="flex min-w-0 flex-1 flex-col">
                <span>{feature.title}</span>
                {(reason || feature.requires.length > 0) && (
                  <span className="text-muted-foreground break-words">
                    {reason ?? `Needs ${feature.requires.join(", ")}`}
                  </span>
                )}
              </div>
              <div className="flex shrink-0 gap-1">
                <Button type="button" size="sm" variant="outline" className="h-7 gap-1.5 text-xs" disabled={busy !== null} onClick={() => void act(`pass:${feature.id}`, () => onSettle(feature.id, "passing"))}>
                  {busy === `pass:${feature.id}` ? <Loader2Icon className="size-3.5 animate-spin" /> : <CircleCheckBigIcon className="size-3.5" />}
                  Mark passing
                </Button>
                <Button type="button" size="sm" variant="ghost" className="h-7 gap-1.5 text-xs" disabled={busy !== null} onClick={() => void act(`open:${feature.id}`, () => onSettle(feature.id, "open"))}>
                  {busy === `open:${feature.id}` ? <Loader2Icon className="size-3.5 animate-spin" /> : <RotateCcwIcon className="size-3.5" />}
                  Reopen
                </Button>
              </div>
            </li>
          )
        })}
      </ul>
      {error && <p className="text-destructive">{error}</p>}
    </div>
  )
}
