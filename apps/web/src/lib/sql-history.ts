/** SQL run and SQL kept, per database, in this browser only. */
const HISTORY_MAX = 50
const SAVED_MAX = 50
const TEXT_MAX = 20_000

export interface SavedQuery {
  name: string
  sql: string
}
export interface SqlNotebook {
  history: string[]
  saved: SavedQuery[]
}

const keyOf = (scope: string) => `ucch:db-sql:${scope}`

export function readNotebook(scope: string): SqlNotebook {
  try {
    const stored = JSON.parse(localStorage.getItem(keyOf(scope)) ?? "{}") as Partial<Record<keyof SqlNotebook, unknown>>
    return {
      history: Array.isArray(stored.history) ? stored.history.filter((s): s is string => typeof s === "string") : [],
      saved: Array.isArray(stored.saved) ? stored.saved.filter((s): s is SavedQuery => typeof s?.name === "string" && typeof s?.sql === "string") : [],
    }
  } catch {
    return { history: [], saved: [] }
  }
}

export function writeNotebook(scope: string, notebook: SqlNotebook): void {
  try {
    localStorage.setItem(keyOf(scope), JSON.stringify(notebook))
  } catch {
    /* full or refused: the list lasts until the tab closes */
  }
}

/** Anything that sets a password stays out of the browser's storage. */
const SECRET = /\b(?:identified|password)\b/i

export function remember(notebook: SqlNotebook, sql: string): SqlNotebook {
  if (SECRET.test(sql) || sql.length > TEXT_MAX) return notebook
  return { ...notebook, history: [sql, ...notebook.history.filter((s) => s !== sql)].slice(0, HISTORY_MAX) }
}

export function keep(notebook: SqlNotebook, query: SavedQuery): SqlNotebook {
  return { ...notebook, saved: [query, ...notebook.saved.filter((s) => s.name !== query.name)].slice(0, SAVED_MAX) }
}
