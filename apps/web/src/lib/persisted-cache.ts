/**
 * Reads a persisted query client as `lib/query-client.tsx` stores it in
 * IndexedDB: a structured-clone object, or a JSON string from an older save
 * (or from a value that could not be cloned). No imports, so the offline page
 * can read the cache without pulling in the query client.
 */
export function readPersisted<T extends object>(raw: unknown): T | null {
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw)
      return parsed && typeof parsed === "object" ? (parsed as T) : null
    } catch {
      return null
    }
  }
  return raw && typeof raw === "object" ? (raw as T) : null
}
