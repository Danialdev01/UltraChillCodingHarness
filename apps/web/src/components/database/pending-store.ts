"use client"

import * as React from "react"

import { NO_HISTORY, NOTHING_PENDING, type History, type Pending } from "@/components/data-grid/pending"

/**
 * Edits not yet saved, by table, for as long as the app is open: looking at
 * the table's structure, or at another table, and coming back finds them as
 * they were. Only closing the page would lose them, and that asks first.
 */
export interface Draft {
  pending: Pending
  history: History
}
const EMPTY: Draft = { pending: NOTHING_PENDING, history: NO_HISTORY }
const drafts = new Map<string, Draft>()

const onLeave = (event: BeforeUnloadEvent) => event.preventDefault()

function keep(scope: string, draft: Draft) {
  drafts.set(scope, draft)
  const dirty = [...drafts.values()].some((d) => d.pending.size > 0)
  // Added twice is added once; taken away when there is nothing to lose.
  if (dirty) window.addEventListener("beforeunload", onLeave)
  else window.removeEventListener("beforeunload", onLeave)
}

export function usePending(scope: string): [Draft, (change: (draft: Draft) => Draft) => void] {
  const [draft, setDraft] = React.useState<Draft>(() => drafts.get(scope) ?? EMPTY)
  const change = React.useCallback(
    (next: (draft: Draft) => Draft) => {
      const made = next(drafts.get(scope) ?? EMPTY)
      keep(scope, made)
      setDraft(made)
    },
    [scope],
  )
  return [draft, change]
}
