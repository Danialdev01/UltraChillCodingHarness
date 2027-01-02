"use client"

import { ChevronRightIcon, MessageCircleQuestionIcon } from "lucide-react"
import type { Enquiry } from "@ucch/protocol"

import { useEnquiries } from "@/lib/queries/workspace-sessions"
import { projectHref } from "@/lib/sections"
import { useOpenOrchestrator } from "@/lib/use-orchestrator"
import { useTransitionRouter } from "@/lib/view-transitions"

/**
 * Over the Inbox: what sessions wait on the person for, in every project. A
 * row opens the project's Orchestrator at that question; a project that has
 * none opens the session itself.
 */
export function WaitingForYou() {
  const { data } = useEnquiries(null)
  const router = useTransitionRouter()
  const { open, opening } = useOpenOrchestrator()
  if (!data?.length) return null

  function go({ id, project, session }: Enquiry) {
    const ws = project.workspaceHash
    if (!ws) return
    // An Orchestrator's own question is in its chat already.
    if (project.orchestrated && !session.orchestrator) return open(project.hash, { ws, enquiry: id })
    router.push(projectHref(ws, project.quick ? "session" : "project", project.hash, session.hash))
  }

  return (
    <section aria-label="Waiting for you" className="max-h-[40vh] shrink-0 overflow-y-auto border-b">
      <h2 className="bg-background text-warning sticky top-0 flex h-8 items-center gap-2 border-b px-4 text-xs font-medium">
        <MessageCircleQuestionIcon className="size-3.5" />
        Waiting for you
        <span className="text-muted-foreground font-normal tabular-nums">{data.length}</span>
      </h2>
      <ul>
        {data.map((enquiry) => (
          <li key={enquiry.id} className="border-b last:border-b-0">
            <button
              type="button"
              disabled={opening !== null}
              onClick={() => go(enquiry)}
              className="hover:bg-accent/50 focus-visible:ring-ring flex min-h-10 w-full items-center gap-3 px-4 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset pointer-coarse:min-h-11"
            >
              <span className="min-w-0 flex-1">
                <span className="line-clamp-2 text-sm break-words">{enquiry.summary}</span>
                <span className="text-muted-foreground block truncate text-xs sm:hidden">
                  {enquiry.project.name} · {enquiry.session.title}
                </span>
              </span>
              <span className="text-muted-foreground hidden max-w-[45%] shrink-0 truncate text-xs sm:block">
                {enquiry.project.name} · {enquiry.session.title}
              </span>
              <ChevronRightIcon className="text-muted-foreground size-3.5 shrink-0" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}
