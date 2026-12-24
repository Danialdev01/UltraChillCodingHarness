"use client"

import * as React from "react"
import { ChevronRightIcon, CloudIcon, LaptopIcon, PlusIcon } from "lucide-react"

import { ProjectStackIcon } from "@/components/project-stack-icon"
import { useToast } from "@/lib/realtime"
import { peerBridge, shellError, usePeers, type PeerList } from "@/lib/native-client"
import { cn } from "@/lib/utils"

const NOTES: Record<"cloud" | "local", Partial<Record<NonNullable<PeerList["unavailable"]>, string>>> = {
  cloud: { offline: "Offline. Cloud projects open when the server can be reached." },
  local: { "other-account": "The projects on this computer belong to another account." },
}

const ROW = "focus-visible:ring-sidebar-ring rounded-md outline-none focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-50"
const ACTION = "text-muted-foreground hover:text-foreground hover:bg-sidebar-accent grid size-6 shrink-0 place-items-center"

/** A heading over one side's projects, when the sidebar lists both. */
export function SideHeading({ side }: { side: "cloud" | "local" }) {
  const Icon = side === "cloud" ? CloudIcon : LaptopIcon
  return (
    <h3 className="text-text-subtle flex items-center gap-1.5 px-1.5 pt-1 pb-1 text-2xs">
      <Icon aria-hidden className="size-3.5" />
      {side === "cloud" ? "Cloud" : "This computer"}
    </h3>
  )
}

/**
 * The other side's projects in UCCH Native's sidebar. They are served by
 * another server, so a click asks the shell to show its page rather than
 * following a link.
 */
export function PeerProjects({ side }: { side: "cloud" | "local" }) {
  const { data, error } = usePeers(true)
  const toast = useToast()
  const [closed, setClosed] = React.useState<ReadonlySet<string>>(new Set())
  if (!data && !error) return null
  const unavailable = data?.unavailable ?? null
  const note = error ? "Could not list these projects." : unavailable ? NOTES[side][unavailable] : null
  const projects = data?.projects ?? []

  const open = (input: { project: string; session?: string; newSession?: boolean }) =>
    void peerBridge()
      ?.openPeer(input)
      .catch((cause: unknown) => toast({ title: "Could not open it", description: shellError(cause), tone: "error" }))
  const toggle = (hash: string) =>
    setClosed((current) => {
      const next = new Set(current)
      if (!next.delete(hash)) next.add(hash)
      return next
    })

  return (
    <section aria-label={side === "cloud" ? "Cloud" : "This computer"} className="flex flex-col">
      <SideHeading side={side} />
      {note && <p className="text-muted-foreground px-1.5 py-1 text-xs">{note}</p>}
      {!note && projects.length === 0 && (
        <p className="text-muted-foreground px-1.5 py-1 text-xs">
          {side === "local" ? "No projects yet. Open a folder from New project." : "No projects in this workspace."}
        </p>
      )}
      {projects.map((project) => {
        const expanded = !closed.has(project.hash)
        return (
          <div key={project.hash}>
            <div className="group/project flex h-8 items-center gap-0.5 pr-0.5">
              <button
                type="button"
                onClick={() => toggle(project.hash)}
                aria-expanded={expanded}
                aria-label={`${expanded ? "Collapse" : "Expand"} ${project.name}`}
                className={cn(ROW, ACTION)}
              >
                <ChevronRightIcon className={cn("size-3.5 transition-transform", expanded && "rotate-90")} />
              </button>
              <button
                type="button"
                disabled={unavailable !== null}
                onClick={() => open({ project: project.hash })}
                className={cn(ROW, "text-sidebar-foreground hover:bg-sidebar-accent/60 flex h-7 min-w-0 flex-1 items-center gap-1.5 px-1.5 text-left text-sm")}
              >
                <span className="grid size-4 shrink-0 place-items-center [&_svg]:size-4" aria-hidden>
                  <ProjectStackIcon stack={project.stack} />
                </span>
                <span className="min-w-0 flex-1 truncate">{project.name}</span>
                <span className="text-muted-foreground text-2xs tabular-nums" aria-label={`${project.sessions.length} sessions`}>
                  {project.sessions.length}
                </span>
              </button>
              <button
                type="button"
                disabled={unavailable !== null}
                onClick={() => open({ project: project.hash, newSession: true })}
                aria-label={`New session in ${project.name}`}
                title={`New session in ${project.name}`}
                className={cn(ROW, ACTION)}
              >
                <PlusIcon className="size-3.5" />
              </button>
            </div>
            {expanded &&
              (project.sessions.length === 0 ? (
                <p className="text-muted-foreground py-1 pr-2 pl-8 text-xs">No active sessions</p>
              ) : (
                <ul className="flex flex-col gap-0.5 pl-6">
                  {project.sessions.map((session) => (
                    <li key={session.hash}>
                      <button
                        type="button"
                        disabled={unavailable !== null}
                        onClick={() => open({ project: project.hash, session: session.hash })}
                        className={cn(ROW, "hover:bg-sidebar-hover text-sidebar-foreground flex w-full min-w-0 items-center gap-2 px-2 py-1.5 text-left text-[13px]")}
                      >
                        <span className="min-w-0 flex-1 truncate">{session.title}</span>
                        {session.status === "running" && <span className="text-muted-foreground shrink-0 text-2xs">Running</span>}
                      </button>
                    </li>
                  ))}
                </ul>
              ))}
          </div>
        )
      })}
    </section>
  )
}
