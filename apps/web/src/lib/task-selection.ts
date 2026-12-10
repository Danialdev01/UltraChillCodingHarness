/**
 * Picking several rows of a list, as a file manager does: a click toggles
 * one, Shift extends from the last one picked to this one.
 */

/** The selection with `id` turned on or off; it becomes the anchor for a later Shift-click. */
export function toggleSelected(selected: ReadonlySet<string>, id: string, on = !selected.has(id)): Set<string> {
  const next = new Set(selected)
  if (on) next.add(id)
  else next.delete(id)
  return next
}

/** The selection with every one of `ids` turned on, or all of them off: a group's select button. */
export function setSelected(selected: ReadonlySet<string>, ids: readonly string[], on: boolean): Set<string> {
  const next = new Set(selected)
  for (const id of ids) {
    if (on) next.add(id)
    else next.delete(id)
  }
  return next
}

/**
 * The selection plus every row from `anchor` to `target` in `order`, both
 * ends included. Without an anchor still in the list, it is just `target`.
 */
export function selectRange(
  selected: ReadonlySet<string>,
  order: readonly string[],
  anchor: string | null,
  target: string,
): Set<string> {
  const to = order.indexOf(target)
  const from = anchor === null ? -1 : order.indexOf(anchor)
  const next = new Set(selected)
  if (to === -1) return next
  if (from === -1) {
    next.add(target)
    return next
  }
  const [lo, hi] = from < to ? [from, to] : [to, from]
  for (let i = lo; i <= hi; i++) next.add(order[i]!)
  return next
}

/** The selection with ids no longer in the list dropped, the same set when nothing went. */
export function pruneSelected(selected: ReadonlySet<string>, present: readonly string[]): ReadonlySet<string> {
  const keep = new Set(present)
  for (const id of selected) {
    if (!keep.has(id)) return new Set([...selected].filter((s) => keep.has(s)))
  }
  return selected
}
