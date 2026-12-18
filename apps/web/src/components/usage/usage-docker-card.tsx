"use client"

import * as React from "react"
import type { DockerContainer, DockerContainerAction } from "@ucch/protocol"
import { dockerHotReason } from "@ucch/protocol/plain"
import {
  FileTextIcon,
  Loader2Icon,
  LockIcon,
  MoreHorizontalIcon,
  PlayIcon,
  RefreshCwIcon,
  RotateCwIcon,
  SquareIcon,
  Trash2Icon,
} from "lucide-react"

import { CodeLinesSkeleton, TableRowsSkeleton } from "@/components/page-skeletons"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { formatUptime, useContainerAction, useContainerLogs, useNow, useServerContainers } from "@/lib/docker-api"
import { projectHref } from "@/lib/sections"
import { formatBytes } from "@/lib/stats-format"
import { cn } from "@/lib/utils"
import { TransitionLink } from "@/lib/view-transitions"

import { LimitTile, type ServerResources } from "./usage-server-cards"
import { NUM, Pill, ScrollTable, SegmentedTabs, TD, TH, UsageCard } from "./usage-parts"

/**
 * Admin → Servers: every Docker container on the host, through the UCCH
 * gateway -- who started it (a session, a project, a shell on the host, or
 * UCCH itself), how long it has run and what it uses, with start, stop,
 * restart, remove and its last log lines. UCCH's own containers are shown
 * locked. Heavy or long-running ones are marked, never stopped on their own.
 */

const FILTERS = ["all", "running", "ucch", "host"] as const
type Filter = (typeof FILTERS)[number]
const FILTER_LABELS: Record<Filter, string> = { all: "All", running: "Running", ucch: "From UCCH", host: "Host" }

function matches(c: DockerContainer, filter: Filter): boolean {
  if (filter === "running") return c.state === "running"
  if (filter === "ucch") return c.source === "session" || c.source === "project"
  if (filter === "host") return c.source === "host"
  return true
}

function stateTone(state: string): "running" | "paused" | "failed" | "idle" {
  if (state === "running") return "running"
  if (state === "paused" || state === "restarting") return "paused"
  if (state === "dead") return "failed"
  return "idle"
}

function SourceCell({ c }: { c: DockerContainer }) {
  if (c.locked) {
    return (
      <span className="text-muted-foreground inline-flex items-center gap-1.5">
        <LockIcon className="size-3.5" aria-hidden />
        UCCH (locked)
      </span>
    )
  }
  if (c.source === "host") return <span className="text-muted-foreground">Host / CLI</span>
  const project = c.project
  const href = project ? projectHref(project.workspaceHash, project.workspaceKind, project.hash, c.threadHash) : null
  const label = c.source === "session" ? (c.threadTitle ?? "Session") : "Project terminal"
  return (
    <span className="flex min-w-0 flex-col">
      {href ? (
        <TransitionLink href={href} className="text-primary truncate hover:underline">
          {label}
        </TransitionLink>
      ) : (
        <span className="truncate">{label}</span>
      )}
      <span className="text-muted-foreground truncate text-[11px]">{project?.name ?? "Project no longer here"}</span>
    </span>
  )
}

const CONFIRM: Partial<Record<DockerContainerAction, { title: string; verb: string; body: string }>> = {
  stop: { title: "Stop container?", verb: "Stop", body: "It is kept, and can be started again from here." },
  remove: { title: "Remove container?", verb: "Remove", body: "The container is deleted. Its named volumes are kept." },
}

export function DockerContainersCard({ resources }: { resources: ServerResources }) {
  const query = useServerContainers()
  const action = useContainerAction()
  const now = useNow()
  const [filter, setFilter] = React.useState<Filter>("all")
  const [pending, setPending] = React.useState<{ c: DockerContainer; action: DockerContainerAction } | null>(null)
  const [logsOf, setLogsOf] = React.useState<DockerContainer | null>(null)
  const [failure, setFailure] = React.useState<string | null>(null)
  const settings = resources.view?.settings
  const editable = Boolean(resources.view?.canEdit)

  const view = query.data
  const containers = view?.containers ?? []
  const shown = containers.filter((c) => matches(c, filter))
  const running = containers.filter((c) => c.state === "running")
  const hot = running.filter((c) => dockerHotReason(c, now))
  const used = running.reduce((sum, c) => sum + (c.locked ? 0 : (c.memoryBytes ?? 0)), 0)

  async function run(c: DockerContainer, act: DockerContainerAction) {
    setFailure(null)
    try {
      await action.mutateAsync({ id: c.id, action: act })
    } catch (e) {
      setFailure(`${c.name}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  function ask(c: DockerContainer, act: DockerContainerAction) {
    if (CONFIRM[act]) setPending({ c, action: act })
    else void run(c, act)
  }

  const busyId = action.isPending ? action.variables?.id : null

  return (
    <UsageCard
      id="docker"
      title="Docker containers"
      description="Every container on this server's Docker host. Agents and terminals reach Docker through the UCCH gateway, which labels what they start, refuses host access, and caps each container that sets no limit of its own. UCCH's own containers are locked."
      actions={
        <>
          <SegmentedTabs label="Show" options={FILTERS} labels={FILTER_LABELS} value={filter} onChange={setFilter} />
          <Button size="icon" variant="ghost" className="size-8" aria-label="Refresh containers" onClick={() => void query.refetch()} disabled={query.isFetching}>
            <RefreshCwIcon className={cn("size-4", query.isFetching && "animate-spin")} />
          </Button>
        </>
      }
    >
      {query.isError ? (
        <p role="alert" className="text-danger text-sm">
          Could not load containers: {query.error instanceof Error ? query.error.message : "unknown error"}
        </p>
      ) : view && !view.connected ? (
        <div className="bg-muted/40 rounded-lg border p-4 text-sm">
          <p className="font-medium">Docker is not connected</p>
          <p className="text-muted-foreground mt-1 text-xs">{view.reason}</p>
        </div>
      ) : (
        <>
          <p className="text-muted-foreground text-xs">
            <span className="text-foreground font-medium">{running.length}</span> running of {containers.length} ·{" "}
            <span className={NUM}>{formatBytes(used)}</span> in use outside UCCH
            {hot.length > 0 && (
              <>
                {" · "}
                <span className="text-warning font-medium">{hot.length} need a look</span>
              </>
            )}
          </p>
          <ScrollTable label="Docker containers">
            <thead>
              <tr>
                <th className={TH}>Container</th>
                <th className={TH}>Started by</th>
                <th className={TH}>State</th>
                <th className={cn(TH, "text-right")}>Up for</th>
                <th className={cn(TH, "text-right")}>CPU</th>
                <th className={cn(TH, "text-right")}>Memory</th>
                <th className={TH}>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {!view ? (
                <tr>
                  <td className={cn(TD, "text-muted-foreground")} colSpan={7}>
                    <TableRowsSkeleton rows={3} />
                  </td>
                </tr>
              ) : shown.length === 0 ? (
                <tr>
                  <td className={cn(TD, "text-muted-foreground")} colSpan={7}>
                    No containers{filter === "all" ? "" : " here"}
                  </td>
                </tr>
              ) : (
                shown.map((c) => {
                  const reason = dockerHotReason(c, now)
                  const isRunning = c.state === "running"
                  return (
                    <tr key={c.id} className={cn(reason && "bg-warning-soft/40")}>
                      <td className={cn(TD, "max-w-[240px]")}>
                        <span className="flex min-w-0 flex-col">
                          <span className="truncate font-medium" title={c.name}>
                            {c.name}
                          </span>
                          <span className="text-muted-foreground truncate font-mono text-[11px]" title={[c.image, ...c.ports].join(" · ")}>
                            {c.image}
                            {c.ports.length > 0 && ` · ${c.ports[0]}${c.ports.length > 1 ? ` +${c.ports.length - 1}` : ""}`}
                          </span>
                        </span>
                      </td>
                      <td className={cn(TD, "max-w-[220px]")}>
                        <SourceCell c={c} />
                      </td>
                      <td className={TD}>
                        <span className="flex flex-col items-start gap-1">
                          <Pill tone={stateTone(c.state)}>{c.state}</Pill>
                          {reason && <span className="text-warning text-[11px] font-medium">{reason}</span>}
                        </span>
                      </td>
                      <td className={cn(TD, NUM, "text-right")}>{isRunning ? formatUptime(c.startedAt, now) : "—"}</td>
                      <td className={cn(TD, NUM, "text-right")}>{c.cpuPercent === null ? "—" : `${c.cpuPercent.toFixed(1)}%`}</td>
                      <td className={cn(TD, NUM, "text-right")}>
                        {c.memoryBytes === null ? (
                          "—"
                        ) : (
                          <span title={c.memoryLimitBytes ? `limit ${formatBytes(c.memoryLimitBytes)}` : undefined}>
                            {formatBytes(c.memoryBytes)}
                            {c.memoryLimitBytes ? <span className="text-muted-foreground"> / {formatBytes(c.memoryLimitBytes)}</span> : null}
                          </span>
                        )}
                      </td>
                      <td className={cn(TD, "text-right")}>
                        {c.locked ? (
                          <span className="sr-only">Locked</span>
                        ) : (
                          <DropdownMenu>
                            <DropdownMenuTrigger
                              render={<Button variant="ghost" size="icon" className="text-muted-foreground size-8" aria-label={`Actions for ${c.name}`} disabled={busyId === c.id} />}
                            >
                              {busyId === c.id ? <Loader2Icon className="animate-spin" /> : <MoreHorizontalIcon />}
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="w-44">
                              {isRunning ? (
                                <>
                                  <DropdownMenuItem onClick={() => ask(c, "stop")}>
                                    <SquareIcon className="text-muted-foreground" />
                                    Stop
                                  </DropdownMenuItem>
                                  <DropdownMenuItem onClick={() => ask(c, "restart")}>
                                    <RotateCwIcon className="text-muted-foreground" />
                                    Restart
                                  </DropdownMenuItem>
                                </>
                              ) : (
                                <>
                                  <DropdownMenuItem onClick={() => ask(c, "start")}>
                                    <PlayIcon className="text-muted-foreground" />
                                    Start
                                  </DropdownMenuItem>
                                  <DropdownMenuItem onClick={() => ask(c, "remove")} className="text-danger">
                                    <Trash2Icon />
                                    Remove
                                  </DropdownMenuItem>
                                </>
                              )}
                              <DropdownMenuSeparator />
                              <DropdownMenuItem onClick={() => setLogsOf(c)}>
                                <FileTextIcon className="text-muted-foreground" />
                                Logs
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        )}
                      </td>
                    </tr>
                  )
                })
              )}
            </tbody>
          </ScrollTable>
        </>
      )}

      {failure && (
        <p role="alert" className="text-danger text-xs">
          {failure}
        </p>
      )}

      {settings && (
        <details className="group">
          <summary className="text-muted-foreground hover:text-foreground cursor-pointer text-xs">
            Default caps for containers agents and terminals start: {formatBytes(settings.dockerMemoryMb * 1024 * 1024)} · {settings.dockerCpus}{" "}
            {settings.dockerCpus === 1 ? "CPU" : "CPUs"}
          </summary>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <LimitTile
              label="Memory per container"
              hint="MB, when the container sets no limit of its own"
              value={settings.dockerMemoryMb}
              min={256}
              max={65536}
              step={256}
              disabled={!editable}
              onChange={(dockerMemoryMb) => void resources.save({ dockerMemoryMb })}
            />
            <LimitTile
              label="CPUs per container"
              hint="when the container sets no limit of its own"
              value={settings.dockerCpus}
              min={1}
              max={64}
              step={1}
              disabled={!editable}
              onChange={(dockerCpus) => void resources.save({ dockerCpus })}
            />
          </div>
          <p className="text-muted-foreground mt-2 text-[11px]">Applies to containers started after the change, from the next agent turn or terminal.</p>
        </details>
      )}

      <Dialog open={pending !== null} onOpenChange={(open) => !open && setPending(null)}>
        <DialogContent className="sm:max-w-md">
          {pending && CONFIRM[pending.action] && (
            <>
              <DialogHeader>
                <DialogTitle>{CONFIRM[pending.action]!.title}</DialogTitle>
                <DialogDescription>
                  <span className="text-foreground font-medium">{pending.c.name}</span> ({pending.c.image}). {CONFIRM[pending.action]!.body}
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button variant="outline" onClick={() => setPending(null)}>
                  Cancel
                </Button>
                <Button
                  variant={pending.action === "remove" ? "destructive" : "default"}
                  onClick={() => {
                    const { c, action: act } = pending
                    setPending(null)
                    void run(c, act)
                  }}
                >
                  {CONFIRM[pending.action]!.verb}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>

      <LogsDialog container={logsOf} onClose={() => setLogsOf(null)} />
    </UsageCard>
  )
}

function LogsDialog({ container, onClose }: { container: DockerContainer | null; onClose: () => void }) {
  const logs = useContainerLogs(container?.id ?? null)
  return (
    <Dialog open={container !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Logs · {container?.name}</DialogTitle>
          <DialogDescription>The last 200 lines, stdout and stderr together.</DialogDescription>
        </DialogHeader>
        {logs.isLoading ? (
          <CodeLinesSkeleton rows={6} />
        ) : (
          <pre className="bg-muted/40 max-h-[60svh] overflow-auto rounded-lg border p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap">
            {logs.isError ? `Could not read the logs: ${logs.error instanceof Error ? logs.error.message : ""}` : logs.data?.logs || "No output."}
          </pre>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => void logs.refetch()} disabled={logs.isFetching}>
            <RefreshCwIcon className={cn(logs.isFetching && "animate-spin")} />
            Refresh
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
