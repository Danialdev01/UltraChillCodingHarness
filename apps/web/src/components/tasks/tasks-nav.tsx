"use client"

import * as React from "react"
import { usePathname } from "next/navigation"
import { CalendarClockIcon, ChevronRightIcon, InboxIcon, LayersIcon, PlusIcon, SquareKanbanIcon } from "lucide-react"

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import {
  SidebarGroup,
  SidebarGroupContent,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
} from "@/components/ui/sidebar"
import { useCachedState } from "@/lib/queries/cached-state"
import { taskQueries } from "@/lib/tasks-api"
import { TransitionLink } from "@/lib/view-transitions"
import { useShell } from "@/lib/workspace-context"

const VIEWS = [
  { href: "/task", title: "Inbox", icon: InboxIcon },
  { href: "/task/planned", title: "Planned", icon: CalendarClockIcon },
  { href: "/task/ongoing", title: "Ongoing", icon: SquareKanbanIcon },
] as const

/**
 * The Tasks sidebar: the person's own lists, then every workspace they are
 * in, each with the tasks filed there.
 */
export function TasksNav({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = usePathname()
  const { workspaces } = useShell()
  const counts = taskQueries.counts()
  const [count] = useCachedState(counts.queryKey, counts.queryFn)
  const listed = workspaces.filter((w) => w.kind === "project" && !w.archived)
  const inWorkspace = listed.some((w) => pathname === `/task/${w.hash}`)
  const [open, setOpen] = React.useState(true)

  return (
    <SidebarGroup className="px-0 py-1">
      <SidebarGroupContent>
        <SidebarMenu className="gap-0.5 px-2">
          <SidebarMenuItem>
            <SidebarMenuButton onClick={onNavigate} render={<TransitionLink href="/task?new=1" />}>
              <PlusIcon />
              <span>New task</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
          {VIEWS.map((view) => (
            <SidebarMenuItem key={view.href}>
              <SidebarMenuButton isActive={pathname === view.href} onClick={onNavigate} render={<TransitionLink href={view.href} />}>
                <view.icon />
                <span>{view.title}</span>
              </SidebarMenuButton>
              {view.href === "/task" && count && count.inbox > 0 && <SidebarMenuBadge>{count.inbox}</SidebarMenuBadge>}
            </SidebarMenuItem>
          ))}
          <Collapsible open={open || inWorkspace} onOpenChange={setOpen}>
            <SidebarMenuItem>
              <CollapsibleTrigger render={<SidebarMenuButton />}>
                <LayersIcon />
                <span>Workspaces</span>
                <ChevronRightIcon className={`ml-auto transition-transform ${open || inWorkspace ? "rotate-90" : ""}`} />
              </CollapsibleTrigger>
              <CollapsibleContent>
                <SidebarMenuSub>
                  {listed.length === 0 && <p className="text-muted-foreground px-2 py-1 text-xs">No workspaces yet.</p>}
                  {listed.map((w) => (
                    <SidebarMenuSubItem key={w.id}>
                      <SidebarMenuSubButton
                        isActive={pathname === `/task/${w.hash}`}
                        onClick={onNavigate}
                        render={<TransitionLink href={`/task/${w.hash}`} />}
                      >
                        <span className="truncate">{w.name}</span>
                      </SidebarMenuSubButton>
                    </SidebarMenuSubItem>
                  ))}
                </SidebarMenuSub>
              </CollapsibleContent>
            </SidebarMenuItem>
          </Collapsible>
        </SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  )
}
