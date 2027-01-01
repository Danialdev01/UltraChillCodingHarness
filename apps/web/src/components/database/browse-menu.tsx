"use client"

import { CopyIcon, CopyPlusIcon, FilterIcon, FilterXIcon, PencilIcon, PinIcon, PinOffIcon, Rows3Icon, Trash2Icon } from "lucide-react"
import type { RowFilter } from "@ucch/protocol"

import type { MenuTarget } from "@/components/data-grid/data-grid"
import { groupFilter } from "@/components/data-grid/query"
import { DropdownMenuItem, DropdownMenuSeparator, DropdownMenuShortcut } from "@/components/ui/dropdown-menu"

/** What a right-click on a cell offers: for the cells selected, then for their row. */
export function BrowseMenu({
  target,
  readOnly,
  pinned,
  onFilter,
  onSetNull,
  onEdit,
  onDuplicate,
  onPin,
  onExpand,
  onDelete,
}: {
  target: MenuTarget
  readOnly: boolean
  pinned: boolean
  onFilter: (filter: RowFilter) => void
  onSetNull: () => void
  onEdit: () => void
  onDuplicate: () => void
  onPin: () => void
  onExpand: () => void
  onDelete: () => void
}) {
  const { column, value } = target
  const filterable = column.kind !== "bytes" || value === null
  const only = groupFilter(column, value)
  return (
    <>
      <DropdownMenuItem onClick={target.copy}>
        <CopyIcon className="text-muted-foreground" />
        Copy{target.cells.length > 1 ? ` ${target.cells.length} cells` : ""}
        <DropdownMenuShortcut>Ctrl C</DropdownMenuShortcut>
      </DropdownMenuItem>
      {!readOnly && column.nullable && !column.generated && (
        <DropdownMenuItem onClick={onSetNull}>
          <span className="text-muted-foreground w-4 text-center font-mono text-[10px] italic">∅</span>
          Set to NULL
        </DropdownMenuItem>
      )}
      {filterable && (
        <>
          <DropdownMenuItem onClick={() => onFilter(only)}>
            <FilterIcon className="text-muted-foreground" />
            Show only this value
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => onFilter({ ...only, op: only.op === "is" ? "is_not" : "not_null" })}>
            <FilterXIcon className="text-muted-foreground" />
            Hide this value
          </DropdownMenuItem>
        </>
      )}
      <DropdownMenuSeparator />
      <DropdownMenuItem onClick={onExpand}>
        <Rows3Icon className="text-muted-foreground" />
        Show or hide details
      </DropdownMenuItem>
      {!readOnly && (
        <>
          <DropdownMenuItem onClick={onPin}>
            {pinned ? <PinOffIcon className="text-muted-foreground" /> : <PinIcon className="text-muted-foreground" />}
            {pinned ? "Unpin row" : "Pin row to top"}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={onEdit}>
            <PencilIcon className="text-muted-foreground" />
            Edit row…
          </DropdownMenuItem>
          <DropdownMenuItem onClick={onDuplicate}>
            <CopyPlusIcon className="text-muted-foreground" />
            Copy row…
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onClick={onDelete}>
            <Trash2Icon />
            Delete row
          </DropdownMenuItem>
        </>
      )}
    </>
  )
}
