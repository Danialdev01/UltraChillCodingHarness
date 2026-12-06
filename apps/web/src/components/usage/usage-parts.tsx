"use client"

import * as React from "react"

import { cn } from "@/lib/utils"

/**
 * The building blocks every card on Settings → Admin → Usage is made of:
 * the card with its title row, an inset tile, a progress track with a limit
 * marker. Colours are theme tokens only (`ui-color-lint.test.ts`).
 */

export function UsageCard({
  id,
  title,
  description,
  actions,
  className,
  children,
}: {
  id?: string
  title: React.ReactNode
  description?: React.ReactNode
  actions?: React.ReactNode
  className?: string
  children: React.ReactNode
}) {
  const headingId = React.useId()
  return (
    <section
      id={id}
      aria-labelledby={headingId}
      className={cn("bg-card flex min-w-0 scroll-mt-4 flex-col gap-4 rounded-xl border p-4 sm:p-[18px]", className)}
    >
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <h2 id={headingId} className="text-[15px] font-semibold">
            {title}
          </h2>
          {description && <p className="text-muted-foreground mt-0.5 max-w-[640px] text-xs">{description}</p>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-3">{actions}</div>}
      </div>
      {children}
    </section>
  )
}

export type Tone = "neutral" | "ok" | "warn" | "danger" | "muted"

export const TONE_TEXT: Record<Tone, string> = {
  neutral: "text-foreground",
  ok: "text-success",
  warn: "text-warning",
  danger: "text-danger",
  muted: "text-muted-foreground",
}

/** A figure inside a card: label, value, a note under it. */
export function InsetTile({
  label,
  value,
  note,
  tone = "neutral",
  noteTone = "muted",
  title,
  className,
}: {
  label: React.ReactNode
  value: React.ReactNode
  note?: React.ReactNode
  tone?: Tone
  noteTone?: Tone
  title?: string
  className?: string
}) {
  return (
    <div className={cn("bg-muted/40 flex min-w-0 flex-col gap-1 rounded-lg border p-3", className)} title={title}>
      <span className="text-muted-foreground text-xs font-medium tracking-wide">{label}</span>
      <span className={cn("font-mono text-lg font-medium tabular-nums", TONE_TEXT[tone])}>{value}</span>
      {note && <span className={cn("text-[11px]", TONE_TEXT[noteTone])}>{note}</span>}
    </div>
  )
}

/** A track 8px high, filled to `percent`, with an optional limit marker. */
export function Track({
  percent,
  marker,
  tone = "primary",
  label,
  className,
}: {
  percent: number
  marker?: number | null
  tone?: "primary" | "info" | "warn" | "danger" | "chart"
  label: string
  className?: string
}) {
  const fill = {
    primary: "bg-primary",
    info: "bg-info",
    warn: "bg-warning",
    danger: "bg-danger",
    chart: "bg-chart-1",
  }[tone]
  const clamped = Math.min(100, Math.max(0, percent))
  return (
    <div
      className={cn("bg-muted relative h-2 rounded", className)}
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(clamped)}
    >
      <div className={cn("h-full rounded transition-[width] duration-200", fill)} style={{ width: `${clamped}%` }} />
      {marker != null && (
        <div
          className="bg-warning absolute -top-1 -bottom-1 w-0.5 rounded-full"
          style={{ left: `calc(${Math.min(100, Math.max(0, marker))}% - 1px)` }}
          title={`Limit ${marker}%`}
          aria-hidden
        />
      )}
    </div>
  )
}

/** A table that scrolls inside its card rather than widening the page. */
export function ScrollTable({ children, label }: { children: React.ReactNode; label: string }) {
  return (
    <div className="-mx-1 overflow-x-auto px-1" role="region" aria-label={label} tabIndex={0}>
      <table className="w-full border-collapse text-[13px]">{children}</table>
    </div>
  )
}

export const TH = "text-muted-foreground border-b px-2.5 py-2 text-left text-[11px] font-medium whitespace-nowrap"
export const TD = "border-b border-border/60 px-2.5 py-2.5 whitespace-nowrap"
export const NUM = "font-mono tabular-nums"

/** A status pill: words and a colour, never colour alone. */
export function Pill({ tone, children }: { tone: "running" | "paused" | "failed" | "idle"; children: React.ReactNode }) {
  const tones = {
    running: "bg-success-soft text-success",
    paused: "bg-warning-soft text-warning",
    failed: "bg-danger-soft text-danger",
    idle: "bg-muted text-muted-foreground",
  }
  return <span className={cn("inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium", tones[tone])}>{children}</span>
}

/** A segmented control with tab semantics: arrow keys move between options. */
export function SegmentedTabs<T extends string>({
  label,
  options,
  labels,
  value,
  onChange,
}: {
  label: string
  options: readonly T[]
  labels: Record<T, string>
  value: T
  onChange: (next: T) => void
}) {
  const refs = React.useRef<(HTMLButtonElement | null)[]>([])
  const move = (from: number, by: number) => {
    const next = (from + by + options.length) % options.length
    onChange(options[next]!)
    refs.current[next]?.focus()
  }
  return (
    <div role="tablist" aria-label={label} className="bg-card flex max-w-full overflow-x-auto rounded-lg border p-[3px]">
      {options.map((option, i) => {
        const selected = option === value
        return (
          <button
            key={option}
            ref={(el) => {
              refs.current[i] = el
            }}
            type="button"
            role="tab"
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(option)}
            onKeyDown={(e) => {
              if (e.key === "ArrowRight") move(i, 1)
              else if (e.key === "ArrowLeft") move(i, -1)
            }}
            className={cn(
              "focus-visible:ring-ring h-[30px] shrink-0 rounded-md px-3 text-xs font-medium whitespace-nowrap outline-none focus-visible:ring-2 max-md:h-11",
              selected ? "bg-ucch-active-bg text-ucch-active" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {labels[option]}
          </button>
        )
      })}
    </div>
  )
}
