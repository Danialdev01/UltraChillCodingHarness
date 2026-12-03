"use client"

import * as React from "react"
import { UsersRoundIcon } from "lucide-react"

import { EmailGate } from "@/components/email-gate"
import { ROLE_LABELS } from "@/components/workspace-members-settings"
import { ListRowsSkeleton } from "@/components/page-skeletons"
import { identifyForJoin, previewJoin, signInToJoin, type JoinPreview } from "@/lib/workspace-api"

/**
 * Where an email invite lands, at `/join/{token}`: no session needed. The
 * person types the address they were invited at and, the first time, sets a
 * password; then they are in the workspace, at the role they were given.
 */
export function JoinPage({ token }: { token: string }) {
  const [preview, setPreview] = React.useState<JoinPreview | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const joined = React.useRef<string | null>(null)

  React.useEffect(() => {
    previewJoin(token).then(setPreview, (err) => setError(err instanceof Error ? err.message : String(err)))
  }, [token])

  if (error) {
    return (
      <div className="flex flex-col items-center gap-3 text-center">
        <UsersRoundIcon className="text-muted-foreground size-6" />
        <p className="text-sm">{error}</p>
        <a href="/login" className="text-sm underline underline-offset-2">
          Go to sign in
        </a>
      </div>
    )
  }
  if (!preview) return <JoinSkeleton />

  return (
    <EmailGate
      title={`Join ${preview.workspaceName}`}
      description={`${preview.ownerName} invited you as ${ROLE_LABELS[preview.role].toLowerCase()}. Enter the email address the invite was sent to.`}
      identify={(email) => identifyForJoin(token, email)}
      signIn={async (email, password) => {
        joined.current = (await signInToJoin(token, email, password)).workspaceHash
      }}
      // A full load rather than a client navigation: the app shell is built
      // from the session, which did not exist when this page was drawn.
      onSignedIn={() => window.location.assign(`/${joined.current ?? ""}`)}
    />
  )
}

export function JoinSkeleton() {
  return (
    <div className="w-full max-w-sm" aria-busy="true">
      <ListRowsSkeleton rows={4} className="flex flex-col gap-3" />
    </div>
  )
}
