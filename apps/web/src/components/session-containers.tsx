"use client"

import * as React from "react"
import { dockerHotReason } from "@ucch/protocol/plain"
import { BoxIcon, Loader2Icon, PlayIcon, RotateCwIcon, SquareIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { formatUptime, useContainerAction, useNow, useProjectContainers } from "@/lib/docker-api"
import { formatBytes } from "@/lib/stats-format"
import { cn } from "@/lib/utils"

/**
 * Under the session limit: the Docker containers this project's sessions and
 * terminals started (this session's first), how long each has run and what
 * it uses. Anyone on the project sees them; a server admin can stop, start
 * and restart them here. Nothing shows when there are none, or no gateway.
 */
export function SessionContainers({ projectHash, threadId }: { projectHash: string; threadId: string | null }) {
  const query = useProjectContainers(projectHash, threadId)
  const action = useContainerAction()
  const now = useNow()
  const [failure, setFailure] = React.useState<string | null>(null)
  const view = query.data
  if (!view?.connected || view.containers.length === 0) return null
  const containers = view.containers
  const running = containers.filter((c) => c.state === "running").length

  async function act(id: string, name: string, next: "start" | "stop" | "restart") {
    setFailure(null)
    try {
      await action.mutateAsync({ id, action: next })
    } catch (e) {
      setFailure(`${name}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  return (
    <div className="flex flex-col gap-0.5 px-1.5 pb-1.5" data-testid="session-containers">
      <p className="text-muted-foreground flex h-7 items-center gap-1.5 px-1.5 text-xs">
        <BoxIcon className="size-3" aria-hidden />
        Containers
        {running > 0 && <span className="text-ucch-active">· {running} running</span>}
      </p>
      <ul className="flex flex-col">
        {containers.map((c) => {
          const isRunning = c.state === "running"
          const hot = dockerHotReason(c, now)
          const mine = threadId !== null && c.threadId === threadId
          const busy = action.isPending && action.variables?.id === c.id
          return (
            <li
              key={c.id}
              className="group/container hover:bg-muted/50 flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-xs"
              title={`${c.image}${c.ports.length ? ` · ${c.ports.join(", ")}` : ""}${mine ? " · started by this session" : ""}${hot ? ` · ${hot}` : ""}`}
            >
              <span
                className={cn("size-1.5 shrink-0 rounded-full", isRunning ? (hot ? "bg-warning" : "bg-success") : "bg-muted-foreground/40")}
                aria-hidden
              />
              <span className={cn("min-w-0 flex-1 truncate", !mine && "text-muted-foreground")}>{c.name}</span>
              {hot && <span className="text-warning shrink-0 text-[10px] font-medium">{hot}</span>}
              <span className="text-muted-foreground shrink-0 font-mono text-[10px] tabular-nums">
                {isRunning ? `${formatUptime(c.startedAt, now)}${c.memoryBytes !== null ? ` · ${formatBytes(c.memoryBytes)}` : ""}` : c.state}
              </span>
              {view.canControl && !c.locked && (
                <span className="flex shrink-0 items-center">
                  {busy ? (
                    <Loader2Icon className="text-muted-foreground size-3.5 animate-spin" aria-label="Working" />
                  ) : isRunning ? (
                    <>
                      <Button variant="ghost" size="icon" className="size-6" aria-label={`Restart ${c.name}`} onClick={() => void act(c.id, c.name, "restart")}>
                        <RotateCwIcon className="size-3" />
                      </Button>
                      <Button variant="ghost" size="icon" className="size-6" aria-label={`Stop ${c.name}`} onClick={() => void act(c.id, c.name, "stop")}>
                        <SquareIcon className="size-3" />
                      </Button>
                    </>
                  ) : (
                    <Button variant="ghost" size="icon" className="size-6" aria-label={`Start ${c.name}`} onClick={() => void act(c.id, c.name, "start")}>
                      <PlayIcon className="size-3" />
                    </Button>
                  )}
                </span>
              )}
            </li>
          )
        })}
      </ul>
      {failure && (
        <p role="alert" className="text-danger px-1.5 text-[11px]">
          {failure}
        </p>
      )}
    </div>
  )
}
