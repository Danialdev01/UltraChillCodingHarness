"use client"

import * as React from "react"
import { Loader2Icon } from "lucide-react"

import { turnTokens, type ChatMessage, type TurnActivity } from "@/lib/chat-messages"
import {
  currentStep,
  easeToward,
  formatElapsed,
  formatTokens,
  openingWord,
  turnTally,
  WORD_INTERVAL_MS,
  workingWord,
} from "@/lib/turn-status"
import { useSessionActivity } from "@/lib/session-activity"
import { useLineage, type LineageEntry } from "@/lib/subagent-lineage"

const STRIP =
  "text-muted-foreground composer-glass mx-3 -mb-2 flex min-w-0 items-center gap-2 rounded-t-xl border border-b-0 px-3 py-1.5 text-xs"

/**
 * "Percolating… (3m 43s · ↓ 16.9k tokens)", above the composer.
 *
 * A turn can run for minutes with nothing on screen between tool rows, and
 * this is what distinguishes working from hung. Two ticking numbers rather
 * than a bare spinner, because they are what a person actually wants to know
 * while waiting: how long, and is it still producing anything.
 *
 * The count is the provider's own where it reports one mid-turn (Claude
 * Code's `message_delta`, through `agent.output_progress`), else counted
 * from what has streamed back -- prose, thinking, and tool arguments as
 * they are written -- at four characters to the token, marked `~`. It
 * climbs rather than jumps, so a turn that is producing looks it.
 *
 * Beside them, what the turn is doing now ("Running npm test 12s") and what
 * it has done ("3 files edited · 5 commands"): a wait that shows its work
 * reads as progress, where a clock alone reads as waiting. The design
 * leans on that on purpose -- the labour on show, the step named, the
 * finished steps piling up -- while saying nothing that is not true.
 */
export function TurnProgress({
  active,
  message,
  onStop,
  stopping,
}: {
  active: TurnActivity
  /** The turn's answer so far: what it is doing now, and what it has done. */
  message?: ChatMessage
  /** Stops the turn: offered on the strip itself, beside what it stops. */
  onStop?: () => void
  stopping?: boolean
}) {
  const lineage = useLineage()
  const out = lineage.filter((entry) => entry.run.status === "running")
  // The clock and the word, once a second.
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])

  const elapsed = active.startedAt === null ? null : now - active.startedAt
  const word = openingWord(active, Boolean(message?.parts.length)) ?? workingWord(active.turnId, Math.floor((elapsed ?? 0) / WORD_INTERVAL_MS))
  // The provider's own count with what has streamed since it, or the
  // estimate alone; climbing, never jumping, never back.
  const { tokens: target, exact } = turnTokens(active)
  const tokens = useClimbing(target, active.turnId)

  const step = currentStep(message)
  const stepFor = step?.since !== undefined ? now - step.since : null
  const tally = turnTally(message)

  return (
    // Attached to the top of the composer, as a tab on its box: it is about
    // the turn the composer is waiting on, and it comes and goes without
    // moving the box itself.
    <div
      className={STRIP}
      role="status"
      aria-live="polite"
      // The clock and the count change every second: announced, they would
      // talk over everything. The step is what a screen reader hears.
      aria-atomic="false"
      data-testid="turn-progress"
    >
      {out.length > 0 ? (
        <AgentsOut labels={out.map(labelOf)}>Waiting on {subagentCount(out.length)}</AgentsOut>
      ) : (
        <>
          <Loader2Icon className="size-3 shrink-0 animate-spin" aria-hidden />
          <span className="ucch-working-text shrink-0 font-medium">
            {active.retry
              ? `Retrying (${active.retry.attempt}/${active.retry.maxRetries})…`
              : active.checks?.stage === "queued"
                ? `Checks queued (${active.checks.ahead ?? 0} ahead)…`
                : active.checks?.stage === "running"
                  ? "Running checks…"
                  : `${word}…`}
          </span>
          <span className="shrink-0 tabular-nums" aria-hidden>
            (
            {elapsed !== null && <>{formatElapsed(elapsed)} · </>}
            <span
              title={
                exact
                  ? "Output tokens so far, as the model counted them; the total is recorded when the turn ends"
                  : "Estimated from what has streamed back; exact usage is recorded when the turn ends"
              }
            >
              ↓ {exact ? "" : "~"}
              {formatTokens(tokens)} tokens
            </span>
            )
          </span>
          {step && (
            // Left out on a phone: the word, the clock and the count fill it.
            <span className="hidden min-w-0 items-center gap-1 overflow-hidden sm:flex" data-testid="turn-step">
              <span aria-hidden>·</span>
              <span className="text-foreground truncate">{step.verb}</span>
              {step.detail &&
                (step.code ? (
                  <code className="bg-muted text-foreground truncate rounded px-1 font-mono text-[11px]">{step.detail}</code>
                ) : (
                  <span className="text-foreground truncate">{step.detail}</span>
                ))}
              {/* Its own clock once it is long enough to wonder about. */}
              {stepFor !== null && stepFor >= 5000 && (
                <span className="shrink-0 tabular-nums" aria-hidden>
                  {formatElapsed(stepFor)}
                </span>
              )}
            </span>
          )}
        </>
      )}
      {tally.length > 0 && (
        <span className="ml-auto hidden shrink-0 items-center gap-1 lg:flex" data-testid="turn-tally">
          {tally.map((item, i) => (
            <React.Fragment key={item.replace(/^\d+ /, "")}>
              {i > 0 && <span aria-hidden>·</span>}
              {/* Keyed by the count, so a new one lifts into place. */}
              <span key={item} className="ucch-tally-in text-foreground tabular-nums">
                {item}
              </span>
            </React.Fragment>
          ))}
        </span>
      )}
      {onStop ? (
        <button
          type="button"
          onClick={onStop}
          disabled={stopping}
          title="Stop the agent (esc)"
          className={`text-foreground hover:bg-muted ${tally.length > 0 ? "lg:ml-1" : ""} ml-auto shrink-0 rounded-md px-1.5 py-0.5 font-medium disabled:opacity-50`}
        >
          Stop
        </button>
      ) : (
        <span className={`text-text-subtle ${tally.length > 0 ? "lg:ml-1" : ""} ml-auto hidden shrink-0 sm:inline`}>esc to stop</span>
      )}
    </div>
  )
}

/** A message nothing has answered for this long is not starting any more. */
const STARTING_MAX_MS = 2 * 60_000

/** "Starting…", from the moment a message is sent until its turn opens and `TurnProgress` takes over in the same place. */
export function StartingProgress({ since }: { since: number | null }) {
  const [late, setLate] = React.useState(() => since !== null && Date.now() - since >= STARTING_MAX_MS)
  React.useEffect(() => {
    if (since === null) return
    const timer = setTimeout(() => setLate(true), Math.max(0, since + STARTING_MAX_MS - Date.now()))
    return () => clearTimeout(timer)
  }, [since])
  // Counted from here until the message has a time of its own.
  const [shownAt] = React.useState(() => Date.now())
  const [now, setNow] = React.useState(shownAt)
  React.useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  if (late) return null
  return (
    <div className={STRIP} role="status" data-testid="turn-starting">
      <Loader2Icon className="size-3 shrink-0 animate-spin" aria-hidden />
      <span className="ucch-working-text shrink-0 font-medium">Starting…</span>
      <span className="shrink-0 tabular-nums" aria-hidden>
        ({formatElapsed(now - (since ?? shownAt))})
      </span>
    </div>
  )
}

/**
 * "2 subagents still working", in the strip's place once the main agent's
 * turn has ended with background subagents still out. Without it the chat
 * reads as finished -- the answer is marked done and the composer is back to
 * Send -- while the work goes on. Counts a subagent sent on again by a
 * message (its own session is busy) as the transcript cannot, and a message
 * still waiting to be delivered. Nothing when none are out.
 */
export function AgentsProgress({ onStop, stopping }: { onStop: () => void; stopping: boolean }) {
  const work = useSessionActivity()?.work
  const agents = work?.agents ?? []
  const undelivered = work?.undelivered ?? 0
  if (agents.length === 0 && undelivered === 0) return null
  if (agents.length === 0) {
    return (
      <div className={STRIP} role="status" data-testid="agents-progress">
        <span className="bg-ucch-active size-1.5 shrink-0 rounded-full motion-safe:animate-pulse" aria-hidden />
        <span className="text-foreground shrink-0 font-medium">
          {undelivered} {undelivered === 1 ? "message" : "messages"} waiting to be delivered
        </span>
      </div>
    )
  }
  return (
    <div className={STRIP} role="status" data-testid="agents-progress">
      <AgentsOut labels={agents.map((agent) => agent.label)}>{subagentCount(agents.length)} still working</AgentsOut>
      <button
        type="button"
        onClick={onStop}
        disabled={stopping}
        title="Stop the subagents"
        className="text-foreground hover:bg-muted ml-auto shrink-0 rounded-md px-1.5 py-0.5 font-medium disabled:opacity-50"
      >
        {stopping ? "Stopping…" : "Stop"}
      </button>
    </div>
  )
}

const labelOf = (entry: LineageEntry) => entry.run.description ?? entry.run.agent

const subagentCount = (n: number) => `${n} ${n === 1 ? "subagent" : "subagents"}`

/** The strip's line about subagents: a live dot, how many, and what they are on. */
function AgentsOut({ labels, children }: { labels: readonly string[]; children: React.ReactNode }) {
  return (
    <>
      <span className="bg-ucch-active size-1.5 shrink-0 rounded-full motion-safe:animate-pulse" aria-hidden />
      <span className="text-foreground shrink-0 font-medium">{children}</span>
      <span className="truncate">{labels.join(", ")}</span>
    </>
  )
}

/**
 * A count that climbs to `target` over a few frames rather than jumping to
 * it, the way the terminal harnesses' token counters do. Starts over for a
 * new turn; jumps straight there when motion is reduced.
 */
function useClimbing(target: number, key: string): number {
  const [state, setState] = React.useState({ key, shown: target })
  const shown = state.key === key ? state.shown : target
  if (state.key !== key) setState({ key, shown: target })
  React.useEffect(() => {
    if (target <= shown) return
    if (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      setState({ key, shown: target })
      return
    }
    const timer = setTimeout(() => setState({ key, shown: easeToward(shown, target) }), 50)
    return () => clearTimeout(timer)
  }, [key, shown, target])
  return shown
}
