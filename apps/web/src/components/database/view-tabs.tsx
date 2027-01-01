"use client"

import * as React from "react"
import type { LucideIcon } from "lucide-react"

import { Tabs, TabsIndicator, TabsList, TabsTab } from "@/components/ui/tabs"

export interface ViewTab<Id extends string = string> {
  id: Id
  label: string
  icon: LucideIcon
}

/**
 * The strip across the top of a server, database or table view. Only the
 * strip: the open tab's panel is whatever the caller renders below, so a
 * panel that fetches on mount is mounted only while it is the one open.
 * It scrolls sideways when it does not fit; `trailing` stays put.
 */
export function ViewTabs<Id extends string>({
  tabs,
  value,
  onChange,
  trailing,
}: {
  tabs: readonly ViewTab<Id>[]
  value: Id
  onChange: (id: Id) => void
  trailing?: React.ReactNode
}) {
  const strip = React.useRef<HTMLDivElement>(null)
  // A link can open a tab that is off the end of a narrow strip.
  React.useEffect(() => {
    const list = strip.current?.querySelector<HTMLElement>("[data-slot=tabs-list]")
    const open = list?.querySelector<HTMLElement>("[aria-selected=true]")
    if (!list || !open) return
    const left = open.offsetLeft - 24
    const right = open.offsetLeft + open.offsetWidth + 24
    if (left < list.scrollLeft) list.scrollLeft = left
    else if (right > list.scrollLeft + list.clientWidth) list.scrollLeft = right - list.clientWidth
  }, [value])
  return (
    <div ref={strip} className="bg-background sticky top-0 z-20 flex shrink-0 border-b">
      <Tabs value={value} onValueChange={(next) => onChange(String(next) as Id)} className="min-w-0 flex-1 gap-0">
        <TabsList className="h-10 border-b-0 px-2">
          {tabs.map((tab) => (
            <TabsTab key={tab.id} value={tab.id} className="h-10 px-2.5">
              <tab.icon className="size-3.5" />
              {tab.label}
            </TabsTab>
          ))}
          <TabsIndicator />
        </TabsList>
      </Tabs>
      {trailing && <div className="flex shrink-0 items-center gap-1 px-2">{trailing}</div>}
    </div>
  )
}
