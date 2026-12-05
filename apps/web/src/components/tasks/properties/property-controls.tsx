"use client"

import * as React from "react"

import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"
import { PropertyPicker } from "./property-picker"
import type { PropertyField } from "./types"

interface ControlProps {
  field: PropertyField
  open: boolean
  onOpenChange: (open: boolean) => void
  className?: string
}

const FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-ring"

/**
 * A control that cannot be used now: it keeps its focus and its tooltip, so
 * the reason can be read, and says it through `aria-describedby` too.
 */
function DisabledControl({
  reason,
  className,
  children,
  label,
}: {
  reason: string
  className: string
  children: React.ReactNode
  label: string
}) {
  const id = React.useId()
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-disabled
            aria-label={label}
            aria-describedby={id}
            onClick={(e) => e.preventDefault()}
            className={cn(className, "cursor-not-allowed aria-disabled:opacity-50")}
          />
        }
      >
        {children}
        <span id={id} className="sr-only">
          {reason}
        </span>
      </TooltipTrigger>
      <TooltipContent>{reason}</TooltipContent>
    </Tooltip>
  )
}

/** What a chip or row says: the value with its own icon, or the field's name. */
function Face({ field, emptyText, accent }: { field: PropertyField; emptyText: string; accent?: boolean }) {
  if (field.value) {
    return (
      <>
        {field.value.icon}
        <span className="text-foreground min-w-0 truncate">{field.value.label}</span>
      </>
    )
  }
  return (
    <>
      <span className={cn("shrink-0", accent ? "text-ucch-active" : "text-muted-foreground")}>{field.emptyIcon}</span>
      <span className={cn("min-w-0 truncate", accent ? "text-ucch-active font-medium" : "text-muted-foreground")}>{emptyText}</span>
    </>
  )
}

const CHIP =
  "bg-muted/40 hover:bg-muted inline-flex h-7 max-w-56 items-center gap-1.5 rounded-md border px-2 text-xs transition-colors aria-expanded:bg-muted [&_svg]:size-3.5 [&_svg]:shrink-0 pointer-coarse:h-11"

/** A pill in the New task chip row: icon and value, or the field's name. */
export function PropertyChip({ field, open, onOpenChange, className }: ControlProps) {
  const label = field.value ? `${field.name}: ${field.value.label}` : field.name
  if (field.disabledReason) {
    return (
      <DisabledControl reason={field.disabledReason} className={cn(CHIP, FOCUS, className)} label={label}>
        <Face field={field} emptyText={field.name} />
      </DisabledControl>
    )
  }
  return (
    <PropertyPicker
      field={field}
      open={open}
      onOpenChange={onOpenChange}
      trigger={
        <button
          type="button"
          aria-label={`${label} (${field.shortcut.toUpperCase()})`}
          data-property={field.key}
          className={cn(CHIP, FOCUS, className)}
        >
          <Face field={field} emptyText={field.name} />
        </button>
      }
    />
  )
}

const ROW =
  "hover:bg-muted grid h-8 w-full grid-cols-[96px_minmax(0,1fr)] items-center rounded-md px-2 text-left text-[13px] transition-colors aria-expanded:bg-muted pointer-coarse:h-11"

/** A label and its value across the panel's Properties column. */
export function PropertyRow({
  field,
  open,
  onOpenChange,
  className,
  highlight,
}: ControlProps & {
  /** The next thing to fill in: its empty value is drawn in the accent. */
  highlight?: boolean
}) {
  const emptyText = field.emptyLabel ?? `No ${field.name.toLowerCase()}`
  const face = (
    <>
      <span className="text-muted-foreground truncate text-xs">{field.name}</span>
      <span className="flex min-w-0 items-center gap-1.5 [&_svg]:size-3.5 [&_svg]:shrink-0">
        <Face field={field} emptyText={emptyText} accent={highlight} />
      </span>
    </>
  )
  const label = `${field.name}: ${field.value?.label ?? emptyText}`
  if (field.disabledReason) {
    return (
      <DisabledControl reason={field.disabledReason} className={cn(ROW, FOCUS, className)} label={label}>
        {face}
      </DisabledControl>
    )
  }
  return (
    <PropertyPicker
      field={field}
      open={open}
      onOpenChange={onOpenChange}
      align="end"
      trigger={
        <button
          type="button"
          aria-label={`${label} (${field.shortcut.toUpperCase()})`}
          data-property={field.key}
          className={cn(ROW, FOCUS, className)}
        >
          {face}
        </button>
      }
    />
  )
}
