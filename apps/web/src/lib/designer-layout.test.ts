import { describe, expect, it } from "vitest"

import { arrange, BOX_WIDTH, heightOf } from "./designer-layout"

const table = (name: string, columns: number, refs: string[] = []) => ({ name, columns: Array.from({ length: columns }), foreignKeys: refs.map((refTable) => ({ refTable })) })

describe("arrange", () => {
  it("places every table without overlap", () => {
    const tables = Array.from({ length: 23 }, (_, i) => table(`t${i}`, 2 + ((i * 7) % 15), i > 0 ? [`t${i % 5}`, "gone"] : []))
    const places = arrange(tables)
    expect(Object.keys(places)).toHaveLength(23)
    for (const a of tables) {
      for (const b of tables) {
        if (a.name === b.name) continue
        const [p, q] = [places[a.name]!, places[b.name]!]
        const apart = p.x + BOX_WIDTH <= q.x || q.x + BOX_WIDTH <= p.x || p.y + heightOf(a) <= q.y || q.y + heightOf(b) <= p.y
        expect(apart, `${a.name} and ${b.name}`).toBe(true)
      }
    }
  })
  it("handles none and one", () => {
    expect(arrange([])).toEqual({})
    expect(arrange([table("a", 1, ["a"])])).toEqual({ a: { x: 24, y: 24 } })
  })
})
