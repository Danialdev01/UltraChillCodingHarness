/** Where the designer puts its tables: the sizes, a first arrangement, and what the browser remembers. */

export const BOX_WIDTH = 220
export const BOX_HEAD = 30
export const BOX_ROW = 22
const GAP_X = 90
const GAP_Y = 40

export interface Point {
  x: number
  y: number
}
export type Places = Record<string, Point>

interface Box {
  name: string
  columns: readonly unknown[]
  foreignKeys: readonly { refTable: string }[]
}

export const heightOf = (table: { columns: readonly unknown[] }) => BOX_HEAD + table.columns.length * BOX_ROW + 6

/**
 * Tables that are linked next to each other: each group is walked along its
 * keys and poured into columns of about even height.
 */
export function arrange(tables: readonly Box[]): Places {
  const byName = new Map(tables.map((t) => [t.name, t]))
  const near = new Map<string, string[]>(tables.map((t) => [t.name, []]))
  for (const t of tables) {
    for (const fk of t.foreignKeys) {
      if (fk.refTable === t.name || !byName.has(fk.refTable)) continue
      near.get(t.name)!.push(fk.refTable)
      near.get(fk.refTable)!.push(t.name)
    }
  }
  const order: Box[] = []
  const seen = new Set<string>()
  const byLinks = [...tables].sort((a, b) => near.get(b.name)!.length - near.get(a.name)!.length)
  for (const start of byLinks) {
    const queue = [start.name]
    while (queue.length > 0) {
      const name = queue.shift()!
      if (seen.has(name)) continue
      seen.add(name)
      order.push(byName.get(name)!)
      queue.push(...near.get(name)!)
    }
  }
  const total = order.reduce((n, t) => n + heightOf(t) + GAP_Y, 0)
  const columns = Math.max(1, Math.round(Math.sqrt(total / (BOX_WIDTH + GAP_X))))
  const tall = total / columns
  const places: Places = {}
  let x = 24
  let y = 24
  for (const table of order) {
    if (y > 24 && y + heightOf(table) / 2 > tall) {
      x += BOX_WIDTH + GAP_X
      y = 24
    }
    places[table.name] = { x, y }
    y += heightOf(table) + GAP_Y
  }
  return places
}

const keyOf = (scope: string) => `ucch:db-designer:${scope}`

export function readPlaces(scope: string): Places {
  try {
    const stored = JSON.parse(localStorage.getItem(keyOf(scope)) ?? "{}") as Record<string, unknown>
    return Object.fromEntries(
      Object.entries(stored).filter((e): e is [string, Point] => {
        const at = e[1] as Partial<Point> | null
        return Number.isFinite(at?.x) && Number.isFinite(at?.y)
      }),
    )
  } catch {
    return {}
  }
}

export function writePlaces(scope: string, places: Places | null): void {
  try {
    if (places) localStorage.setItem(keyOf(scope), JSON.stringify(places))
    else localStorage.removeItem(keyOf(scope))
  } catch {
    /* private mode: kept until the page closes */
  }
}
