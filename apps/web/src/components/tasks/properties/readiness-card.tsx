"use client"

import { CheckIcon } from "lucide-react"
import { READINESS_FIELDS, type ReadinessField } from "@ucch/protocol/plain"

import { cn } from "@/lib/utils"

const STEPS: Record<ReadinessField, string> = {
  workspace: "Choose a workspace",
  project: "Choose a project",
  plan: "Write the plan",
  assignee: "Assign someone",
}

/**
 * "Ready to plan": the four things an idea needs, ticked off as they are
 * set. From `getMissingForPlanned`, like the list's hint and the Mark as
 * planned button, so the three never disagree.
 */
export function ReadinessCard({
  missing,
  onPick,
}: {
  missing: readonly ReadinessField[]
  /** Go to the field: focus it, or open its picker. */
  onPick: (field: ReadinessField) => void
}) {
  const done = READINESS_FIELDS.length - missing.length
  return (
    <section aria-labelledby="ready-heading" className="bg-popover grid gap-2.5 rounded-lg border p-3">
      <div className="flex items-baseline justify-between">
        <h3 id="ready-heading" className="text-xs font-medium">
          Ready to plan
        </h3>
        <span className="text-muted-foreground text-xs tabular-nums">
          {done} of {READINESS_FIELDS.length}
        </span>
      </div>
      <div className="grid grid-cols-4 gap-1" aria-hidden>
        {READINESS_FIELDS.map((field) => (
          <span key={field} className={cn("h-1 rounded-full", missing.includes(field) ? "bg-muted" : "bg-ucch-active")} />
        ))}
      </div>
      <ul className="grid gap-0.5">
        {READINESS_FIELDS.map((field) => {
          const ok = !missing.includes(field)
          return (
            <li key={field}>
              <button
                type="button"
                onClick={() => onPick(field)}
                className="hover:bg-muted focus-visible:ring-ring flex h-7 w-full items-center gap-2 rounded-md px-1.5 text-left text-xs outline-none focus-visible:ring-2 pointer-coarse:h-11"
              >
                <span
                  className={cn(
                    "grid size-3.5 shrink-0 place-items-center rounded-full border",
                    ok ? "border-ucch-active bg-ucch-active text-background" : "border-border-strong",
                  )}
                >
                  {ok && <CheckIcon className="size-2.5" strokeWidth={3} />}
                </span>
                <span className={ok ? "text-muted-foreground line-through" : "text-foreground"}>{STEPS[field]}</span>
                <span className="sr-only">{ok ? "(done)" : "(to do)"}</span>
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
