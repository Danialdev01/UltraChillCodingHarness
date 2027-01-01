import { describe, expect, it } from "vitest"

import { place, spanAt, spanGaps } from "./geometry"
import { columnWidth, defaultLayout, moveColumn, pin, reconcile, sections } from "./layout"
import { applyEdits, countPending, forgetPending, NO_HISTORY, NOTHING_PENDING, record, sameCell } from "./pending"
import { isComplete, keepKnown, opsFor, readViews, toggleSort } from "./query"
import { fillEdits, fillRect, fillValue, parseTsv, pasteTargets, rectOf, step, toTsv } from "./range"
import type { GridColumn } from "./types"

const columns: GridColumn[] = [
  { name: "id", kind: "number", primary: true },
  { name: "name", kind: "text" },
  { name: "age", kind: "number" },
  { name: "city", kind: "text" },
]
const shown = (layout: ReturnType<typeof defaultLayout>, narrow = false) => {
  const s = sections(layout, columns, narrow)
  return [s.left, s.middle, s.right].map((list) => list.map((c) => c.name))
}

describe("layout", () => {
  it("pins the key first, and moves columns between sections", () => {
    const start = defaultLayout(columns)
    expect(shown(start)).toEqual([["id"], ["name", "age", "city"], []])
    const pinned = pin(pin(start, "city", "right"), "age", "left")
    expect(shown(pinned)).toEqual([["id", "age"], ["name"], ["city"]])
    expect(shown(pin(pinned, "id", null))).toEqual([["age"], ["id", "name"], ["city"]])
    expect(shown(moveColumn(start, "city", "name", null))).toEqual([["id"], ["city", "name", "age"], []])
    expect(shown(moveColumn(start, "city", "id", "left"))).toEqual([["city", "id"], ["name", "age"], []])
    expect(shown(moveColumn(start, "name", null, null))[1]).toEqual(["age", "city", "name"])
  })

  it("keeps one pinned column on a phone", () => {
    expect(shown(pin(pin(defaultLayout(columns), "age", "left"), "city", "right"), true)).toEqual([["id"], ["name", "age", "city"], []])
  })

  it("fits a stored layout to the columns there are", () => {
    const layout = reconcile({ order: ["city", "gone", "id"], hidden: ["gone", "age"], left: ["id"], right: ["id", "city"], widths: { id: 5, gone: 9, age: "x" }, style: "neon" }, columns)
    expect(layout.order).toEqual(["city", "id", "name", "age"])
    expect(layout).toMatchObject({ hidden: ["age"], left: ["id"], right: ["city"], widths: { id: 56 }, style: "default", mode: "pages" })
    expect(reconcile("junk", columns)).toEqual(defaultLayout(columns))
    expect(columnWidth(layout, columns[0]!)).toBe(56)
  })
})

describe("ranges", () => {
  it("moves and clamps", () => {
    const opts = { far: false, page: 10, rows: 5, cols: 4 }
    expect(step({ row: 0, col: 0 }, "ArrowUp", opts)).toEqual({ row: 0, col: 0 })
    expect(step({ row: 1, col: 1 }, "ArrowDown", { ...opts, far: true })).toEqual({ row: 4, col: 1 })
    expect(step({ row: 1, col: 1 }, "End", opts)).toEqual({ row: 1, col: 3 })
    expect(step({ row: 1, col: 1 }, "x", opts)).toBeNull()
  })

  it("reads back what it copies, and what a spreadsheet does", () => {
    const text = toTsv([["a\tb", 'say "hi"', null], ["line\nbreak", 3, true]])
    expect(parseTsv(text)).toEqual([["a\tb", 'say "hi"', ""], ["line\nbreak", "3", "true"]])
    expect(parseTsv("1\t2\r\n3\t4\r\n")).toEqual([["1", "2"], ["3", "4"]])
    expect(parseTsv("one")).toEqual([["one"]])
    expect(parseTsv("a\n\nb")).toEqual([["a"], [""], ["b"]])
  })

  it("pastes once, tiled, or cut at the edge", () => {
    const rect = rectOf({ anchor: { row: 2, col: 1 }, focus: { row: 1, col: 0 } })
    expect(pasteTargets([["x"]], rect, 9, 9)).toHaveLength(4)
    expect(pasteTargets([["a", "b", "c"]], rect, 9, 2).map((t) => t.text)).toEqual(["a", "b"])
    expect(pasteTargets([["a"], ["b"]], { top: 0, bottom: 3, left: 0, right: 0 }, 9, 9).map((t) => t.text)).toEqual(["a", "b", "a", "b"])
  })

  it("fills by counting or repeating", () => {
    expect([2, 3].map((i) => fillValue([1, 3], i))).toEqual([5, 7])
    expect(fillValue([5], 4)).toBe(5)
    expect(fillValue(["a", "b"], -1)).toBe("b")
    const source = { top: 0, bottom: 1, left: 0, right: 0 }
    expect(fillRect(source, { row: 4, col: 1 })).toEqual({ ...source, bottom: 4 })
    expect(fillRect(source, { row: 1, col: 0 })).toEqual(source)
    expect(fillEdits(source, { ...source, bottom: 3 }, (r) => r + 1).map((e) => e.value)).toEqual([3, 4])
    expect(fillEdits({ top: 2, bottom: 3, left: 0, right: 0 }, { top: 0, bottom: 3, left: 0, right: 0 }, (r) => r * 10).map((e) => e.value)).toEqual([0, 10])
  })
})

describe("pending edits", () => {
  const original = (id: string, column: string) => (id === "1" && column === "age" ? 20 : id === "1" ? "Ada" : undefined)

  it("keeps the first original, and forgets a cell put back", () => {
    const one = applyEdits(NOTHING_PENDING, [{ rowId: "1", column: "age", value: 21 }], original)
    const two = applyEdits(one, [{ rowId: "1", column: "age", value: 22 }, { rowId: "9", column: "age", value: 1 }], original)
    expect(two.get("1")!.get("age")).toEqual({ value: 22, original: 20 })
    expect(countPending(two)).toBe(1)
    expect(applyEdits(two, [{ rowId: "1", column: "age", value: "20" }], original).size).toBe(0)
    expect(one.get("1")!.get("age")!.value).toBe(21)
  })

  it("tells NULL from empty, and keeps saved steps after a save", () => {
    expect(sameCell(null, "")).toBe(false)
    const saved = { kind: "saved", rowId: "1", key: { id: 1 }, column: "age", before: 1, after: 2 } as const
    const history = record(record(NO_HISTORY, saved), { kind: "pending", before: NOTHING_PENDING, after: NOTHING_PENDING })
    expect(forgetPending(history).done).toEqual([saved])
  })
})

describe("queries", () => {
  it("cycles a sort, alone or among others", () => {
    const first = toggleSort([], "age", false)
    expect(toggleSort(first, "age", false)).toEqual([{ column: "age", dir: "desc" }])
    expect(toggleSort(toggleSort(first, "age", false), "age", false)).toEqual([])
    const both = toggleSort(first, "name", true)
    expect(both.map((s) => s.column)).toEqual(["age", "name"])
    expect(toggleSort(both, "age", true)[0]).toEqual({ column: "age", dir: "desc" })
  })

  it("knows when a filter is finished, and drops ones on lost columns", () => {
    expect(isComplete({ column: "a", op: "between", values: ["1", ""] })).toBe(false)
    expect(isComplete({ column: "a", op: "is_null", values: [] })).toBe(true)
    expect(opsFor("bytes")).not.toContain("contains")
    const ask = { filters: [{ column: "gone", op: "is" as const, values: ["1"] }], match: "all" as const, sorts: [{ column: "age", dir: "asc" as const }] }
    expect(keepKnown(ask, columns)).toEqual({ ...ask, filters: [] })
    expect(readViews([{ id: "1", name: "x", ask }, { id: 2 }, null])).toHaveLength(1)
  })
})

describe("drawing only the columns in view", () => {
  const columns = Array.from({ length: 60 }, (_, i) => ({ name: `c${i}`, kind: "text" as const }))
  const layout = { ...defaultLayout(columns), widths: Object.fromEntries(columns.map((c) => [c.name, 100])) }
  const geometry = place({ left: columns.slice(0, 1), middle: columns.slice(1, 59), right: columns.slice(59) }, columns, layout, { select: false, expand: false, actions: 0 })

  it("keeps what is in view, and the widths add up wherever it is scrolled", () => {
    for (const x of [0, 1234, 2900, 99999]) {
      const scrolled = Math.min(x, geometry.total - 1000)
      const span = spanAt(geometry, scrolled, 1000)!
      const gaps = spanGaps(geometry, span)
      expect(gaps.before + (span.to - span.from) * 100 + gaps.after).toBe(5800)
      expect(gaps.before).toBeLessThanOrEqual(scrolled)
      expect(gaps.before + (span.to - span.from) * 100).toBeGreaterThanOrEqual(Math.min(5800, scrolled + 800))
      expect(span.to - span.from).toBeLessThan(24)
    }
  })

  it("draws every column of a narrow table", () => {
    const few = place({ left: [], middle: columns.slice(0, 8), right: [] }, columns, layout, { select: false, expand: false, actions: 0 })
    expect(spanAt(few, 0, 300)).toBeNull()
  })
})
