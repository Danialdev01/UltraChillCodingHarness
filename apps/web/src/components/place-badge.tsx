"use client"

import { CloudIcon, LaptopIcon } from "lucide-react"

import { describePlace, useWorkPlace } from "@/lib/project-server"
import { cn } from "@/lib/utils"

/** Green while a machine is online, red while it is not; the word beside it is for screen readers. */
export function OnlineDot({ online, reconnecting = false, className }: { online: boolean | null; reconnecting?: boolean; className?: string }) {
  return (
    <span
      data-online={online ?? undefined}
      className={cn("size-1.5 shrink-0 rounded-full", reconnecting ? "bg-warning" : online === null ? "bg-muted-foreground/40" : online ? "bg-success" : "bg-destructive", className)}
    >
      <span className="sr-only">{reconnecting ? "Reconnecting" : online === null ? "" : online ? "Online" : "Offline"}</span>
    </span>
  )
}

/** Where a project or session runs, and whether that machine is online now. `compact` leaves out the name. */
export function PlaceBadge({
  project,
  threadId,
  compact = false,
  className,
}: {
  project: Parameters<typeof useWorkPlace>[0]
  threadId?: string
  compact?: boolean
  className?: string
}) {
  const place = useWorkPlace(project, threadId)
  const Icon = place.kind === "computer" ? LaptopIcon : CloudIcon
  return (
    <span className={cn("text-muted-foreground inline-flex min-w-0 shrink items-center gap-1 text-2xs", className)} title={describePlace(place)} data-testid="place">
      <OnlineDot online={place.online} reconnecting={place.reconnecting} />
      <Icon className="size-3 shrink-0" aria-hidden />
      <span className={compact ? "sr-only" : "min-w-0 truncate"}>{place.label}</span>
      {place.reconnecting && !compact && <span className="text-warning shrink-0">reconnecting</span>}
    </span>
  )
}
