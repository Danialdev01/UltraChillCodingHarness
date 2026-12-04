/**
 * Which lines of a buffer differ from a base text, for the editor's change
 * gutter: added, modified, or a place where lines were deleted.
 *
 * Lines are compared whole, as `split("\n")` gives them, so they line up one
 * to one with CodeMirror's own lines -- a trailing newline is a last, empty
 * line on both sides.
 *
 * Myers' O(ND) diff on the part between the common head and tail. It is run
 * on every pause in typing, so it is bounded: past `MAX_EDITS` differences
 * the whole differing middle is reported as one change rather than spending
 * time on a file that was rewritten wholesale.
 */

export type LineChangeKind = "added" | "modified" | "deleted"

export interface LineChange {
  kind: LineChangeKind
  /**
   * Buffer lines, 1-based and inclusive. For `deleted` both are the line the
   * deletion sits below -- 0 when it was at the very top of the file.
   */
  from: number
  to: number
}

const MAX_EDITS = 1000

export function lineChanges(base: string, buffer: string): LineChange[] {
  if (base === buffer) return []
  const ids = new Map<string, number>()
  const id = (line: string) => {
    let n = ids.get(line)
    if (n === undefined) ids.set(line, (n = ids.size))
    return n
  }
  const a = base.split("\n").map(id)
  const b = buffer.split("\n").map(id)

  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  const midA = a.slice(head, a.length - tail)
  const midB = b.slice(head, b.length - tail)

  const edits = editScript(midA, midB)
  if (!edits) return [hunk(midA.length, midB.length, head)]

  const changes: LineChange[] = []
  let i = 0
  let j = 0
  while (i < midA.length || j < midB.length) {
    if (i < midA.length && j < midB.length && !edits.deleted.has(i) && !edits.inserted.has(j)) {
      i++
      j++
      continue
    }
    const start = j
    let dels = 0
    let ins = 0
    for (let moved = true; moved; ) {
      moved = false
      while (i < midA.length && edits.deleted.has(i)) (i++, dels++, (moved = true))
      while (j < midB.length && edits.inserted.has(j)) (j++, ins++, (moved = true))
    }
    changes.push(hunk(dels, ins, head + start))
  }
  return changes
}

/** One run of differing lines: `dels` base lines gave way to `ins` buffer lines at 0-based `at`. */
function hunk(dels: number, ins: number, at: number): LineChange {
  if (ins === 0) return { kind: "deleted", from: at, to: at }
  return { kind: dels === 0 ? "added" : "modified", from: at + 1, to: at + ins }
}

/**
 * The base lines deleted and buffer lines inserted, by index, or null when
 * there are more than `MAX_EDITS` of them.
 */
function editScript(a: number[], b: number[]): { deleted: Set<number>; inserted: Set<number> } | null {
  const n = a.length
  const m = b.length
  const deleted = new Set<number>()
  const inserted = new Set<number>()
  if (n === 0 || m === 0) {
    for (let i = 0; i < n; i++) deleted.add(i)
    for (let j = 0; j < m; j++) inserted.add(j)
    return n + m > MAX_EDITS ? null : { deleted, inserted }
  }

  const limit = Math.min(n + m, MAX_EDITS)
  const offset = limit + 1
  const v = new Int32Array(2 * offset + 1)
  // The furthest x on each diagonal after each round, kept for the walk back.
  const trace: Int32Array[] = []
  let found = -1
  for (let d = 0; d <= limit && found < 0; d++) {
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)
      let x = down ? v[offset + k + 1]! : v[offset + k - 1]! + 1
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) (x++, y++)
      v[offset + k] = x
      if (x >= n && y >= m) found = d
    }
    trace.push(v.slice(offset - d, offset + d + 1))
  }
  if (found < 0) return null

  let x = n
  let y = m
  for (let d = found; d > 0; d--) {
    const prev = trace[d - 1]!
    const at = (k: number) => prev[k + d - 1]!
    const k = x - y
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1))
    const prevK = down ? k + 1 : k - 1
    const prevX = at(prevK)
    const prevY = prevX - prevK
    if (down) inserted.add(prevY)
    else deleted.add(prevX)
    x = prevX
    y = prevY
  }
  return { deleted, inserted }
}
