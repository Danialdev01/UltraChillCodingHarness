"use client"

import * as React from "react"
import { FRAMEWORK_LABELS, type FrameworkId, type FrameworkOptions } from "@ucch/protocol/plain"
import { WandSparklesIcon, XIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { useCachedState } from "@/lib/queries/cached-state"
import { projectQueries } from "@/lib/queries/project-data"
import { useRealtime } from "@/lib/realtime"
import type { Project } from "@/lib/session"

/** Sends `project.framework_set`; the server applies it to `.agent/` and every page refetches. */
export function useSetFramework(projectId: string) {
  const { client } = useRealtime()
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const send = async (framework: { id: FrameworkId; options: FrameworkOptions } | null): Promise<boolean> => {
    if (!client) return false
    setPending(true)
    setError(null)
    try {
      await client.dispatch({ type: "project.framework_set", projectId, framework })
      return true
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not change the framework.")
      return false
    } finally {
      setPending(false)
    }
  }
  return { send, pending, error }
}

/**
 * "This looks like Laravel. Set it up?" (plan3 §3.7), on the project page
 * while the project has no framework.json and its stack matches a profile.
 * Accepting applies the profile at its defaults, with the repository's own
 * requirements winning; dismissing records that, so it is not asked again.
 */
export function FrameworkSuggestion({ project }: { project: Project }) {
  const query = projectQueries.framework(project.hash)
  const [data, setData] = useCachedState(query.queryKey, query.queryFn, { persist: query.persist })
  const { send, pending, error } = useSetFramework(project.id)
  if (!data?.suggested || !data.canChange) return null
  const suggested = data.suggested
  return (
    <div
      role="status"
      data-testid="framework-suggestion"
      className="bg-muted/50 flex flex-wrap items-center gap-2 border-b px-3 py-2 text-sm"
    >
      <WandSparklesIcon className="text-muted-foreground size-4 shrink-0" />
      <span className="min-w-0 grow">
        This looks like a {FRAMEWORK_LABELS[suggested]} project. Set up its runtime, command buttons and preview?
        {error && <span className="text-destructive"> {error}</span>}
      </span>
      <Button
        size="sm"
        disabled={pending}
        onClick={async () => {
          if (await send({ id: suggested, options: {} })) setData({ ...data, suggested: null, framework: suggested })
        }}
      >
        Optimize for {FRAMEWORK_LABELS[suggested]}
      </Button>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label="Not now, and do not ask again"
        disabled={pending}
        onClick={async () => {
          if (await send(null)) setData({ ...data, suggested: null, dismissed: true })
        }}
      >
        <XIcon />
      </Button>
    </div>
  )
}
