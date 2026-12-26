"use client"

import * as React from "react"

import { useIsMobile } from "@/hooks/use-mobile"

/**
 * Whether the page list shows. A phone keeps its own answer: there the list
 * covers the page instead of sitting beside it, so it starts closed and
 * closes again (`closeOnPhone`) once a page is picked.
 */
export function useNoteTreePanel() {
  const isMobile = useIsMobile()
  const [column, setColumn] = React.useState(true)
  const [cover, setCover] = React.useState(false)
  const toggle = React.useCallback(
    () => (isMobile ? setCover((open) => !open) : setColumn((open) => !open)),
    [isMobile],
  )
  const closeOnPhone = React.useCallback(() => setCover(false), [])
  return { open: isMobile ? cover : column, column, cover, toggle, closeOnPhone }
}

/**
 * The page list's place: a column at the right that slides shut, or on a phone
 * the whole area under the notes' bar. Both states are attributes read by
 * CSS, so the first paint is right before the screen's width is known. The
 * list stays mounted either way and keeps its scroll and open folders. Its
 * parent is `relative`.
 */
export function NoteTreePanel({
  panel,
  children,
}: {
  panel: ReturnType<typeof useNoteTreePanel>
  children: React.ReactNode
}) {
  return (
    <div
      data-slot="note-tree-panel"
      data-state={panel.column ? "open" : "closed"}
      data-phone={panel.cover ? "open" : "closed"}
      aria-hidden={!panel.open}
      className="flex overflow-hidden max-md:bg-background max-md:absolute max-md:inset-x-0 max-md:top-10 max-md:bottom-0 max-md:z-10 max-md:data-[phone=closed]:hidden md:w-60 md:shrink-0 md:transition-[width] md:duration-200 md:ease-linear md:data-[state=closed]:w-0"
    >
      {children}
    </div>
  )
}
