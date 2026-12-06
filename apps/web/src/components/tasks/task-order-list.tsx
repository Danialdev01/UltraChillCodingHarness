"use client"

import * as React from "react"
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react"

import { cn } from "@/lib/utils"

export interface OrderRow {
  id: string
  title: string
  /** Quiet text under the title. */
  detail?: string
  /** Text or an icon at the right, e.g. a run state. */
  trailing?: React.ReactNode
  /** Whether it is picked to run; omitted, the row has no checkbox. */
  checked?: boolean
  /** Settled rows (done, running) keep their place: no checkbox, no arrows. */
  fixed?: boolean
}

/**
 * Tasks in the order they will run, each with up and down buttons, and a
 * checkbox to leave one out. Moving one keeps the focus on the pressed
 * button (the row moves with it) and says the new place once, in a status
 * line, rather than announcing every row that shifted.
 */
export function TaskOrderList({
  rows,
  onMove,
  onToggle,
  disabled,
  className,
}: {
  rows: readonly OrderRow[]
  /** Moves the row at `index` by `delta` places among the movable rows. */
  onMove: (index: number, delta: number) => void
  onToggle?: (id: string, checked: boolean) => void
  disabled?: boolean
  className?: string
}) {
  const [status, setStatus] = React.useState("")
  const movable = rows.map((row, index) => ({ row, index })).filter(({ row }) => !row.fixed)
  const firstMovable = movable[0]?.index ?? -1
  const lastMovable = movable[movable.length - 1]?.index ?? -1
  let place = 0

  function move(index: number, delta: number) {
    const row = rows[index]
    if (!row) return
    onMove(index, delta)
    const at = movable.findIndex((m) => m.index === index) + delta
    setStatus(`Moved “${row.title}” to position ${Math.max(1, Math.min(movable.length, at + 1)) + (rows.length - movable.length)}`)
  }

  return (
    <>
      <ol className={cn("flex flex-col gap-0.5", className)}>
        {rows.map((row, index) => {
          place += 1
          const checkboxId = `task-order-${row.id}`
          return (
            <li key={row.id} className="flex items-center gap-1.5 rounded-md px-1 py-0.5">
              {row.checked !== undefined && !row.fixed ? (
                <input
                  id={checkboxId}
                  type="checkbox"
                  checked={row.checked}
                  disabled={disabled}
                  onChange={(e) => onToggle?.(row.id, e.target.checked)}
                  className="accent-primary size-3.5 shrink-0"
                />
              ) : (
                <span className="size-3.5 shrink-0" aria-hidden />
              )}
              <span className="text-muted-foreground w-5 shrink-0 text-right text-xs tabular-nums">{place}</span>
              <label
                htmlFor={row.checked !== undefined && !row.fixed ? checkboxId : undefined}
                className={cn(
                  "min-w-0 flex-1",
                  row.checked === false && "text-muted-foreground line-through decoration-1",
                )}
              >
                <span className="block truncate text-sm">{row.title}</span>
                {row.detail && <span className="text-muted-foreground line-clamp-1 text-xs">{row.detail}</span>}
              </label>
              {row.trailing}
              {!row.fixed && (
                <span className="flex shrink-0 items-center">
                  <OrderButton
                    label={`Move “${row.title}” up`}
                    disabled={disabled || index === firstMovable}
                    onClick={() => move(index, -1)}
                  >
                    <ArrowUpIcon className="size-3.5" />
                  </OrderButton>
                  <OrderButton
                    label={`Move “${row.title}” down`}
                    disabled={disabled || index === lastMovable}
                    onClick={() => move(index, 1)}
                  >
                    <ArrowDownIcon className="size-3.5" />
                  </OrderButton>
                </span>
              )}
            </li>
          )
        })}
      </ol>
      <p role="status" className="sr-only">
        {status}
      </p>
    </>
  )
}

function OrderButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string
  disabled?: boolean
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="text-muted-foreground hover:text-foreground hover:bg-background/60 focus-visible:ring-ring grid size-6 place-items-center rounded outline-none focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-30 pointer-coarse:size-9"
    >
      {children}
    </button>
  )
}
