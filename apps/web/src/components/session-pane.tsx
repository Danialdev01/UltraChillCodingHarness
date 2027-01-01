"use client"

import * as React from "react"

import { ProjectSkeleton } from "@/components/page-skeletons"
import { ProjectWorkspace } from "@/components/project-workspace"
import { StageContext } from "@/components/workspace-page"
import { workspaceLoaded } from "@/lib/load-workspace"
import type { Project, ProjectSession } from "@/lib/session"

// Imported here, and only here, so that a session's address brings the chat's
// code with the page instead of asking for it once the shell runs. The shell
// itself loads it on demand (`lib/load-workspace.ts`).
workspaceLoaded(ProjectWorkspace)

/**
 * What a session's route renders: the project and session it has checked,
 * handed to the stage before the first paint. The skeleton is what the server
 * sends on a hard load, until then.
 */
export function SessionPane({ project, session }: { project: Project; session?: ProjectSession }) {
  const show = React.useContext(StageContext)
  if (!show) throw new Error("SessionPane must be rendered inside <WorkspacePage>.")
  React.useLayoutEffect(() => show(project, session), [show, project, session])
  return <ProjectSkeleton />
}
