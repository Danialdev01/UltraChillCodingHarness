"use client"

import * as React from "react"
import { GripVerticalIcon } from "lucide-react"

import { cn } from "@/lib/utils"

/**
 * A short list put in order by its handles: dragged with a pointer, or
 * moved with the arrow keys while a handle has the focus.
 */
export function Sortable<T>({
  items,
  keyOf,
  label,
  onMove,
  children,
}: {
  items: readonly T[]
  keyOf: (item: T) => string
  label: (item: T) => string
  /** `to` is the place the item should have once moved. */
  onMove: (from: number, to: number) => void
  children: (item: T, index: number) => React.ReactNode
}) {
  const list = React.useRef<HTMLUListElement>(null)
  const [dragging, setDragging] = React.useState<{ from: number; to: number } | null>(null)

  function start(event: React.PointerEvent<HTMLElement>, from: number) {
    if (event.button !== 0) return
    event.preventDefault()
    const handle = event.currentTarget
    handle.focus()
    handle.setPointerCapture(event.pointerId)
    let to = from
    setDragging({ from, to })
    const move = (e: PointerEvent) => {
      const boxes = [...list.current!.children].map((el) => el.getBoundingClientRect())
      // Past the middle of a neighbour is past the neighbour.
      to = boxes.filter((box, i) => i !== from && e.clientY > box.top + box.height / 2).length
      setDragging({ from, to })
    }
    const end = () => {
      handle.removeEventListener("pointermove", move)
      handle.removeEventListener("lostpointercapture", end)
      setDragging(null)
      if (to !== from) onMove(from, to)
    }
    handle.addEventListener("pointermove", move)
    handle.addEventListener("lostpointercapture", end)
  }

  return (
    <ul ref={list} className="flex flex-col">
      {items.map((item, i) => {
        const line = dragging && dragging.to !== dragging.from && i === dragging.to
        return (
          <li
            key={keyOf(item)}
            className={cn(
              "relative flex items-center gap-1",
              dragging?.from === i && "bg-muted text-muted-foreground rounded-md",
              line && "before:bg-ucch-active before:absolute before:inset-x-0 before:h-0.5",
              line && (dragging.to > dragging.from ? "before:bottom-0" : "before:top-0"),
            )}
          >
            <button
              type="button"
              aria-label={`Move ${label(item)}`}
              onPointerDown={(e) => start(e, i)}
              onKeyDown={(e) => {
                const to = e.key === "ArrowUp" ? i - 1 : e.key === "ArrowDown" ? i + 1 : -1
                if (to < 0 || to >= items.length) return
                e.preventDefault()
                onMove(i, to)
              }}
              className="text-muted-foreground hover:text-foreground focus-visible:ring-ring shrink-0 cursor-grab touch-none rounded p-1 outline-none focus-visible:ring-2 active:cursor-grabbing"
            >
              <GripVerticalIcon className="size-3.5" />
            </button>
            {children(item, i)}
          </li>
        )
      })}
    </ul>
  )
}
