"use client"

import * as React from "react"

import { isTypingTarget, plainLetter } from "@/lib/task-edit"

/**
 * Letter shortcuts while `enabled`: each letter in `keys` runs its action,
 * unless the person is typing in a field or another popup (a picker, a menu,
 * a confirm dialog) is open over this one.
 */
export function useLetterShortcuts(
  enabled: boolean,
  keys: Record<string, () => void>,
  /** The element the shortcuts belong to: a key pressed inside another dialog is not theirs. */
  scope?: React.RefObject<HTMLElement | null>,
) {
  const latest = React.useRef(keys)
  latest.current = keys
  React.useEffect(() => {
    if (!enabled) return
    function onKey(event: KeyboardEvent) {
      if (event.defaultPrevented || isTypingTarget(event.target)) return
      const letter = plainLetter(event)
      if (!letter || !latest.current[letter]) return
      const target = event.target as HTMLElement | null
      const root = scope?.current
      // Focus inside some other popup (a picker list, a menu, another dialog).
      // (The dialog or sheet holding `root` may have the focus itself.)
      if (root && target && target !== document.body && !root.contains(target) && !target.contains(root)) return
      if (target?.closest?.('[role="menu"], [role="listbox"]')) return
      event.preventDefault()
      latest.current[letter]!()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [enabled, scope])
}

/** ⌘↵ on a Mac, Ctrl+Enter elsewhere. */
export function isSubmitChord(event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey">): boolean {
  return event.key === "Enter" && (event.metaKey || event.ctrlKey)
}
