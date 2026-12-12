"use client"

import * as React from "react"

/**
 * How opaque the chat composer's frosted fill is, as a percent: 100 is the
 * solid box it always was, lower lets the conversation show through,
 * blurred (the `composer-glass` utility in globals.css).
 *
 * A per-browser preference like the editor's font size: kept in
 * `localStorage` and announced on the document when it changes, so an open
 * composer follows the slider at once. Clamped rather than rejected, so a
 * stale or hand-edited value still comes up as something readable.
 */

export const MIN_COMPOSER_GLASS = 40
export const MAX_COMPOSER_GLASS = 100
export const DEFAULT_COMPOSER_GLASS = 80

export const COMPOSER_GLASS_STORAGE_KEY = "ucch:composer-glass"
export const COMPOSER_GLASS_EVENT = "ucch:composer-glass"

/** A whole percent within range, or null for anything that is not one. */
export function parseComposerGlass(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN
  if (!Number.isFinite(n)) return null
  return Math.round(Math.min(MAX_COMPOSER_GLASS, Math.max(MIN_COMPOSER_GLASS, n)))
}

export function readComposerGlass(): number {
  try {
    return parseComposerGlass(globalThis.localStorage?.getItem(COMPOSER_GLASS_STORAGE_KEY)) ?? DEFAULT_COMPOSER_GLASS
  } catch {
    return DEFAULT_COMPOSER_GLASS
  }
}

/** Stores a percent, clamped; the default is stored as nothing. Returns what is now in force. */
export function writeComposerGlass(value: number): number {
  const glass = parseComposerGlass(value) ?? DEFAULT_COMPOSER_GLASS
  try {
    if (glass === DEFAULT_COMPOSER_GLASS) globalThis.localStorage?.removeItem(COMPOSER_GLASS_STORAGE_KEY)
    else globalThis.localStorage?.setItem(COMPOSER_GLASS_STORAGE_KEY, String(glass))
  } catch {
    /* nothing to do: the choice simply is not remembered */
  }
  globalThis.document?.dispatchEvent(new CustomEvent(COMPOSER_GLASS_EVENT, { detail: glass }))
  return glass
}

/** Calls `listener` when the choice changes, in this tab or another. Returns the unsubscribe. */
export function watchComposerGlass(listener: (glass: number) => void): () => void {
  const doc = globalThis.document
  if (!doc) return () => {}
  function onLocal(e: Event) {
    listener(parseComposerGlass((e as CustomEvent<unknown>).detail) ?? DEFAULT_COMPOSER_GLASS)
  }
  function onStorage(e: StorageEvent) {
    if (e.key === COMPOSER_GLASS_STORAGE_KEY) listener(parseComposerGlass(e.newValue) ?? DEFAULT_COMPOSER_GLASS)
  }
  doc.addEventListener(COMPOSER_GLASS_EVENT, onLocal)
  globalThis.addEventListener?.("storage", onStorage)
  return () => {
    doc.removeEventListener(COMPOSER_GLASS_EVENT, onLocal)
    globalThis.removeEventListener?.("storage", onStorage)
  }
}

/**
 * The choice in force, read after mount (so the first paint matches the
 * server's) and kept current.
 */
export function useComposerGlass(): number {
  const [glass, setGlass] = React.useState(DEFAULT_COMPOSER_GLASS)
  React.useEffect(() => {
    setGlass(readComposerGlass())
    return watchComposerGlass(setGlass)
  }, [])
  return glass
}

/** The style that hands the choice to the `composer-glass` utility. */
export function composerGlassStyle(glass: number): React.CSSProperties {
  return { "--ucch-composer-glass": `${glass}%` } as React.CSSProperties
}
