import type { Cell } from "@ucch/protocol"

import type { CellAt, CellRange } from "./types"

/** Ranges of cells, and the text they become on the clipboard. Pure. */

export interface Rect {
  top: number
  bottom: number
  left: number
  right: number
}

export function rectOf({ anchor, focus }: CellRange): Rect {
  return {
    top: Math.min(anchor.row, focus.row),
    bottom: Math.max(anchor.row, focus.row),
    left: Math.min(anchor.col, focus.col),
    right: Math.max(anchor.col, focus.col),
  }
}

export const sizeOf = (r: Rect) => (r.bottom - r.top + 1) * (r.right - r.left + 1)

export function clampAt(at: CellAt, rows: number, cols: number): CellAt {
  return { row: Math.max(0, Math.min(rows - 1, at.row)), col: Math.max(0, Math.min(cols - 1, at.col)) }
}

const ARROWS: Record<string, [number, number]> = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }

/** Where a movement key takes the focus; null for a key that is not one. */
export function step(at: CellAt, key: string, opts: { far: boolean; page: number; rows: number; cols: number }): CellAt | null {
  const { far, page, rows, cols } = opts
  const arrow = ARROWS[key]
  if (arrow) {
    const reach = (n: number, size: number) => (n === 0 ? 0 : far ? n * size : n)
    return clampAt({ row: at.row + reach(arrow[0], rows), col: at.col + reach(arrow[1], cols) }, rows, cols)
  }
  if (key === "Home") return clampAt({ row: far ? 0 : at.row, col: 0 }, rows, cols)
  if (key === "End") return clampAt({ row: far ? rows - 1 : at.row, col: cols - 1 }, rows, cols)
  if (key === "PageUp") return clampAt({ row: at.row - page, col: at.col }, rows, cols)
  if (key === "PageDown") return clampAt({ row: at.row + page, col: at.col }, rows, cols)
  return null
}

export function cellText(cell: Cell): string {
  if (cell === null) return ""
  if (typeof cell === "object") return cell.$bytes
  return String(cell)
}

/** Tab-separated, quoted the way a spreadsheet reads it back. */
export function toTsv(cells: Cell[][]): string {
  return cells
    .map((row) =>
      row
        .map((cell) => {
          const text = cellText(cell)
          return /["\t\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
        })
        .join("\t"),
    )
    .join("\n")
}

export function parseTsv(text: string): string[][] {
  const rows: string[][] = [[]]
  let field = ""
  let quoted = false
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]!
    if (quoted) {
      if (c !== '"') field += c
      else if (text[i + 1] === '"') {
        field += '"'
        i += 1
      } else quoted = false
    } else if (c === '"' && field === "") quoted = true
    else if (c === "\t") {
      rows.at(-1)!.push(field)
      field = ""
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i += 1
      rows.at(-1)!.push(field)
      field = ""
      rows.push([])
    } else field += c
  }
  if (field !== "" || rows.at(-1)!.length > 0) rows.at(-1)!.push(field)
  else if (rows.length > 1) rows.pop()
  return rows
}

/**
 * Which pasted value each cell takes. One value fills the whole selection,
 * and a block repeats across a selection that is a whole multiple of it;
 * otherwise it is laid down once from the top left, cut at the grid's edge.
 */
export function pasteTargets(block: string[][], rect: Rect, rows: number, cols: number): { at: CellAt; text: string }[] {
  const height = block.length
  const width = Math.max(...block.map((r) => r.length), 0)
  if (height === 0 || width === 0) return []
  const tall = rect.bottom - rect.top + 1
  const wide = rect.right - rect.left + 1
  const tiles = tall % height === 0 && wide % width === 0
  const out: { at: CellAt; text: string }[] = []
  for (let r = 0; r < (tiles ? tall : height); r += 1) {
    for (let c = 0; c < (tiles ? wide : width); c += 1) {
      const at = { row: rect.top + r, col: rect.left + c }
      if (at.row >= rows || at.col >= cols) continue
      out.push({ at, text: block[r % height]![c % width] ?? "" })
    }
  }
  return out
}

/** The selection dragged by its corner: down, up, left or right, whichever the pointer went furthest. */
export function fillRect(source: Rect, to: CellAt): Rect {
  const down = to.row - source.bottom
  const up = source.top - to.row
  const right = to.col - source.right
  const left = source.left - to.col
  const most = Math.max(down, up, right, left)
  if (most <= 0) return source
  if (most === down) return { ...source, bottom: to.row }
  if (most === up) return { ...source, top: to.row }
  if (most === right) return { ...source, right: to.col }
  return { ...source, left: to.col }
}

/**
 * What a filled line holds past its source: a run of evenly spaced whole
 * numbers goes on counting, anything else repeats.
 */
export function fillValue(source: Cell[], offset: number): Cell {
  const size = source.length
  const numbers = source.every((v): v is number => typeof v === "number" && Number.isInteger(v))
  if (numbers && size > 1) {
    const by = (source[1] as number) - (source[0] as number)
    if (source.every((v, i) => i === 0 || (v as number) - (source[i - 1] as number) === by)) return (source[0] as number) + by * offset
  }
  return source[((offset % size) + size) % size]!
}

/** Every cell a fill writes, with its value. `at` reads the source. */
export function fillEdits(source: Rect, target: Rect, at: (row: number, col: number) => Cell): { at: CellAt; value: Cell }[] {
  const out: { at: CellAt; value: Cell }[] = []
  const vertical = target.top !== source.top || target.bottom !== source.bottom
  for (let row = target.top; row <= target.bottom; row += 1) {
    for (let col = target.left; col <= target.right; col += 1) {
      if (row >= source.top && row <= source.bottom && col >= source.left && col <= source.right) continue
      const line: Cell[] = []
      if (vertical) for (let r = source.top; r <= source.bottom; r += 1) line.push(at(r, col))
      else for (let c = source.left; c <= source.right; c += 1) line.push(at(row, c))
      out.push({ at: { row, col }, value: fillValue(line, vertical ? row - source.top : col - source.left) })
    }
  }
  return out
}
