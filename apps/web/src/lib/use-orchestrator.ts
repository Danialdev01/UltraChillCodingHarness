"use client"

import * as React from "react"

import { openOrchestrator } from "@/lib/projects-api"
import { qk } from "@/lib/query-keys"
import { useToast } from "@/lib/realtime"
import { projectHref } from "@/lib/sections"
import { useInvalidate } from "@/lib/use-invalidate"
import { useTransitionRouter } from "@/lib/view-transitions"
import { useWorkspaceHash } from "@/lib/workspace-context"

/** Opens a project's Orchestrator, which makes it the first time. `opening` is the project it is being opened for. */
export function useOpenOrchestrator(): { open: (projectHash: string, at?: { ws?: string; enquiry?: string }) => void; opening: string | null } {
  const ws = useWorkspaceHash()
  const router = useTransitionRouter()
  const invalidate = useInvalidate()
  const toast = useToast()
  const [opening, setOpening] = React.useState<string | null>(null)
  const open = React.useCallback(
    (projectHash: string, at: { ws?: string; enquiry?: string } = {}) => {
      setOpening(projectHash)
      openOrchestrator(projectHash)
        .then(({ hash }) => {
          invalidate(qk.sessions.all)
          router.push(`${projectHref(at.ws ?? ws, "project", projectHash, hash)}${at.enquiry ? `?enquiry=${encodeURIComponent(at.enquiry)}` : ""}`)
        })
        .catch((e: unknown) => toast({ title: "Could not open the Orchestrator", description: e instanceof Error ? e.message : undefined, tone: "error" }))
        .finally(() => setOpening(null))
    },
    [ws, router, invalidate, toast],
  )
  return { open, opening }
}
