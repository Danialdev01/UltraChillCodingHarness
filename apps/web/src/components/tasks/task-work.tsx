"use client"

/**
 * The parts of a task's panel that are about its work rather than its
 * properties: the AI's draft plan, the verifier's verdict and the rounds
 * after it, and an agent's harness, model and schedule.
 */

import * as React from "react"
import {
  CalendarClockIcon,
  CheckCircle2Icon,
  CpuIcon,
  ExternalLinkIcon,
  Loader2Icon,
  SparklesIcon,
  XCircleIcon,
} from "lucide-react"
import { TASK_AUTO_RUN_USAGE_LIMIT, TASK_FEEDBACK_MAX } from "@ucch/protocol/plain"
import type { Task, TaskAssignee, TaskRunSchedule } from "@ucch/protocol"

import { FIELD, PopoverSelect, TEXTAREA } from "@/components/form-dialog"
import { HarnessLimit } from "@/components/harness-limit"
import { Markdown } from "@/components/markdown"
import { HarnessCards } from "@/components/new-session-dialog"
import { useProviders } from "@/components/provider-picker"
import { Button } from "@/components/ui/button"
import type { ProviderId } from "@/lib/providers-api"
import { taskThreadHref, type TaskPatch } from "@/lib/tasks-api"
import { cn } from "@/lib/utils"
import { TransitionLink } from "@/lib/view-transitions"
import { readableReason } from "./task-meta"

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]

export function DraftPlan({
  task,
  pending,
  onDraft,
  onUse,
}: {
  task: Task
  pending: boolean
  onDraft: () => void
  onUse: (text: string) => void
}) {
  const drafting = task.status === "running" && (task.stage === "inbox" || task.stage === "planned")
  if (!task.project || (task.stage !== "inbox" && task.stage !== "planned" && !task.research)) return null
  return (
    <section className="grid gap-2 rounded-lg border p-3">
      <div className="flex items-center gap-2">
        <SparklesIcon className="text-muted-foreground size-4" />
        <h3 className="text-sm font-medium">Draft plan from the AI</h3>
        {(task.stage === "inbox" || task.stage === "planned") && (
          <Button variant="outline" size="sm" className="ml-auto" disabled={pending || drafting} onClick={onDraft}>
            {drafting ? <Loader2Icon className="animate-spin" /> : <SparklesIcon />}
            {drafting ? "Drafting…" : task.research ? "Draft again" : "Draft a plan"}
          </Button>
        )}
      </div>
      {!task.research && !drafting && (
        <p className="text-muted-foreground text-xs">
          The AI reads the project and writes a plan you can use. It changes nothing in the project.
        </p>
      )}
      {task.research && (
        <>
          <div className="bg-muted/30 max-h-72 overflow-y-auto rounded-md border p-3 text-sm">
            <Markdown>{task.research}</Markdown>
          </div>
          <div className="flex justify-end">
            <Button
              size="sm"
              variant="outline"
              onClick={() => onUse(task.description.trim() ? `${task.description.trim()}\n\n${task.research}` : task.research!)}
            >
              Add to the plan
            </Button>
          </div>
        </>
      )}
    </section>
  )
}

export function Verification({ task, pending, onAnswer }: { task: Task; pending: boolean; onAnswer: (answer: string) => void }) {
  const [answer, setAnswer] = React.useState("")
  const verification = task.verification
  if (!verification && task.feedback.length === 0) return null
  return (
    <section className="grid gap-3">
      {verification && (
        <div
          className={cn(
            "rounded-md border p-3",
            verification.passed ? "border-success bg-success-soft" : "border-warning bg-warning-soft",
          )}
        >
          <h3 className="mb-1 flex items-center gap-2 text-sm font-medium">
            {verification.passed ? (
              <CheckCircle2Icon className="text-success size-4" />
            ) : (
              <XCircleIcon className="text-warning size-4" />
            )}
            {verification.passed ? "The verifier says it is done" : "Verification did not pass"}
          </h3>
          <p className="text-sm whitespace-pre-wrap">{verification.reason}</p>
          {verification.findings && verification.findings.length > 0 && (
            <ul className="mt-2 grid gap-1.5 text-sm" data-testid="task-findings">
              {verification.findings.map((finding, i) => (
                <li key={i} className="grid gap-0.5">
                  <span className="text-muted-foreground font-mono text-xs">
                    {finding.file}
                    {finding.line ? `:${finding.line}` : ""}
                  </span>
                  <span className="whitespace-pre-wrap">{finding.note}</span>
                </li>
              ))}
            </ul>
          )}
          {verification.threadId && task.workspace && task.project && (
            <TransitionLink
              href={taskThreadHref(task.workspace.hash, task.project.hash, verification.threadId)}
              className="text-muted-foreground mt-2 inline-flex items-center gap-1 text-xs underline"
            >
              <ExternalLinkIcon className="size-3" /> Open the verifier&apos;s session
            </TransitionLink>
          )}
        </div>
      )}

      {task.status === "needs_input" && (
        <form
          className="grid gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            if (answer.trim()) onAnswer(answer.trim())
          }}
        >
          <label htmlFor="task-answer" className="text-sm font-medium">
            What is missing or wrong?
          </label>
          <textarea
            id="task-answer"
            value={answer}
            maxLength={TASK_FEEDBACK_MAX}
            onChange={(e) => setAnswer(e.target.value)}
            placeholder="The agent works on it again with this, then it is verified again."
            className={cn(TEXTAREA, "min-h-20")}
          />
          <div className="flex justify-end">
            <Button type="submit" size="sm" disabled={pending || !answer.trim()}>
              Send back to the agent
            </Button>
          </div>
        </form>
      )}

      {task.feedback.length > 0 && (
        <div className="grid gap-2">
          <h3 className="text-muted-foreground text-xs font-medium">Earlier rounds</h3>
          {task.feedback.map((round, i) => (
            <div key={round.at} className="rounded-md border p-3 text-sm">
              <p className="text-muted-foreground mb-1 text-xs">Round {i + 1}</p>
              <p>
                <span className="font-medium">Verifier:</span> {round.reason}
              </p>
              <p>
                <span className="font-medium">You:</span> {round.answer}
              </p>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}

/** A label and its control, as Linear's issue sidebar lays them out. */
function Property({ label, id, children }: { label: string; id: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1">
      <span id={id} className="text-muted-foreground text-xs">
        {label}
      </span>
      {children}
    </div>
  )
}

/** Which harness and model the agent runs on, and when it may start. */
export function AgentSettings({
  task,
  agent,
  disabled,
  onSave,
}: {
  task: Task
  agent: Extract<TaskAssignee, { kind: "agent" }>
  disabled: boolean
  onSave: (patch: TaskPatch) => Promise<void>
  onError: (error: unknown) => void
}) {
  const { cards } = useProviders()
  const provider = agent.provider === "omp" ? "native" : agent.provider
  const models = cards?.[provider as ProviderId]?.models ?? []
  const schedule = task.runSchedule

  const setAgent = (next: Partial<Extract<TaskAssignee, { kind: "agent" }>>) =>
    void onSave({ assignee: { ...agent, ...next } })
  const setSchedule = (next: TaskRunSchedule) => void onSave({ runSchedule: next })

  return (
    <div className="grid gap-4 rounded-lg border p-3">
      <Property label="Harness" id="task-harness-label">
        <HarnessCards
          cards={cards}
          value={provider as ProviderId}
          onChange={(id) => id !== provider && setAgent({ provider: id, model: null, effort: null })}
          disabled={disabled}
          labelledBy="task-harness-label"
        />
      </Property>

      <Property label="Model" id="task-model-label">
        <PopoverSelect
          value={agent.model ?? ""}
          options={[{ value: "", label: "Harness default" }, ...models.map((m) => ({ value: m.id, label: m.name }))]}
          onChange={(model) => setAgent({ model: model || null })}
          icon={CpuIcon}
          heading="Models"
          searchable={models.length > 8}
          disabled={disabled}
          labelledBy="task-model-label"
        />
      </Property>

      <Property label="When to run" id="task-when-label">
        <PopoverSelect
          value={schedule?.kind ?? ""}
          options={[
            { value: "now", label: "Now" },
            { value: "at", label: "At a date and time" },
            { value: "when_available", label: "Whenever usage allows" },
            { value: "window", label: "In a recurring window" },
          ]}
          onChange={(kind) => {
            if (kind === schedule?.kind) return
            if (kind === "now" || kind === "when_available") setSchedule({ kind })
            else if (kind === "at") setSchedule({ kind, at: new Date(Date.now() + 60 * 60_000).toISOString() })
            else
              setSchedule({
                kind: "window",
                days: [1, 2, 3, 4, 5],
                from: "22:00",
                to: "06:00",
                timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
              })
          }}
          icon={CalendarClockIcon}
          placeholder="Choose when"
          disabled={disabled}
          labelledBy="task-when-label"
        />
        {schedule?.kind === "at" && (
          <input
            type="datetime-local"
            aria-label="Run at"
            defaultValue={toLocalInput(schedule.at)}
            disabled={disabled}
            onBlur={(e) => {
              const at = new Date(e.target.value)
              if (!Number.isNaN(at.getTime()) && at.toISOString() !== schedule.at) setSchedule({ kind: "at", at: at.toISOString() })
            }}
            className={cn(FIELD, "mt-1.5 text-xs")}
          />
        )}
        {schedule?.kind === "window" && <WindowEditor schedule={schedule} disabled={disabled} onChange={setSchedule} />}
      </Property>

      <div className="grid gap-1">
        <span className="text-muted-foreground text-xs">Usage of this harness</span>
        <div className="bg-background rounded-md border">
          <HarnessLimit provider={agent.provider} modelKeyId={null} />
        </div>
        <p className="text-muted-foreground text-[11px]">
          The agent waits while any usage window is at {TASK_AUTO_RUN_USAGE_LIMIT}% or more, and starts when it resets.
          {task.assignedBy ? " Runs on the subscription of whoever assigned the agent." : ""}
        </p>
        {task.status === "waiting" && task.waitingReason && (
          <p className="text-xs">Waiting: {readableReason(task.waitingReason)}</p>
        )}
      </div>
    </div>
  )
}

function WindowEditor({
  schedule,
  disabled,
  onChange,
}: {
  schedule: Extract<TaskRunSchedule, { kind: "window" }>
  disabled: boolean
  onChange: (schedule: TaskRunSchedule) => void
}) {
  return (
    <div className="mt-1.5 grid gap-2">
      <div className="flex gap-1" role="group" aria-label="Days">
        {WEEKDAYS.map((name, day) => {
          const on = schedule.days.includes(day)
          return (
            <button
              key={name}
              type="button"
              aria-pressed={on}
              disabled={disabled || (on && schedule.days.length === 1)}
              onClick={() =>
                onChange({
                  ...schedule,
                  days: on ? schedule.days.filter((d) => d !== day) : [...schedule.days, day].sort(),
                })
              }
              className={cn(
                "focus-visible:ring-ring h-7 flex-1 rounded-md border text-[11px] outline-none focus-visible:ring-2",
                on ? "bg-ucch-active-bg text-ucch-active border-ucch-active" : "text-muted-foreground",
              )}
            >
              {name.slice(0, 2)}
            </button>
          )
        })}
      </div>
      <div className="flex items-center gap-1.5 text-xs">
        <input
          type="time"
          aria-label="From"
          defaultValue={schedule.from}
          disabled={disabled}
          onBlur={(e) => e.target.value && e.target.value !== schedule.from && onChange({ ...schedule, from: e.target.value })}
          className={cn(FIELD, "text-xs")}
        />
        <span className="text-muted-foreground">to</span>
        <input
          type="time"
          aria-label="To"
          defaultValue={schedule.to}
          disabled={disabled}
          onBlur={(e) => e.target.value && e.target.value !== schedule.to && onChange({ ...schedule, to: e.target.value })}
          className={cn(FIELD, "text-xs")}
        />
      </div>
      <span className="text-muted-foreground text-[11px]">In {schedule.timezone}. A window that ends before it starts runs overnight.</span>
    </div>
  )
}

/** An ISO time as a `datetime-local` input's value, in the reader's zone. */
function toLocalInput(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ""
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
  return local.toISOString().slice(0, 16)
}
