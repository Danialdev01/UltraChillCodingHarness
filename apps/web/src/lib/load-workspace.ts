"use client"

import * as React from "react"

import type { ProjectWorkspace } from "@/components/project-workspace"

/**
 * The code of a session's page: the chat, its composer and its cards. It is
 * a third of the app's JavaScript, and the shell around every page only
 * needs it once a session is shown. So the shell gets it from here, and it
 * arrives in one of three ways: with a session's own route
 * (`components/session-pane.tsx`), while the page is idle (`lib/preload.ts`),
 * or at the click.
 */
type Workspace = typeof ProjectWorkspace

let loaded: Workspace | null = null

/** Says the code is here, for a page that brought it along. */
export function workspaceLoaded(component: Workspace): void {
  loaded = component
}

export async function loadWorkspace(): Promise<{ default: Workspace }> {
  const load = () => import("@/components/project-workspace")
  // Asked for twice: a request lost on a bad connection must not leave the chat unopened.
  const module = await load().catch(load)
  loaded = module.ProjectWorkspace
  return { default: module.ProjectWorkspace }
}

/**
 * The component itself once its code is here, so it is drawn in the same
 * frame, else one that suspends until it is. Kept for as long as the caller
 * is mounted: swapping one for the other would start the session's view over.
 */
export function useWorkspaceComponent(): Workspace | React.LazyExoticComponent<Workspace> {
  // A new one for each caller: `lazy` keeps a failure, and the next chat opened must try again.
  const [component] = React.useState(() => ({ current: loaded ?? React.lazy(loadWorkspace) }))
  return component.current
}
