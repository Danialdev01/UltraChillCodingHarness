"use client"

import { PanelRightCloseIcon, PanelRightOpenIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { useTablesColumn } from "@/lib/tables-column-state"

/** Opens and closes the tables column. Not on a phone, where there is no column. */
export function TablesColumnToggle() {
  const [open, setOpen] = useTablesColumn()
  const label = open ? "Hide the tables list" : "Show the tables list"
  return (
    <Button variant="ghost" size="icon-sm" className="hidden md:inline-flex" aria-pressed={open} title={label} onClick={() => setOpen(!open)}>
      {open ? <PanelRightCloseIcon /> : <PanelRightOpenIcon />}
      <span className="sr-only">{label}</span>
    </Button>
  )
}
