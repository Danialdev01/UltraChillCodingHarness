"use client"

import * as React from "react"
import { CopyIcon, DownloadIcon, PenLineIcon, Trash2Icon, XIcon } from "lucide-react"
import type { Cell, TableDetail } from "@ucch/protocol"

import { Flag, selectClass } from "@/components/database/fields"
import { toTsv } from "@/components/data-grid/range"
import type { GridRow } from "@/components/data-grid/types"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { parseCellInput } from "@/lib/db-cells"
import { downloadText, toCsv } from "@/lib/table-file"
import { cn } from "@/lib/utils"

/** What can be done to the rows ticked, floating over the grid while any are. */
export function SelectionToolbar({
  table,
  detail,
  rows,
  readOnly,
  onSet,
  onDelete,
  onClear,
}: {
  table: string
  detail: TableDetail
  rows: GridRow[]
  readOnly: boolean
  onSet: (column: string, value: Cell) => void
  onDelete: () => void
  onClear: () => void
}) {
  const names = detail.columns.map((c) => c.name)
  const cells = () => rows.map((r) => r.cells)
  return (
    <div
      role="toolbar"
      aria-label="Selected rows"
      className="bg-popover animate-in fade-in-0 slide-in-from-bottom-2 absolute bottom-4 left-1/2 z-30 flex max-w-[calc(100%-1rem)] -translate-x-1/2 items-center gap-1 overflow-x-auto rounded-lg p-1.5 text-xs shadow-lg ring-1 ring-foreground/10 motion-reduce:animate-none"
    >
      <span className="px-2 whitespace-nowrap">
        <span className="font-medium tabular-nums">{rows.length.toLocaleString()}</span> selected
      </span>
      {!readOnly && <SetValue detail={detail} onSet={onSet} />}
      <Button variant="ghost" size="sm" onClick={() => void navigator.clipboard?.writeText(toTsv([names, ...cells()]))}>
        <CopyIcon />
        Copy
      </Button>
      <Button variant="ghost" size="sm" onClick={() => downloadText(`${table}-selected.csv`, toCsv(names, cells()))}>
        <DownloadIcon />
        Export
      </Button>
      {!readOnly && (
        <Button variant="ghost" size="sm" className="text-destructive hover:text-destructive" onClick={onDelete}>
          <Trash2Icon />
          Delete
        </Button>
      )}
      <Button variant="ghost" size="icon-sm" title="Clear selection" onClick={onClear}>
        <XIcon />
        <span className="sr-only">Clear selection</span>
      </Button>
    </div>
  )
}

function SetValue({ detail, onSet }: { detail: TableDetail; onSet: (column: string, value: Cell) => void }) {
  const columns = detail.columns.filter((c) => !c.generated && !c.primary && c.kind !== "bytes")
  const [open, setOpen] = React.useState(false)
  const [name, setName] = React.useState(columns[0]?.name ?? "")
  const [value, setValue] = React.useState("")
  const [asNull, setAsNull] = React.useState(false)
  const column = columns.find((c) => c.name === name)
  if (!column) return null
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={<Button variant="ghost" size="sm" />}>
        <PenLineIcon />
        Set value
      </PopoverTrigger>
      <PopoverContent side="top" sideOffset={10} className="w-64 p-3">
        <form
          className="flex flex-col gap-2 text-xs"
          onSubmit={(e) => {
            e.preventDefault()
            onSet(name, asNull ? null : parseCellInput(value, { kind: column.kind, nullable: false }))
            setOpen(false)
          }}
        >
          <select aria-label="Column" value={name} onChange={(e) => setName(e.target.value)} className={cn(selectClass, "h-7 text-xs")}>
            {columns.map((c) => (
              <option key={c.name}>{c.name}</option>
            ))}
          </select>
          <Input aria-label="New value" value={value} onChange={(e) => setValue(e.target.value)} disabled={asNull} placeholder="New value" autoFocus className="h-7 text-xs md:text-xs" />
          {column.nullable && <Flag id="bulk-null" label="NULL" checked={asNull} onChange={setAsNull} />}
          <Button type="submit" size="sm">
            Change selected
          </Button>
        </form>
      </PopoverContent>
    </Popover>
  )
}
