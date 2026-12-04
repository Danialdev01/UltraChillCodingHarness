"use client"

import { useQuery } from "@tanstack/react-query"

import type { ProjectTarget } from "@/lib/project-target"
import { fetchPulls, type PullListState } from "@/lib/pulls-api"
import { qk } from "@/lib/query-keys"

/**
 * The project's pull requests, read through the shared query cache.
 *
 * Kept apart from `components/git/pull-requests.tsx` so the chat (which only
 * needs the list for `#PR` references) does not statically pull in the pull
 * request UI and, through its diff view, every CodeMirror language grammar.
 */
export function usePulls(hash: ProjectTarget, projectHash: string, state: PullListState, enabled = true) {
  return useQuery({
    queryKey: qk.pulls.list(projectHash, state),
    queryFn: () => fetchPulls(hash, state),
    enabled,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    retry: false,
  })
}
