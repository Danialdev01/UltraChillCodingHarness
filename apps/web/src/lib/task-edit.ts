/**
 * The rules behind editing a task in place, kept apart from the components
 * so they can be tested: what a title edit does, the due-date shortcuts,
 * which keys are the person typing, and how a saved task replaces its
 * copies in the cached lists.
 */

import type { Task } from "@ucch/protocol"
import { TASK_LABEL_MAX, TASK_LABELS_MAX, TASK_TITLE_MAX } from "@ucch/protocol/plain"

/** What leaving a title field should do with what was typed. */
export type TitleEdit =
  | { kind: "unchanged" }
  /** Nothing left: the saved title comes back, with a hint why. */
  | { kind: "empty" }
  | { kind: "save"; title: string }

/**
 * A title as typed, against the one saved. Line breaks never get in (Enter
 * saves), and spaces at either end do not count as a change.
 */
export function resolveTitleEdit(draft: string, saved: string): TitleEdit {
  const title = cleanTitle(draft)
  if (!title) return { kind: "empty" }
  if (title === saved) return { kind: "unchanged" }
  return { kind: "save", title }
}

/** One line, trimmed, at most `TASK_TITLE_MAX` characters. */
export function cleanTitle(text: string): string {
  return text.replace(/\s*[\r\n]+\s*/g, " ").trim().slice(0, TASK_TITLE_MAX)
}

/** `task` in place of its old copy, in a cached list; anything else is left as it is. */
export function replaceTaskIn<T>(cached: T, task: Task): T {
  if (!Array.isArray(cached)) return cached
  let hit = false
  const next = cached.map((item: unknown) => {
    if (item && typeof item === "object" && (item as Task).id === task.id) {
      hit = true
      return task
    }
    return item
  })
  return (hit ? next : cached) as T
}

/** The same, with only some fields changed: the optimistic copy shown before the save returns. */
export function patchTaskIn<T>(cached: T, id: string, fields: Partial<Task>): T {
  if (!Array.isArray(cached)) return cached
  const found = cached.find((item: unknown) => !!item && typeof item === "object" && (item as Task).id === id) as Task | undefined
  return found ? replaceTaskIn(cached, { ...found, ...fields }) : cached
}

/** Whether a key press belongs to a field the person is typing in, not to a shortcut. */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as Element).closest !== "function") return false
  const el = target as HTMLElement
  if (el.isContentEditable) return true
  return !!el.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')
}

/** A plain letter with no modifier: what the property shortcuts listen for. */
export function plainLetter(event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey">): string | null {
  if (event.metaKey || event.ctrlKey || event.altKey) return null
  return /^[a-z]$/i.test(event.key) ? event.key.toLowerCase() : null
}

/** A local calendar day as `YYYY-MM-DD`. */
export function isoDay(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, "0")
  const d = String(date.getDate()).padStart(2, "0")
  return `${y}-${m}-${d}`
}

/** The due-date shortcuts, from `today`: Today, Tomorrow, and next Monday. */
export function dueDateShortcuts(today: Date = new Date()): { key: string; label: string; day: string }[] {
  const at = (days: number) => {
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() + days)
    return isoDay(d)
  }
  // Next week starts on the coming Monday; on a Monday, the one after.
  const toMonday = ((8 - today.getDay()) % 7) || 7
  return [
    { key: "today", label: "Today", day: at(0) },
    { key: "tomorrow", label: "Tomorrow", day: at(1) },
    { key: "next-week", label: "Next week", day: at(toMonday) },
  ]
}

/** A due day in a few words: "Today", "Tomorrow", "Dec 9", or with the year when it is not this one. */
export function formatDueDate(day: string, today: Date = new Date()): string {
  const [y, m, d] = day.split("-").map(Number)
  if (!y || !m || !d) return day
  const date = new Date(y, m - 1, d)
  if (day === isoDay(today)) return "Today"
  if (day === isoDay(new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1))) return "Tomorrow"
  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(y !== today.getFullYear() ? { year: "numeric" } : {}),
  })
}

/** A day as "Mon, Dec 7", for the shortcuts' hints. */
export function weekdayAndDay(day: string): string {
  const [y, m, d] = day.split("-").map(Number)
  if (!y || !m || !d) return day
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })
}

/** Labels as the server keeps them: trimmed, no case-insensitive repeats, within the limits. */
export function normaliseLabels(labels: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of labels) {
    const label = raw.trim().slice(0, TASK_LABEL_MAX)
    if (!label || seen.has(label.toLowerCase())) continue
    seen.add(label.toLowerCase())
    out.push(label)
  }
  return out.slice(0, TASK_LABELS_MAX)
}

/** `label` added, or taken away when it is there already (any case). */
export function toggleLabel(labels: readonly string[], label: string): string[] {
  const lower = label.trim().toLowerCase()
  return labels.some((l) => l.toLowerCase() === lower)
    ? labels.filter((l) => l.toLowerCase() !== lower)
    : normaliseLabels([...labels, label])
}

/** A web address as typed, made whole (`example.com` → `https://example.com/`), or null. */
export function parseReferenceUrl(text: string): string | null {
  const value = text.trim()
  if (!value) return null
  try {
    const parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
    if (!parsed.hostname.includes(".") && parsed.hostname !== "localhost") return null
    return parsed.toString()
  } catch {
    return null
  }
}
