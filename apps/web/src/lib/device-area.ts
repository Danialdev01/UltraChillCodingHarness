/** What of the page can lie over the area the app draws "This device" in. */
const COVERS = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-slot="sheet-content"]'

interface Box { left: number; top: number; right: number; bottom: number }

export const overlaps = (a: Box, b: Box) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom

/** Where the app may draw over `element`: null while something of the page lies on it, which the app's view would hide. */
export function freeArea(element: HTMLElement): { x: number; y: number; width: number; height: number } | null {
  const box = element.getBoundingClientRect()
  if (box.width <= 0 || box.height <= 0) return null
  for (const cover of document.querySelectorAll<HTMLElement>(COVERS)) {
    const over = cover.getBoundingClientRect()
    if (over.width > 0 && over.height > 0 && overlaps(box, over)) return null
  }
  return { x: box.left, y: box.top, width: box.width, height: box.height }
}
