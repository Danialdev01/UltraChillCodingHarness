"use client"

import * as React from "react"
import { Loader2Icon, RefreshCwIcon, SearchIcon } from "lucide-react"

import { errorText } from "@/components/database/db-context"
import { TableRowsSkeleton } from "@/components/page-skeletons"
import { Button } from "@/components/ui/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { cn } from "@/lib/utils"

/** What the database tabs are built from: a page, a read with its three states, a table, a form in a dialog. */

export interface Loaded<T> {
  data: T | null
  error: string | null
  busy: boolean
  reload: () => Promise<void>
}

/** One read from the server. `load` is memoised by the caller; a new one is a new read. */
export function useLoaded<T>(load: () => Promise<T>): Loaded<T> {
  const [state, setState] = React.useState<{ data: T | null; error: string | null; busy: boolean }>({ data: null, error: null, busy: true })
  const turn = React.useRef(0)
  const reload = React.useCallback(async () => {
    const mine = ++turn.current
    setState((s) => ({ ...s, busy: true }))
    try {
      const data = await load()
      if (mine === turn.current) setState({ data, error: null, busy: false })
    } catch (error) {
      if (mine === turn.current) setState((s) => ({ ...s, error: errorText(error), busy: false }))
    }
  }, [load])
  React.useEffect(() => {
    setState({ data: null, error: null, busy: true })
    void reload()
    return () => {
      turn.current++
    }
  }, [reload])
  return { ...state, reload }
}

export function TabPage({ title, note, actions, onRefresh, busy, children }: { title: string; note?: React.ReactNode; actions?: React.ReactNode; onRefresh?: () => void; busy?: boolean; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-4 p-4">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
        <div className="min-w-0">
          <h2 className="text-sm font-medium">{title}</h2>
          {note && <p className="text-muted-foreground text-xs">{note}</p>}
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {onRefresh && (
            <Button variant="ghost" size="icon-sm" onClick={onRefresh} title="Refresh">
              <RefreshCwIcon className={cn(busy && "animate-spin motion-reduce:animate-none")} />
              <span className="sr-only">Refresh</span>
            </Button>
          )}
          {actions}
        </div>
      </div>
      {children}
    </div>
  )
}

export function Problem({ children, onRetry }: { children: React.ReactNode; onRetry?: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <p role="alert" className="text-destructive min-w-0 text-sm wrap-anywhere">
        {children}
      </p>
      {onRetry && (
        <Button variant="outline" size="xs" onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  )
}

/** A read's outcome: a skeleton, its error, or what to draw with it. An error over old data keeps the data. */
export function Outcome<T>({ of, children }: { of: Loaded<T>; children: (data: T) => React.ReactNode }) {
  return (
    <>
      {of.error && <Problem onRetry={() => void of.reload()}>{of.error}</Problem>}
      {of.data !== null ? (
        children(of.data)
      ) : of.error ? null : (
        <div className="rounded-lg border">
          <TableRowsSkeleton />
        </div>
      )}
    </>
  )
}

export function FilterBox({ value, onChange, label, className }: { value: string; onChange: (next: string) => void; label: string; className?: string }) {
  return (
    <label className={cn("bg-background text-muted-foreground border-input focus-within:border-ring focus-within:ring-ring flex h-7 w-52 items-center gap-1.5 rounded-lg border px-2 text-xs focus-within:ring-2", className)}>
      <SearchIcon className="size-3.5 shrink-0" />
      <input value={value} onChange={(e) => onChange(e.target.value)} placeholder={label} aria-label={label} spellCheck={false} className="text-foreground placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent outline-none" />
    </label>
  )
}

export interface Head {
  label: string
  right?: boolean
  className?: string
}

/** A bordered table of short rows. Scrolls sideways in its own frame. */
export function Rows({ head, rows, empty }: { head: readonly (string | Head)[]; rows: readonly { key: string; cells: React.ReactNode[] }[]; empty: string }) {
  if (rows.length === 0) return <p className="text-muted-foreground rounded-lg border p-6 text-center text-sm">{empty}</p>
  const heads = head.map((h): Head => (typeof h === "string" ? { label: h } : h))
  return (
    <div className="overflow-hidden rounded-lg border">
      <Table>
        <TableHeader>
          <TableRow>
            {heads.map((h, i) => (
              <TableHead key={i} className={cn(h.right && "text-right", h.className)}>
                {h.label || <span className="sr-only">Actions</span>}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={row.key}>
              {row.cells.map((cell, i) => (
                <TableCell key={i} className={cn("text-xs", heads[i]?.right && "text-right tabular-nums", heads[i]?.className)}>
                  {cell}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  )
}

export function Chip({ children }: { children: React.ReactNode }) {
  return <span className="bg-muted text-muted-foreground rounded px-1.5 py-0.5 text-[11px] whitespace-nowrap">{children}</span>
}

/** One thing that can be done to the whole: what it does, and its control. */
export function Operation({ title, description, children }: { title: string; description: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-3 border-b p-4 last:border-b-0">
      <div className="min-w-48 flex-1">
        <h3 className="text-sm font-medium">{title}</h3>
        <p className="text-muted-foreground text-xs">{description}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">{children}</div>
    </div>
  )
}

export function Operations({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex max-w-3xl flex-col gap-2">
      <h2 className="text-sm font-medium">{title}</h2>
      <div className="rounded-lg border">{children}</div>
    </section>
  )
}

/** Something a button does: whether it is under way, and how it ended. */
export function useAction(): { pending: boolean; error: string | null; done: string | null; run: (what: () => Promise<string | void>) => Promise<void> } {
  const [state, setState] = React.useState<{ pending: boolean; error: string | null; done: string | null }>({ pending: false, error: null, done: null })
  const run = React.useCallback(async (what: () => Promise<string | void>) => {
    setState({ pending: true, error: null, done: null })
    try {
      const done = await what()
      setState({ pending: false, error: null, done: done ?? null })
    } catch (error) {
      setState({ pending: false, error: errorText(error), done: null })
    }
  }, [])
  return { ...state, run }
}

export function ActionNote({ of }: { of: { error: string | null; done: string | null } }) {
  if (of.error) return <Problem>{of.error}</Problem>
  return of.done ? (
    <p role="status" className="text-muted-foreground text-sm whitespace-pre-wrap">
      {of.done}
    </p>
  ) : null
}

/**
 * A form in a dialog. `onSubmit` throws to keep it open with the reason
 * under the fields, or returns "stay" to keep it open with what it found. Mounted only while open.
 */
export function FormDialog({
  title,
  description,
  submitLabel,
  destructive,
  wide,
  onSubmit,
  onClose,
  children,
}: {
  title: string
  description?: React.ReactNode
  submitLabel: string
  destructive?: boolean
  wide?: boolean
  onSubmit: () => Promise<void | "stay">
  onClose: () => void
  children: React.ReactNode
}) {
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  return (
    <Dialog open onOpenChange={(open) => !open && !pending && onClose()}>
      <DialogContent className={cn("max-h-[90svh] overflow-y-auto", wide ? "sm:max-w-3xl" : "sm:max-w-md")}>
        <form
          onSubmit={async (event) => {
            event.preventDefault()
            setPending(true)
            setError(null)
            try {
              if ((await onSubmit()) === "stay") setPending(false)
              else onClose()
            } catch (caught) {
              setError(errorText(caught))
              setPending(false)
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            {description && <DialogDescription>{description}</DialogDescription>}
          </DialogHeader>
          <fieldset disabled={pending} className="flex min-w-0 flex-col gap-3 py-4">
            {children}
            {error && <Problem>{error}</Problem>}
          </fieldset>
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" disabled={pending} />}>Cancel</DialogClose>
            <Button type="submit" variant={destructive ? "destructive" : "default"} disabled={pending}>
              {pending && <Loader2Icon className="animate-spin" />}
              {submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
