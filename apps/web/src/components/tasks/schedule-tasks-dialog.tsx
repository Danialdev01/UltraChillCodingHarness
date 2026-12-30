"use client"

import * as React from "react"
import { CalendarClockIcon, CpuIcon } from "lucide-react"
import { TASK_AUTO_RUN_USAGE_LIMIT, describeSchedule } from "@ucch/protocol/plain"
import type { Task, TaskRunSchedule } from "@ucch/protocol"

import { Callout, FIELD, FormDialog, FormDialogFooter, FormField, PopoverSelect } from "@/components/form-dialog"
import { HARNESS_CHOICES, HarnessCards, type HarnessChoice } from "@/components/new-session-dialog"
import { useProviders } from "@/components/provider-picker"
import { providerBlocker } from "@/lib/providers-api"
import { qk } from "@/lib/query-keys"
import { useToast } from "@/lib/realtime"
import { defaultStart, defaultWindow, schedulePatch, toLocalInput, type TaskAgent } from "@/lib/task-schedule"
import { updateTask } from "@/lib/tasks-api"
import { useInvalidate } from "@/lib/use-invalidate"
import { cn } from "@/lib/utils"
import { WindowEditor } from "./task-work"

type When = "at" | "now" | "window"

const plural = (n: number) => `${n} task${n === 1 ? "" : "s"}`

/**
 * When several planned tasks start by themselves. At that time the server
 * opens a new session for each one and an agent works on it, with nobody at
 * the keyboard. Tasks a person has are handed to the agent chosen here;
 * those that already have an agent keep it.
 */
export function ScheduleTasksDialog({
  tasks,
  onClose,
  onScheduled,
}: {
  tasks: readonly Task[]
  onClose: () => void
  /** The ones the server took; any it refused are still to be scheduled. */
  onScheduled: (ids: readonly string[]) => void
}) {
  const { cards, defaultProvider } = useProviders()
  const invalidate = useInvalidate()
  const toast = useToast()
  const [when, setWhen] = React.useState<When>("at")
  const [at, setAt] = React.useState(() => toLocalInput(defaultStart()))
  const [recurring, setRecurring] = React.useState(defaultWindow)
  const [picked, setPicked] = React.useState<HarnessChoice | null>(null)
  const [model, setModel] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  const usable = HARNESS_CHOICES.filter((id) => cards?.[id] && !providerBlocker(cards[id]))
  const provider = picked ?? usable.find((id) => id === defaultProvider) ?? usable[0] ?? null
  const models = (provider && cards?.[provider]?.models) || []
  const handedOver = tasks.filter((t) => t.assignee?.kind !== "agent").length
  const projects = new Set(tasks.map((t) => t.project?.id)).size

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (busy) return
    let schedule: TaskRunSchedule
    if (when === "at") {
      const start = new Date(at)
      if (Number.isNaN(start.getTime())) return setError("Choose a date and time.")
      if (start.getTime() <= Date.now()) return setError("That time has passed. Choose a later one, or Now.")
      schedule = { kind: "at", at: start.toISOString() }
    } else schedule = when === "now" ? { kind: "now" } : recurring
    if (handedOver > 0 && !provider) return
    const agent: TaskAgent | null = provider ? { kind: "agent", provider, model: model || null } : null

    setBusy(true)
    setError(null)
    const done: string[] = []
    const refused: string[] = []
    // One after the other: a task to run now joins its project's queue as it is saved.
    for (const task of tasks) {
      try {
        await updateTask(task.id, schedulePatch(task, agent, schedule))
        done.push(task.id)
      } catch (e) {
        refused.push(`“${task.title}”: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    setBusy(false)
    invalidate(qk.tasks.all)
    if (done.length > 0) {
      toast({ title: `Scheduled ${plural(done.length)}`, description: describeSchedule(schedule) })
      onScheduled(done)
    }
    if (refused.length > 0) setError(`Could not schedule ${plural(refused.length)}. ${refused.join(" ")}`)
    else onClose()
  }

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      busy={busy}
      icon={CalendarClockIcon}
      title={`Schedule ${plural(tasks.length)}`}
      description={
        tasks.length === 1
          ? "An agent starts it by itself, in a new session."
          : "An agent starts them by itself, each in a new session."
      }
      onSubmit={(event) => void submit(event)}
      footer={
        <FormDialogFooter busy={busy} disabled={handedOver > 0 && !provider}>
          Schedule
        </FormDialogFooter>
      }
    >
      <FormField label="When to start" labelId="schedule-when-label">
        <PopoverSelect<When>
          value={when}
          options={[
            { value: "at", label: "At a date and time" },
            { value: "now", label: "Now" },
            { value: "window", label: "In a recurring window" },
          ]}
          onChange={(next) => {
            setWhen(next)
            setError(null)
          }}
          icon={CalendarClockIcon}
          disabled={busy}
          labelledBy="schedule-when-label"
        />
        {when === "at" && (
          <input
            type="datetime-local"
            aria-label="Start at"
            required
            value={at}
            min={toLocalInput(new Date().toISOString())}
            disabled={busy}
            onChange={(e) => {
              setAt(e.target.value)
              setError(null)
            }}
            className={cn(FIELD, "pointer-coarse:h-11")}
          />
        )}
        {when === "window" && <WindowEditor schedule={recurring} disabled={busy} onChange={setRecurring} live />}
      </FormField>

      {handedOver > 0 && (
        <>
          <FormField
            label="Agent"
            labelId="schedule-harness-label"
            helper={
              handedOver < tasks.length
                ? `For the ${plural(handedOver)} assigned to you. The others keep the agent they have.`
                : undefined
            }
            error={cards && !provider ? "No agent is ready. Connect one in Settings first." : undefined}
          >
            <HarnessCards
              cards={cards}
              value={provider}
              onChange={(id) => {
                setPicked(id)
                setModel("")
              }}
              disabled={busy}
              labelledBy="schedule-harness-label"
            />
          </FormField>
          <FormField label="Model" labelId="schedule-model-label">
            <PopoverSelect
              value={model}
              options={[{ value: "", label: "Harness default" }, ...models.map((m) => ({ value: m.id, label: m.name }))]}
              onChange={setModel}
              icon={CpuIcon}
              heading="Models"
              searchable={models.length > 8}
              disabled={busy}
              labelledBy="schedule-model-label"
            />
          </FormField>
        </>
      )}

      <Callout>
        {tasks.length > projects ? "Tasks in the same project run one after the other. " : ""}
        The agent works without asking for permission, then checks the work and leaves it In review for you. It waits
        while its usage is at {TASK_AUTO_RUN_USAGE_LIMIT}% or more.
      </Callout>
      {error && (
        <p role="alert" className="text-destructive text-[11.5px] leading-normal break-words">
          {error}
        </p>
      )}
    </FormDialog>
  )
}
