/**
 * A design file (`@ucch/protocol/plain` `DesignDoc`) and the Design board's
 * shapes, each to the other, without tldraw: the board (`design-canvas.tsx`)
 * turns these plain records into its own, so the mapping -- the part worth
 * testing -- runs anywhere.
 *
 * The file keeps every position absolute, which is what a model can write
 * without arithmetic; tldraw keeps a child relative to its frame. The
 * conversion happens here, on the way in, and from page coordinates the
 * board measures, on the way out.
 */
import type {
  DesignDoc,
  DesignFrameNode,
  DesignLayout,
  DesignNode,
  DesignNodeType,
} from "@ucch/protocol/plain"

/** The board's shape type for each kind of node. */
export const SHAPE_TYPE = {
  frame: "design-frame",
  rect: "design-rect",
  ellipse: "design-rect",
  text: "design-text",
  image: "design-image",
  html: "design-html",
  line: "design-line",
} as const satisfies Record<DesignNodeType, string>

export type DesignShapeType = (typeof SHAPE_TYPE)[DesignNodeType]

export const DESIGN_SHAPE_TYPES: readonly DesignShapeType[] = [
  "design-frame",
  "design-rect",
  "design-text",
  "design-image",
  "design-html",
  "design-line",
]

export interface FrameProps {
  w: number
  h: number
  name: string
  fill: string
  layout: DesignLayout
  gap: number
  padding: number
  columns: number
}
export interface RectProps {
  w: number
  h: number
  kind: "rect" | "ellipse"
  name: string
  fill: string
  stroke: string
  strokeWidth: number
  radius: number
}
export interface TextProps {
  w: number
  h: number
  /** The file gave no width: one line, as wide as it needs. */
  autoWidth: boolean
  name: string
  text: string
  size: number
  font: "sans" | "serif" | "mono" | "draw"
  weight: number
  color: string
  align: "start" | "middle" | "end"
}
export interface MediaProps {
  w: number
  h: number
  name: string
  src: string
}
export interface LineProps {
  w: number
  h: number
  name: string
  /** Top-left to bottom-right; otherwise bottom-left to top-right. */
  down: boolean
  stroke: string
  strokeWidth: number
}

export type BoardShape =
  | BoardOf<"design-frame", FrameProps>
  | BoardOf<"design-rect", RectProps>
  | BoardOf<"design-text", TextProps>
  | BoardOf<"design-image", MediaProps>
  | BoardOf<"design-html", MediaProps>
  | BoardOf<"design-line", LineProps>

interface BoardOf<T extends DesignShapeType, P> {
  /** The node's id, without tldraw's `shape:`. */
  id: string
  type: T
  /** Relative to `parent` on the way in; page coordinates on the way out. */
  x: number
  y: number
  /** Radians, as tldraw keeps it. */
  rotation: number
  opacity: number
  parent: string | null
  props: P
}

/** Defaults for a node that leaves a field out, and for a shape added on the board. */
export const DEFAULTS = {
  frameFill: "#ffffff",
  rectFill: "#d4d4d8",
  textColor: "#111111",
  textSize: 32,
  stroke: "#111111",
  strokeWidth: 2,
} as const

const DEG = Math.PI / 180

/** A text's box before the browser has measured it: a fair guess from its length. */
export function estimateTextBox(text: string, size: number, width?: number): { w: number; h: number } {
  const lines = text.split("\n")
  const longest = Math.max(1, ...lines.map((line) => line.length))
  const w = width ?? Math.max(size, Math.ceil(longest * size * 0.55))
  const perLine = Math.max(1, Math.floor(w / (size * 0.55)))
  const rows = lines.reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / perLine)), 0)
  return { w, h: Math.ceil(rows * size * 1.25) }
}

/**
 * The file as board shapes, parents before children (tldraw needs a frame
 * to exist before anything goes in it), otherwise in the file's order, which
 * is the drawing order. Positions become relative to the parent; a `parent`
 * naming no frame, or making a loop, is dropped and the node sits on the
 * board.
 */
export function docToBoard(doc: DesignDoc): BoardShape[] {
  const byId = new Map(doc.nodes.map((node) => [node.id, node]))
  const parentOf = (node: DesignNode): DesignFrameNode | null => {
    const parent = node.parent ? byId.get(node.parent) : undefined
    return parent && parent.type === "frame" && parent.id !== node.id ? parent : null
  }
  // Depth, with loops cut: a node whose chain revisits itself has no parent.
  const depth = new Map<string, number>()
  const valid = new Map<string, DesignFrameNode | null>()
  for (const node of doc.nodes) {
    const seen = new Set([node.id])
    let d = 0
    let current = parentOf(node)
    let broken = false
    while (current) {
      if (seen.has(current.id)) {
        broken = true
        break
      }
      seen.add(current.id)
      d++
      current = parentOf(current)
    }
    valid.set(node.id, broken ? null : parentOf(node))
    depth.set(node.id, broken ? 0 : d)
  }
  const ordered = [...doc.nodes]
    .map((node, index) => ({ node, index }))
    .sort((a, b) => {
      // Frames that contain things first, shallowest first; then the rest in order.
      const fa = a.node.type === "frame" ? 0 : 1
      const fb = b.node.type === "frame" ? 0 : 1
      if (fa !== fb) return fa - fb
      if (fa === 0) return depth.get(a.node.id)! - depth.get(b.node.id)! || a.index - b.index
      return a.index - b.index
    })
    .map(({ node }) => node)

  return ordered.map((node) => {
    const parent = valid.get(node.id) ?? null
    const base = {
      id: node.id,
      x: node.x - (parent?.x ?? 0),
      y: node.y - (parent?.y ?? 0),
      rotation: (node.rotation ?? 0) * DEG,
      opacity: node.opacity ?? 1,
      parent: parent?.id ?? null,
    }
    const name = node.name ?? ""
    switch (node.type) {
      case "frame":
        return {
          ...base,
          type: "design-frame",
          props: {
            w: node.w,
            h: node.h,
            name,
            fill: node.fill ?? DEFAULTS.frameFill,
            layout: node.layout ?? "none",
            gap: node.gap ?? 24,
            padding: node.padding ?? 32,
            columns: node.columns ?? 2,
          },
        }
      case "rect":
      case "ellipse":
        return {
          ...base,
          type: "design-rect",
          props: {
            w: node.w,
            h: node.h,
            kind: node.type,
            name,
            fill: node.fill ?? "",
            stroke: node.stroke ?? "",
            strokeWidth: node.strokeWidth ?? (node.stroke ? DEFAULTS.strokeWidth : 0),
            radius: node.radius ?? 0,
          },
        }
      case "text": {
        const size = node.size ?? DEFAULTS.textSize
        const box = estimateTextBox(node.text, size, node.w)
        return {
          ...base,
          type: "design-text",
          props: {
            ...box,
            autoWidth: node.w === undefined,
            name,
            text: node.text,
            size,
            font: node.font ?? "sans",
            weight: node.weight ?? 400,
            color: node.color ?? DEFAULTS.textColor,
            align: node.align ?? "start",
          },
        }
      }
      case "image":
      case "html":
        return {
          ...base,
          type: node.type === "image" ? "design-image" : "design-html",
          props: { w: node.w, h: node.h, name, src: node.src },
        } as BoardShape
      case "line": {
        const down = Math.sign(node.dx) * Math.sign(node.dy) >= 0
        return {
          ...base,
          x: base.x + Math.min(0, node.dx),
          y: base.y + Math.min(0, node.dy),
          type: "design-line",
          props: {
            w: Math.abs(node.dx),
            h: Math.abs(node.dy),
            name,
            down,
            stroke: node.stroke ?? DEFAULTS.stroke,
            strokeWidth: node.strokeWidth ?? DEFAULTS.strokeWidth,
          },
        }
      }
    }
  })
}

const round = (n: number) => Math.round(n * 100) / 100

/**
 * The board, its shapes in drawing order with page coordinates, back into
 * the file. Only what differs from a default is written, so a file the
 * board saves reads like one a person would write.
 */
export function boardToDoc(shapes: readonly BoardShape[], title: string): DesignDoc {
  const nodes: DesignNode[] = shapes.map((shape) => {
    const rotation = round(shape.rotation / DEG) % 360
    const base = {
      id: shape.id,
      x: round(shape.x),
      y: round(shape.y),
      ...(shape.parent ? { parent: shape.parent } : {}),
      ...(rotation ? { rotation } : {}),
      ...(shape.opacity < 1 ? { opacity: round(shape.opacity) } : {}),
      ...(shape.props.name ? { name: shape.props.name } : {}),
    }
    const w = round(shape.props.w)
    const h = round(shape.props.h)
    switch (shape.type) {
      case "design-frame": {
        const p = shape.props
        return {
          ...base,
          type: "frame",
          w,
          h,
          fill: p.fill,
          ...(p.layout !== "none" ? { layout: p.layout, gap: p.gap, padding: p.padding } : {}),
          ...(p.layout === "grid" ? { columns: p.columns } : {}),
        }
      }
      case "design-rect": {
        const p = shape.props
        return {
          ...base,
          type: p.kind,
          w,
          h,
          ...(p.fill ? { fill: p.fill } : {}),
          ...(p.stroke && p.strokeWidth > 0 ? { stroke: p.stroke, strokeWidth: p.strokeWidth } : {}),
          ...(p.kind === "rect" && p.radius > 0 ? { radius: p.radius } : {}),
        }
      }
      case "design-text": {
        const p = shape.props
        return {
          ...base,
          type: "text",
          text: p.text,
          ...(p.autoWidth ? {} : { w }),
          size: p.size,
          ...(p.font !== "sans" ? { font: p.font } : {}),
          ...(p.weight !== 400 ? { weight: p.weight } : {}),
          color: p.color,
          ...(p.align !== "start" ? { align: p.align } : {}),
        }
      }
      case "design-image":
        return { ...base, type: "image", w, h, src: shape.props.src }
      case "design-html":
        return { ...base, type: "html", w, h, src: shape.props.src }
      case "design-line": {
        const p = shape.props
        return {
          ...base,
          y: p.down ? base.y : round(base.y + h),
          type: "line",
          dx: w,
          dy: p.down ? h : -h,
          stroke: p.stroke,
          strokeWidth: p.strokeWidth,
        }
      }
    }
  })
  return { version: 1, title, nodes }
}

export interface LayoutFrame {
  w: number
  h: number
  layout: DesignLayout
  gap: number
  padding: number
  columns: number
}

/**
 * Where a frame's auto-layout puts its children, relative to the frame: a
 * row or a column from the padding's corner, `gap` apart, centred across;
 * or a grid of equal cells, each child at its cell's top left. Sizes are
 * left alone -- a layout arranges, it does not stretch. `none` moves nothing.
 */
export function layoutChildren(
  frame: LayoutFrame,
  children: readonly { id: string; w: number; h: number }[],
): { id: string; x: number; y: number }[] {
  const { padding: p, gap } = frame
  switch (frame.layout) {
    case "none":
      return []
    case "row": {
      let x = p
      const inner = frame.h - 2 * p
      return children.map((child) => {
        const placed = { id: child.id, x, y: p + Math.max(0, (inner - child.h) / 2) }
        x += child.w + gap
        return placed
      })
    }
    case "column": {
      let y = p
      const inner = frame.w - 2 * p
      return children.map((child) => {
        const placed = { id: child.id, x: p + Math.max(0, (inner - child.w) / 2), y }
        y += child.h + gap
        return placed
      })
    }
    case "grid": {
      const columns = Math.max(1, Math.floor(frame.columns) || 1)
      const cell = (frame.w - 2 * p - gap * (columns - 1)) / columns
      // Each row as tall as its tallest child.
      const rows: number[] = []
      children.forEach((child, i) => {
        const row = Math.floor(i / columns)
        rows[row] = Math.max(rows[row] ?? 0, child.h)
      })
      const rowTop = rows.map((_, r) => p + rows.slice(0, r).reduce((sum, h) => sum + h + gap, 0))
      return children.map((child, i) => ({
        id: child.id,
        x: p + (i % columns) * (cell + gap),
        y: rowTop[Math.floor(i / columns)]!,
      }))
    }
  }
}

/** A short id for a node added on the board, unlike any already there. */
export function freshId(prefix: string, taken: ReadonlySet<string>): string {
  for (let n = 1; ; n++) {
    const id = `${prefix}-${n}`
    if (!taken.has(id)) return id
  }
}

/**
 * A colour as `<input type="color">` needs it, `#rrggbb`: a short hex is
 * spelled out; anything else (a name, rgb()) has no swatch value, so the
 * swatch shows `fallback` while the text field keeps what was written.
 */
export function swatchColor(value: string, fallback: string = DEFAULTS.textColor): string {
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(value)
  if (short) return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toLowerCase()
  return /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : fallback
}
