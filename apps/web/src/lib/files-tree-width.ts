/**
 * How wide the file tree's column is, in CSS pixels.
 *
 * It opens at its default and can be dragged wider, up to 40% more, but never
 * narrower: the default is already the narrowest a tree of nested names reads
 * well at. Dragged back near the default it snaps onto it, so returning to
 * the default is easy to hit exactly. The width is kept in the browser, so
 * the tree opens at whatever it was last left at.
 */

/** 18rem, the column's width before it could be resized. */
export const DEFAULT_FILES_TREE_WIDTH = 288
export const MAX_FILES_TREE_WIDTH = Math.round(DEFAULT_FILES_TREE_WIDTH * 1.4)
/** How close to the default a drag has to come to land on it. */
export const FILES_TREE_SNAP = 12

const STORAGE_KEY = "ucch:files-tree-width"

/** `width` held to the allowed range, snapped onto the default when close to it. */
export function clampFilesTreeWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_FILES_TREE_WIDTH
  if (width - DEFAULT_FILES_TREE_WIDTH < FILES_TREE_SNAP) return DEFAULT_FILES_TREE_WIDTH
  return Math.round(Math.min(width, MAX_FILES_TREE_WIDTH))
}

/** The width last left, or the default. */
export function readFilesTreeWidth(): number {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY)
    return stored === null ? DEFAULT_FILES_TREE_WIDTH : clampFilesTreeWidth(Number(stored))
  } catch {
    return DEFAULT_FILES_TREE_WIDTH
  }
}

export function writeFilesTreeWidth(width: number): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, String(clampFilesTreeWidth(width)))
  } catch {
    // Private mode or storage full: the width lasts until the page reloads.
  }
}
