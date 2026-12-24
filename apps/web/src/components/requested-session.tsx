"use client"

import * as React from "react"
import { useSearchParams } from "next/navigation"

import { NewSessionDialog } from "@/components/on-demand"
import type { Project } from "@/lib/session"
import { useShell } from "@/lib/workspace-context"

/**
 * `?new-session={project hash}`: opens the new-session dialog for a project.
 * How UCCH Native starts a session from the other page's sidebar.
 */
export function RequestedSession() {
  const wanted = useSearchParams().get("new-session")
  const { projects } = useShell()
  const [project, setProject] = React.useState<Project | null>(null)
  const found = wanted ? projects.find((p) => p.hash === wanted) : undefined

  React.useEffect(() => {
    if (!found) return
    setProject(found)
    // Once: going back or reloading must not ask again.
    const url = new URL(window.location.href)
    url.searchParams.delete("new-session")
    window.history.replaceState(window.history.state, "", url)
  }, [found])

  if (!project) return null
  return <NewSessionDialog project={project} projects={projects} open onOpenChange={(open) => !open && setProject(null)} />
}
