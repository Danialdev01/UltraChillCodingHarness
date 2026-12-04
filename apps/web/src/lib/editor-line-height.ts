/**
 * The file editor's line height, as a multiple of its font size -- or `null`
 * for automatic, the shipped look, where the line follows the font (see
 * `editorLineHeightPx`).
 *
 * A per-browser preference like the font size: kept in `localStorage` and
 * announced on the document when it changes, so an open editor re-lays its
 * lines without being torn down. Clamped rather than rejected, so a stale or
 * hand-edited value still comes up as something readable.
 */

export const MIN_EDITOR_LINE_HEIGHT = 1
export const MAX_EDITOR_LINE_HEIGHT = 3
/** How far one press of the stepper moves it. */
export const EDITOR_LINE_HEIGHT_STEP = 0.1

/** Where the choice lives between visits. */
export const EDITOR_LINE_HEIGHT_STORAGE_KEY = "ucch:editor-line-height"

/** Dispatched on `document` when the choice changes, with the new value as `detail`. */
export const EDITOR_LINE_HEIGHT_EVENT = "ucch:editor-line-height"

/** A multiple to one decimal place within range, or null for anything that is not one. */
export function parseEditorLineHeight(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN
  if (!Number.isFinite(n)) return null
  const clamped = Math.min(MAX_EDITOR_LINE_HEIGHT, Math.max(MIN_EDITOR_LINE_HEIGHT, n))
  return Math.round(clamped * 10) / 10
}

/** The stored multiple, or null for automatic. */
export function readEditorLineHeight(): number | null {
  try {
    return parseEditorLineHeight(globalThis.localStorage?.getItem(EDITOR_LINE_HEIGHT_STORAGE_KEY))
  } catch {
    return null
  }
}

/** Stores a multiple, clamped, or null to go back to automatic. Returns what is now in force. */
export function writeEditorLineHeight(value: number | null): number | null {
  const height = parseEditorLineHeight(value)
  try {
    if (height === null) globalThis.localStorage?.removeItem(EDITOR_LINE_HEIGHT_STORAGE_KEY)
    else globalThis.localStorage?.setItem(EDITOR_LINE_HEIGHT_STORAGE_KEY, String(height))
  } catch {
    /* nothing to do: the choice simply is not remembered */
  }
  globalThis.document?.dispatchEvent(new CustomEvent(EDITOR_LINE_HEIGHT_EVENT, { detail: height }))
  return height
}

/**
 * Calls `listener` whenever the choice changes, in this tab or another of
 * the same browser. Returns the unsubscribe.
 */
export function watchEditorLineHeight(listener: (height: number | null) => void): () => void {
  const doc = globalThis.document
  if (!doc) return () => {}
  function onLocal(e: Event) {
    listener(parseEditorLineHeight((e as CustomEvent<unknown>).detail))
  }
  function onStorage(e: StorageEvent) {
    if (e.key === EDITOR_LINE_HEIGHT_STORAGE_KEY) listener(parseEditorLineHeight(e.newValue))
  }
  doc.addEventListener(EDITOR_LINE_HEIGHT_EVENT, onLocal)
  globalThis.addEventListener?.("storage", onStorage)
  return () => {
    doc.removeEventListener(EDITOR_LINE_HEIGHT_EVENT, onLocal)
    globalThis.removeEventListener?.("storage", onStorage)
  }
}

/**
 * The line height in pixels for a font size and a chosen multiple.
 *
 * Automatic keeps the shipped look: 24px lines at 12px, following the font
 * once it outgrows them so a 20px face is not cramped onto a 24px line, with
 * the leading above and below trimmed by a tenth.
 */
export function editorLineHeightPx(fontPx: number, multiple: number | null): number {
  if (multiple !== null) return Math.round(fontPx * multiple * 10) / 10
  return fontPx + (Math.max(24, Math.round(fontPx * 1.5)) - fontPx) * 0.9
}
