"use client"

import { useMutation, useQueryClient } from "@tanstack/react-query"
import { GitBranchIcon } from "lucide-react"

import { InlineError } from "@/components/layout/inline-error"
import { SettingsRow, SettingsSection } from "@/components/layout/settings-section"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { useSessionBranches } from "@/lib/queries/session-branches"
import { qk } from "@/lib/query-keys"

/** Whether the sessions this account starts fork a branch, in every project. */
export function SessionBranchSettings() {
  const cache = useQueryClient()
  const { data, error } = useSessionBranches()
  const save = useMutation({
    mutationFn: async (enabled: boolean) => {
      const response = await fetch("/api/settings/session-branches", {
        method: "PUT",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled }),
      })
      const body = (await response.json().catch(() => ({}))) as { sessionBranches?: boolean; error?: string }
      if (!response.ok) throw new Error(body.error ?? "Could not save the setting.")
      return body.sessionBranches === true
    },
    onSuccess: (enabled) => cache.setQueryData(qk.sessionBranches, enabled),
  })
  const failure = save.error ?? error

  return (
    <SettingsSection icon={GitBranchIcon} title="Sessions">
      <SettingsRow
        label={<span id="session-branches-label">New branch for every session</span>}
        description="Applies to every project, for the sessions you start. On, each session works on its own branch and merges when you settle it. Off, sessions work directly on the project's base branch and share its files. Sessions already open don't change."
      >
        {data === undefined && !error ? (
          <Skeleton className="h-5 w-8 rounded-full" />
        ) : (
          <Switch
            checked={save.isPending ? save.variables : data === true}
            onCheckedChange={(enabled) => save.mutate(enabled)}
            disabled={save.isPending || data === undefined}
            aria-labelledby="session-branches-label"
          />
        )}
      </SettingsRow>
      {failure && (
        <div className="px-4 py-3">
          <InlineError>{failure.message}</InlineError>
        </div>
      )}
    </SettingsSection>
  )
}
