"use client"

import * as React from "react"

import { TREE_FONT_SIZE } from "@/lib/tree-font-size"
import { cn } from "@/lib/utils"

/**
 * What the trees of the right-hand column share: the file tree and the
 * documentation. One density, one indent and one set of guides, all sized by
 * the tree's font-size preference, so the two read as the same sidebar.
 */

/**
 * The tree's font size, from the browser preference, kept current while the
 * tree is open. The default until mount, so the server and the first paint
 * agree.
 */
export function useTreeFontSize(): number {
  const [size, setSize] = React.useState(TREE_FONT_SIZE.defaultSize)
  React.useEffect(() => {
    setSize(TREE_FONT_SIZE.read())
    return TREE_FONT_SIZE.watch(setSize)
  }, [])
  return size
}

/** The scroller's classes; its `style` is `treeMetricsStyle`, whose variables these read. */
export const TREE_SCROLLER_CLASS = cn(
  "min-h-0 flex-1 overflow-auto outline-hidden",
  // VS Code's explorer density: every measure is a variable set below
  // from the font-size preference (`treeMetrics`), which at the 13px
  // default is a 22px row with a 16px icon. A row is exactly its line
  // tall, with nothing above or below it, so the hover and the
  // selection fill it edge to edge and rows sit flush -- which is also
  // what lets the list mount only the rows in view. The weight stays
  // normal when selected, so picking a row never reflows its name.
  "[&_[data-sidebar=menu-button]]:h-(--tree-row-height) [&_[data-sidebar=menu-button]]:leading-(--tree-row-height) [&_[data-sidebar=menu-button]]:py-0 [&_[data-sidebar=menu-button]]:gap-0 [&_[data-sidebar=menu-button]]:rounded-none [&_[data-sidebar=menu-button]]:font-normal! [&_[data-sidebar=menu-button]]:text-(length:--tree-font-size)",
  // Nesting is drawn inside the row: its left padding grows by one
  // indent a level (the depth is set on the item), so rows still run
  // the sidebar's full width. Inset focus ring: the scroller would clip
  // one drawn outside a full-width row.
  "[&_[data-sidebar=menu-button]]:pr-(--tree-pad-x) [&_[data-sidebar=menu-button]]:pl-[calc(var(--tree-pad-x)+var(--tree-indent)*var(--ucch-tree-depth,0))] [&_[data-sidebar=menu-button]]:focus-visible:ring-inset",
  "[&_[data-sidebar=menu-button]_[data-file-icon]]:size-(--tree-icon-size) [&_[data-sidebar=menu-button]_[data-file-icon]]:mr-(--tree-gap-label) [&_[data-tree-chevron]_svg]:size-(--tree-chevron-glyph)",
)

export const TREE_LABEL_CLASS =
  "h-(--tree-row-height) rounded-none px-(--tree-pad-x) text-[11px] font-normal tracking-[0.04em] uppercase"

/**
 * The fixed column at the start of a row that a folder's chevron is centred
 * in. Files and the name input keep it empty, so every icon at one depth
 * lines up.
 */
export function ChevronColumn({ children }: { children?: React.ReactNode }) {
  return (
    <span
      data-tree-chevron
      aria-hidden
      className="mr-(--tree-gap-chevron) flex size-(--tree-chevron-size) shrink-0 items-center justify-center"
    >
      {children}
    </span>
  )
}

/** The depth a tree row, and the guide under its children, indent by. */
export function depthStyle(depth: number): React.CSSProperties {
  return { "--ucch-tree-depth": depth } as React.CSSProperties
}

/**
 * The guide line under each open folder's chevron, running down beside its
 * contents: one per level a row is nested, drawn in the row itself now that
 * the rows are a flat list rather than nested ones.
 */
export function GuideLines({ depth }: { depth: number }) {
  const lines: React.ReactNode[] = []
  for (let level = 0; level < depth; level++) {
    lines.push(
      <span
        key={level}
        aria-hidden
        className="bg-sidebar-border pointer-events-none absolute inset-y-0 z-10 w-px opacity-60"
        style={{
          left: `calc(var(--tree-pad-x) + var(--tree-indent) * ${level} + var(--tree-chevron-size) / 2)`,
        }}
      />,
    )
  }
  return lines
}

/** A row's ⋯: there on hover, or while its menu is open. */
export const ROW_MENU_CLASS = cn(
  "top-1/2 right-1 size-(--tree-row-height) -translate-y-1/2 [&>svg]:size-3.5",
  "group-focus-within/row:opacity-100 group-hover/row:opacity-100 data-[popup-open]:opacity-100 md:opacity-0",
)
