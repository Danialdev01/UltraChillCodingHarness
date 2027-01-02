import { CrownIcon } from "lucide-react"
import type { StaffState } from "@ucch/protocol/plain"

import { TransitionLink } from "@/lib/view-transitions"

const TAG = "text-muted-foreground inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs"

/** Over an Orchestrator's conversation: the one thing that sets it apart from any other session. */
export function OrchestratorTag() {
  return (
    <div className="flex shrink-0 px-3 pt-2.5">
      <span className={TAG} data-testid="orchestrator-tag">
        <CrownIcon className="size-3.5" aria-hidden />
        Orchestrator
      </span>
    </div>
  )
}

const STATES: Record<StaffState, string> = {
  working: "not finished yet",
  reported: "finished, checks to come",
  checking: "checks running",
  merging: "merging",
  merged: "merged",
  blocked: "not merged",
}

/** Over a session an Orchestrator started: whose it is, how far its work is, and the way back. */
export function StaffTag({ state, href }: { state: StaffState | null; href: string | null }) {
  const text = (
    <>
      <CrownIcon className="size-3.5" aria-hidden />
      Works for the Orchestrator{state && <span className="text-text-subtle">· {STATES[state]}</span>}
    </>
  )
  return (
    <div className="flex shrink-0 px-3 pt-2.5" data-testid="staff-tag">
      {href ? (
        <TransitionLink href={href} className={`${TAG} hover:text-foreground hover:border-border-strong focus-visible:ring-ring outline-none focus-visible:ring-2`}>
          {text}
        </TransitionLink>
      ) : (
        <span className={TAG}>{text}</span>
      )}
    </div>
  )
}

/** Under the greeting of an Orchestrator nobody has written to yet. */
export function OrchestratorHint() {
  return (
    <p className="text-muted-foreground mx-auto mt-3 max-w-md text-center text-sm text-pretty">
      Describe the work. The Orchestrator splits it into sessions, merges what passes its checks, and brings you only the questions.
    </p>
  )
}
