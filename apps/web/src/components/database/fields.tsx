"use client"

import * as React from "react"

import { cn } from "@/lib/utils"

// Apart from the column form, whose validators would come with them into every page that has a checkbox.

export const selectClass =
  "border-input bg-background focus-visible:border-ring focus-visible:ring-ring h-8 rounded-lg border px-2 text-sm outline-none focus-visible:ring-3 disabled:opacity-50 dark:bg-input/30"

export function Flag({
  id,
  label,
  checked,
  disabled,
  onChange,
  className,
}: {
  id: string
  label: React.ReactNode
  checked: boolean
  disabled?: boolean
  onChange: (checked: boolean) => void
  className?: string
}) {
  return (
    <label htmlFor={id} className={cn("flex items-center gap-1.5", disabled && "opacity-60", className)}>
      <input
        id={id}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="accent-ucch-active size-3.5"
      />
      {label}
    </label>
  )
}
