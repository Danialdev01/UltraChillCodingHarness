"use client"

import { ServerIcon, ServerOffIcon } from "lucide-react"

import { useServerOf } from "@/lib/project-server"
import { cn } from "@/lib/utils"

/** The server a project or session is on. Nothing while the workspace uses only one. */
export function ServerBadge({ projectId, threadId, className }: { projectId: string; threadId?: string; className?: string }) {
  const server = useServerOf(projectId, threadId)
  if (!server) return null
  const Icon = server.online ? ServerIcon : ServerOffIcon
  return (
    <span
      className={cn("inline-flex min-w-0 shrink items-center gap-1 text-2xs", server.online ? "text-muted-foreground" : "text-destructive", className)}
      title={server.online ? `Runs on ${server.name}` : `${server.name} is offline. Work here waits until it is back.`}
    >
      <Icon className="size-3 shrink-0" aria-hidden />
      <span className="min-w-0 truncate">{server.name}</span>
      {!server.online && <span className="shrink-0">offline</span>}
    </span>
  )
}
