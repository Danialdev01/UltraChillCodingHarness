import { describe, expect, it } from "vitest"
import type { DesignDoc } from "@ucch/protocol/plain"

import { boardToDoc, docToBoard, freshId, layoutChildren, swatchColor, type BoardShape } from "./design-doc"
import { DESIGN_TEMPLATES } from "./design-templates"

/** What the board would report back: page coordinates, from relative ones. */
function toPage(shapes: BoardShape[]): BoardShape[] {
  const byId = new Map(shapes.map((s) => [s.id, s]))
  const abs = (s: BoardShape): { x: number; y: number } => {
    const parent = s.parent ? byId.get(s.parent) : undefined
    const origin = parent ? abs(parent) : { x: 0, y: 0 }
    return { x: origin.x + s.x, y: origin.y + s.y }
  }
  return shapes.map((s) => ({ ...s, ...abs(s) }))
}

const doc: DesignDoc = {
  version: 1,
  title: "Poster",
  nodes: [
    { id: "bg", type: "rect", x: 0, y: 0, w: 50, h: 50, fill: "#000" },
    { id: "f", type: "frame", x: 100, y: 200, w: 1080, h: 1350, fill: "#ffffff", name: "Poster" },
    { id: "t", type: "text", parent: "f", x: 140, y: 260, w: 900, text: "Hello", size: 64, weight: 700, color: "#111" },
    { id: "e", type: "ellipse", parent: "f", x: 300, y: 400, w: 80, h: 80, stroke: "#f00", strokeWidth: 3 },
    { id: "h", type: "html", parent: "f", x: 100, y: 600, w: 400, h: 300, src: "designs/p/body.html", rotation: 15 },
    { id: "l", type: "line", x: 10, y: 100, dx: 50, dy: -20, stroke: "#333", strokeWidth: 2 },
  ],
}

describe("design file ↔ board", () => {
  it("puts frames first and makes children relative", () => {
    const board = docToBoard(doc)
    expect(board[0]).toMatchObject({ id: "f", type: "design-frame", x: 100, y: 200, parent: null })
    expect(board.find((s) => s.id === "t")).toMatchObject({ x: 40, y: 60, parent: "f" })
    expect(board.find((s) => s.id === "h")!.rotation).toBeCloseTo((15 * Math.PI) / 180)
    // A line going up is a box from its top edge.
    expect(board.find((s) => s.id === "l")).toMatchObject({ x: 10, y: 80, props: { w: 50, h: 20, down: false } })
  })

  it("comes back as the same nodes", () => {
    const back = boardToDoc(toPage(docToBoard(doc)), doc.title)
    const byId = new Map(back.nodes.map((n) => [n.id, n]))
    for (const node of doc.nodes) expect(byId.get(node.id)).toEqual(node)
  })

  it("drops a parent that is missing, not a frame, or a loop", () => {
    const board = docToBoard({
      version: 1,
      title: "",
      nodes: [
        { id: "a", type: "frame", parent: "b", x: 0, y: 0, w: 10, h: 10 },
        { id: "b", type: "frame", parent: "a", x: 0, y: 0, w: 10, h: 10 },
        { id: "c", type: "rect", parent: "nope", x: 5, y: 5, w: 1, h: 1 },
        { id: "d", type: "rect", parent: "c", x: 5, y: 5, w: 1, h: 1 },
      ],
    })
    expect(board.map((s) => s.parent)).toEqual([null, null, null, null])
  })

  it("builds every template into a frame and its parts", () => {
    for (const template of DESIGN_TEMPLATES) {
      const nodes = template.build(0, 0, "x")
      expect(nodes[0]!.type).toBe("frame")
      expect(new Set(nodes.map((n) => n.id)).size).toBe(nodes.length)
      expect(docToBoard({ version: 1, title: "", nodes }).every((s) => s.type === "design-frame" || s.parent === nodes[0]!.id)).toBe(true)
    }
  })
})

describe("auto-layout", () => {
  const frame = { w: 500, h: 200, gap: 10, padding: 20, columns: 2 }
  const kids = [
    { id: "a", w: 100, h: 50 },
    { id: "b", w: 60, h: 100 },
    { id: "c", w: 80, h: 40 },
  ]

  it("lays a row out from the padding, centred across", () => {
    expect(layoutChildren({ ...frame, layout: "row" }, kids)).toEqual([
      { id: "a", x: 20, y: 75 },
      { id: "b", x: 130, y: 50 },
      { id: "c", x: 200, y: 80 },
    ])
  })

  it("stacks a column", () => {
    expect(layoutChildren({ ...frame, layout: "column" }, kids).map((p) => p.y)).toEqual([20, 80, 190])
  })

  it("fills a grid's cells, each row as tall as its tallest", () => {
    // Cells are (500 - 40 - 10) / 2 = 225 wide.
    expect(layoutChildren({ ...frame, layout: "grid" }, kids)).toEqual([
      { id: "a", x: 20, y: 20 },
      { id: "b", x: 255, y: 20 },
      { id: "c", x: 20, y: 130 },
    ])
  })

  it("moves nothing without a layout", () => {
    expect(layoutChildren({ ...frame, layout: "none" }, kids)).toEqual([])
  })
})

describe("helpers", () => {
  it("finds a free id", () => {
    expect(freshId("rect", new Set(["rect-1", "rect-2"]))).toBe("rect-3")
  })

  it("spells a colour out for the swatch", () => {
    expect(swatchColor("#F0a")).toBe("#ff00aa")
    expect(swatchColor("#123456")).toBe("#123456")
    expect(swatchColor("tomato", "#000000")).toBe("#000000")
  })
})
