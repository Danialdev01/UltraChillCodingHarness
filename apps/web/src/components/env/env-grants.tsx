"use client"

import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { Loader2Icon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { fetchEnvUse, revokeEnvGrant } from "@/lib/env-api"
import { qk } from "@/lib/query-keys"

/** The approvals that hold for a session, each with a way to end it. Nothing when there are none. */
export function EnvGrants({ projectHash }: { projectHash: string }) {
  const query = useQuery({ queryKey: qk.keys.use(projectHash), queryFn: () => fetchEnvUse(projectHash) })
  const [busy, setBusy] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const grants = query.data?.grants ?? []
  if (!grants.length) return null

  async function revoke(id: string) {
    setBusy(id)
    setError(null)
    try {
      await revokeEnvGrant(projectHash, id)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
      void query.refetch()
    }
  }

  return (
    <section aria-labelledby="env-grants" className="shrink-0 border-b px-4 py-3">
      <h2 id="env-grants" className="text-sm font-medium">
        Allowed for a session
      </h2>
      <ul className="mt-1 max-h-48 divide-y overflow-auto">
        {grants.map((grant) => (
          <li key={grant.id} className="flex items-center gap-3 py-2 text-xs">
            <div className="min-w-0 flex-1">
              <p className="truncate">
                <span className="font-mono font-medium">{grant.variables.join(", ")}</span>
                <span className="text-muted-foreground"> {grant.kind === "run" ? "in" : "to"} </span>
                <span className="font-mono" title={grant.target}>
                  {grant.target}
                </span>
              </p>
              <p className="text-muted-foreground truncate">
                {grant.threadTitle || "Untitled session"} · until{" "}
                {new Date(grant.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
              </p>
            </div>
            <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void revoke(grant.id)} aria-label={`Revoke ${grant.variables.join(", ")}`}>
              {busy === grant.id && <Loader2Icon data-icon="inline-start" className="animate-spin" />}
              Revoke
            </Button>
          </li>
        ))}
      </ul>
      {error && (
        <p role="alert" className="text-destructive text-xs">
          {error}
        </p>
      )}
    </section>
  )
}
