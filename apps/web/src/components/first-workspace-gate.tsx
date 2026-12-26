"use client"

import { useState } from "react"

import { NewWorkspaceDialog } from "@/components/on-demand"
import { useShellPathname, useTransitionRouter } from "@/lib/view-transitions"
import { listedWorkspaces } from "@/lib/listed-workspaces"
import { useShell } from "@/lib/workspace-context"

/**
 * The page for an account with no workspace at all -- none of its own, none
 * shared with it. Only the server's operators are given a Personal workspace
 * (the API's `isOperator`), so a new member lands here: one who may create
 * workspaces is asked to make their first before going on; one who may not
 * (invited in by a link) sees an empty page for now.
 *
 * An invite link is let through: accepting it is how such an account gets a
 * workspace.
 */
export function FirstWorkspaceGate({ children }: { children: React.ReactNode }) {
  const { me, workspace, workspaces } = useShell()
  const pathname = useShellPathname()
  const router = useTransitionRouter()
  // Made: the page gives way to the new workspace's while its lists load.
  const [created, setCreated] = useState(false)

  if (created || workspace?.kind === "skills" || listedWorkspaces(workspaces).length > 0 || pathname.startsWith("/invite/")) return <>{children}</>
  if (me.canCreateWorkspaces === false) return null

  return (
    <NewWorkspaceDialog
      open
      // Not dismissible: there is nothing to go back to until one exists.
      onOpenChange={() => {}}
      onCreated={(workspace) => {
        setCreated(true)
        router.push(`/${workspace.hash}`)
      }}
    />
  )
}
