import type { Cell } from "@ucch/protocol"

import type { CellEdit } from "./types"

/**
 * Edits waiting to be saved, by row and column, and the history that undoes
 * them. Immutable: every change is a new value, so a step back is the old one.
 */

export interface PendingCell {
  value: Cell
  /** What the cell held when it was first changed: what the save is checked against. */
  original: Cell
}
export type Pending = ReadonlyMap<string, ReadonlyMap<string, PendingCell>>

export const NOTHING_PENDING: Pending = new Map()

/** Equal as the database would see them: a number typed is the number shown, whatever its JSON type. */
export function sameCell(a: Cell, b: Cell): boolean {
  if (a === b) return true
  if (a === null || b === null) return false
  if (typeof a === "object" || typeof b === "object") return JSON.stringify(a) === JSON.stringify(b)
  return String(a) === String(b)
}

/** Lays edits over what is pending; one that puts a cell back as it was is no longer an edit. */
export function applyEdits(pending: Pending, edits: readonly CellEdit[], originalOf: (rowId: string, column: string) => Cell | undefined): Pending {
  const next = new Map(pending)
  for (const { rowId, column, value } of edits) {
    const row = new Map(next.get(rowId) ?? [])
    const original = row.get(column)?.original ?? originalOf(rowId, column)
    if (original === undefined) continue
    if (sameCell(original, value)) row.delete(column)
    else row.set(column, { value, original })
    if (row.size > 0) next.set(rowId, row)
    else next.delete(rowId)
  }
  return next
}

export const countPending = (pending: Pending) => [...pending.values()].reduce((sum, row) => sum + row.size, 0)

/** One step that can be undone: a change to what is pending, or a cell already saved. */
export type Step =
  | { kind: "pending"; before: Pending; after: Pending }
  | { kind: "saved"; rowId: string; key: Record<string, Cell>; column: string; before: Cell; after: Cell }

export interface History {
  done: readonly Step[]
  undone: readonly Step[]
}
export const NO_HISTORY: History = { done: [], undone: [] }
const KEPT = 100

export const record = (history: History, step: Step): History => ({ done: [...history.done, step].slice(-KEPT), undone: [] })

/** After a save or a discard, the steps through what was pending lead nowhere. */
export const forgetPending = (history: History): History => ({ done: history.done.filter((s) => s.kind === "saved"), undone: [] })
