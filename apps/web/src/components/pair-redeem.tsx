"use client"

import * as React from "react"
import { Loader2Icon, QrCodeIcon } from "lucide-react"

import { InlineError } from "@/components/layout/inline-error"
import { LogoMark } from "@/components/logo-mark"
import { Button } from "@/components/ui/button"
import { redeemPairing } from "@/lib/connect-api"
import { TransitionLink } from "@/lib/view-transitions"

type State = { kind: "working" } | { kind: "no-link" } | { kind: "failed"; error: string }

/**
 * `/pair#<token>` (plan9 §D3): the new device's side of pairing. The token
 * is read from the fragment, which the browser never sent anywhere, wiped
 * from the address bar, and spent once.
 */
export function PairRedeem() {
  const [state, setState] = React.useState<State>({ kind: "working" })
  const started = React.useRef(false)

  React.useEffect(() => {
    if (started.current) return
    started.current = true
    const token = window.location.hash.replace(/^#/, "")
    // Out of the address bar and the history at once, whatever happens next.
    window.history.replaceState(null, "", window.location.pathname)
    if (!token) {
      setState({ kind: "no-link" })
      return
    }
    redeemPairing(token)
      // A full load: the shell is drawn fresh, for the session that just began.
      .then(() => window.location.assign("/"))
      .catch((error: unknown) => setState({ kind: "failed", error: error instanceof Error ? error.message : String(error) }))
  }, [])

  return (
    <div className="flex flex-col items-center gap-4 text-center">
      <LogoMark className="size-10" />
      {state.kind === "working" ? (
        <>
          <Loader2Icon className="text-muted-foreground size-5 animate-spin" />
          <p className="text-sm">Signing this device in…</p>
        </>
      ) : (
        <>
          <QrCodeIcon className="text-muted-foreground size-6" />
          <h1 className="text-lg font-semibold">Pair this device</h1>
          {state.kind === "failed" ? (
            <InlineError>{state.error}</InlineError>
          ) : (
            <p className="text-muted-foreground text-sm">
              On a device that is already signed in, open Settings → Account → Devices → Pair a device, then scan the
              code or open its link here.
            </p>
          )}
          <Button variant="outline" render={<TransitionLink href="/login" />}>
            Sign in with a password instead
          </Button>
        </>
      )}
    </div>
  )
}
