/**
 * Where each file was last read: the cursor, the line at the top, and the
 * last search result gone to. An editor is built again whenever its tab or
 * its session is shown, and starts from here. Memory only.
 */
export interface EditorPlace {
  anchor: number
  head: number
  /** The start of the first line in view. */
  top: number
  /** The `reveal` already gone to, so coming back does not go there again. */
  revealed: number | null
}

const LIMIT = 200
const places = new Map<string, EditorPlace>()

export function editorPlace(key: string | undefined): EditorPlace | undefined {
  return key === undefined ? undefined : places.get(key)
}

export function rememberPlace(key: string | undefined, change: Partial<EditorPlace>): void {
  if (key === undefined) return
  const place = { anchor: 0, head: 0, top: 0, revealed: null, ...places.get(key), ...change }
  places.delete(key)
  places.set(key, place)
  if (places.size > LIMIT) places.delete(places.keys().next().value!)
}

/** A remembered position in a document that may have become shorter. */
export function clampPlace(place: EditorPlace, length: number): EditorPlace {
  const within = (n: number) => Math.min(n, length)
  return { ...place, anchor: within(place.anchor), head: within(place.head), top: within(place.top) }
}
