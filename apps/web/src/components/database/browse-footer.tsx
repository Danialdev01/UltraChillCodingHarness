"use client"

import * as React from "react"
import { ChevronLeftIcon, ChevronRightIcon, ChevronsLeftIcon, ChevronsRightIcon, Loader2Icon } from "lucide-react"
import { ROW_PAGE_SIZES } from "@ucch/protocol/plain"
import type { RowPage } from "@ucch/protocol"

import { selectClass } from "@/components/database/fields"
import type { GridLayout } from "@/components/data-grid/layout"
import { RowsModeSwitch } from "@/components/data-grid/panels"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

/** How many rows there are, and the way through them. */
export function BrowseFooter({
  data,
  layout,
  onLayout,
  page,
  onPage,
  pageSize,
  onPageSize,
  shown,
}: {
  data: { page: RowPage | null; adding: boolean; atMax: boolean; groups: unknown[] | null; groupsCut: boolean }
  layout: GridLayout
  onLayout: (next: GridLayout) => void
  page: number
  onPage: (page: number) => void
  pageSize: number
  onPageSize: (size: number) => void
  shown: number
}) {
  const total = data.page?.total ?? 0
  const about = data.page && !data.page.exact ? "~" : ""
  const last = Math.max(1, Math.ceil(total / pageSize))
  const first = (page - 1) * pageSize + 1
  const paged = layout.mode === "pages" && !layout.groupBy

  return (
    <div className="text-muted-foreground flex min-h-10 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t px-3 py-1 text-xs">
      {data.page && (
        <span className="flex items-center gap-1.5 tabular-nums">
          {layout.groupBy
            ? `${data.groups?.length ?? 0}${data.groupsCut ? "+" : ""} groups · ${about}${total.toLocaleString()} rows`
            : paged
              ? shown === 0
                ? "0 rows"
                : `${first.toLocaleString()}–${(first + shown - 1).toLocaleString()} of ${about}${total.toLocaleString()} rows`
              : `${shown.toLocaleString()} of ${about}${total.toLocaleString()} rows`}
          {data.adding && <Loader2Icon className="size-3 animate-spin" />}
          {data.atMax && <span>· filter to see the rest</span>}
        </span>
      )}
      {!layout.groupBy && (
        <div className="ml-auto flex items-center gap-2">
          <RowsModeSwitch layout={layout} onLayout={onLayout} />
          {paged && (
            <>
              <label className="flex items-center gap-1.5">
                <span className="hidden sm:inline">Rows per page</span>
                <select value={pageSize} aria-label="Rows per page" onChange={(e) => onPageSize(Number(e.target.value))} className={cn(selectClass, "h-7 text-xs")}>
                  {ROW_PAGE_SIZES.map((n) => (
                    <option key={n}>{n}</option>
                  ))}
                </select>
              </label>
              <span className="flex items-center">
                <Step icon={ChevronsLeftIcon} label="First page" disabled={page <= 1} onClick={() => onPage(1)} />
                <Step icon={ChevronLeftIcon} label="Previous page" disabled={page <= 1} onClick={() => onPage(page - 1)} />
                <PageInput key={page} page={page} last={last} onPage={onPage} />
                <Step icon={ChevronRightIcon} label="Next page" disabled={page >= last} onClick={() => onPage(page + 1)} />
                <Step icon={ChevronsRightIcon} label="Last page" disabled={page >= last} onClick={() => onPage(last)} />
              </span>
            </>
          )}
        </div>
      )}
    </div>
  )
}

function Step({ icon: Icon, label, disabled, onClick }: { icon: typeof ChevronLeftIcon; label: string; disabled: boolean; onClick: () => void }) {
  return (
    <Button variant="ghost" size="icon-sm" title={label} disabled={disabled} onClick={onClick}>
      <Icon />
      <span className="sr-only">{label}</span>
    </Button>
  )
}

function PageInput({ page, last, onPage }: { page: number; last: number; onPage: (page: number) => void }) {
  const [text, setText] = React.useState(String(page))
  const go = () => {
    const next = Math.min(last, Math.max(1, Math.floor(Number(text)) || page))
    setText(String(next))
    if (next !== page) onPage(next)
  }
  return (
    <span className="flex items-center gap-1 px-1 whitespace-nowrap tabular-nums">
      Page
      <input
        aria-label="Page"
        inputMode="numeric"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={go}
        onKeyDown={(e) => e.key === "Enter" && go()}
        className="border-input bg-background text-foreground focus-visible:ring-ring h-6 w-10 rounded border text-center outline-none focus-visible:ring-2"
      />
      of {last.toLocaleString()}
    </span>
  )
}
