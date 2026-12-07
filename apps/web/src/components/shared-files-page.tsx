"use client"

import * as React from "react"
import { FileIcon } from "lucide-react"

import { EmailGate } from "@/components/email-gate"
import { SharedDrive } from "@/components/shared-drive"
import {
  ShareSignInRequired,
  identifyForShare,
  openShare,
  signInToShare,
  type SharedView,
} from "@/lib/shares-api"

type State =
  | { kind: "loading" }
  | { kind: "open"; view: SharedView }
  | { kind: "sign-in"; projectName: string; message: string }
  | { kind: "gone"; message: string }

/**
 * What someone opening a share link sees, at `/s/{token}`: its files as a
 * drive (`SharedDrive`) -- folders, a card for each file, and a large preview
 * with web pages rendered live. A link for named people, or for workspace
 * members, asks the visitor to sign in first.
 */
export function SharedFilesPage({ token }: { token: string }) {
  const [state, setState] = React.useState<State>({ kind: "loading" })

  const load = React.useCallback(async () => {
    try {
      setState({ kind: "open", view: await openShare(token) })
    } catch (error) {
      if (error instanceof ShareSignInRequired) {
        setState({ kind: "sign-in", projectName: error.projectName, message: error.message })
      } else {
        setState({ kind: "gone", message: error instanceof Error ? error.message : String(error) })
      }
    }
  }, [token])

  React.useEffect(() => {
    void load()
  }, [load])

  if (state.kind === "loading") return <SharedFilesSkeleton />
  if (state.kind === "gone") {
    return (
      <Centered>
        <FileIcon className="text-muted-foreground size-6" />
        <p className="text-sm">{state.message}</p>
      </Centered>
    )
  }
  if (state.kind === "sign-in") {
    return (
      <Centered>
        <EmailGate
          title={state.projectName ? `Files from ${state.projectName}` : "Shared files"}
          description={state.message}
          identify={(email) => identifyForShare(token, email)}
          signIn={async (email, password) => {
            await signInToShare(token, email, password)
          }}
          onSignedIn={() => {
            setState({ kind: "loading" })
            void load()
          }}
        />
      </Centered>
    )
  }
  return <SharedDrive token={token} view={state.view} fill />
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div className="bg-background flex min-h-svh flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
      {children}
    </div>
  )
}

/** The page's shape while the link is looked up: the header, then a grid of cards. */
export function SharedFilesSkeleton() {
  return (
    <div className="bg-background flex h-svh flex-col" aria-busy="true">
      <div className="h-12 shrink-0 border-b" />
      <div className="grid grid-cols-[repeat(auto-fill,minmax(12rem,1fr))] gap-3 p-4">
        {Array.from({ length: 8 }, (_, i) => (
          <div key={i} className="bg-muted/50 aspect-[4/3] animate-pulse rounded-lg border" />
        ))}
      </div>
    </div>
  )
}
