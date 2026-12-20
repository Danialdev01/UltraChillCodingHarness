"use client"

import * as React from "react"
import { CheckIcon, Loader2Icon, MonitorIcon, XIcon } from "lucide-react"
import type { PendingDeviceSignIn } from "@ucch/protocol"

import { InlineError } from "@/components/layout/inline-error"
import { LogoMark } from "@/components/logo-mark"
import { Button } from "@/components/ui/button"
import { ApiError, approveDeviceSignIn, denyDeviceSignIn, fetchPendingDeviceSignIn } from "@/lib/connect-api"
import { TransitionLink } from "@/lib/view-transitions"

type State =
  | { kind: "loading" }
  | { kind: "ready"; pending: PendingDeviceSignIn }
  | { kind: "deciding"; pending: PendingDeviceSignIn; action: "approve" | "deny" }
  | { kind: "approved"; name: string }
  | { kind: "denied" }
  | { kind: "failed"; error: string }

const OS_NAMES: Record<string, string> = { linux: "Linux", windows: "Windows", darwin: "macOS" }

/**
 * `/pair?device=<code>` (plan14 §1): the browser half of a UCCH Native
 * sign-in. The desktop opened this page with its code; the person, already
 * signed in here, checks what is asking and approves it. A browser that is
 * not signed in is sent to sign in first and comes back.
 */
export function DeviceSignInApprove({ code }: { code: string }) {
  const [state, setState] = React.useState<State>({ kind: "loading" })

  React.useEffect(() => {
    let cancelled = false
    fetchPendingDeviceSignIn(code)
      .then((pending) => !cancelled && setState({ kind: "ready", pending }))
      .catch((error: unknown) => {
        if (cancelled) return
        if (error instanceof ApiError && error.status === 401) {
          window.location.assign(`/login?next=${encodeURIComponent(`/pair?device=${code}`)}`)
          return
        }
        setState({ kind: "failed", error: error instanceof Error ? error.message : String(error) })
      })
    return () => {
      cancelled = true
    }
  }, [code])

  const decide = (pending: PendingDeviceSignIn, action: "approve" | "deny") => {
    setState({ kind: "deciding", pending, action })
    const done = action === "approve" ? approveDeviceSignIn(pending.userCode).then((d) => setState({ kind: "approved", name: d.name })) : denyDeviceSignIn(pending.userCode).then(() => setState({ kind: "denied" }))
    done.catch((error: unknown) => setState({ kind: "failed", error: error instanceof Error ? error.message : String(error) }))
  }

  const pending = state.kind === "ready" || state.kind === "deciding" ? state.pending : null

  return (
    <div className="flex flex-col items-center gap-4 text-center">
      <LogoMark className="size-10" />
      {state.kind === "loading" && <Loader2Icon className="text-muted-foreground size-5 animate-spin" />}
      {pending && (
        <>
          <h1 className="text-lg font-semibold text-balance">Sign in UCCH on this computer?</h1>
          <p className="text-muted-foreground text-sm text-pretty">
            Check that the desktop app shows <span className="text-foreground font-mono font-medium">{pending.userCode}</span>. Approving lets it run your projects and use your saved logins.
          </p>
          <div className="bg-muted/50 flex w-full items-center gap-3 rounded-lg border px-3 py-2.5 text-left">
            <MonitorIcon className="text-muted-foreground size-5 shrink-0" />
            <div className="min-w-0">
              <p className="truncate text-sm font-medium">{pending.name}</p>
              <p className="text-muted-foreground truncate text-xs">
                {[pending.label ?? OS_NAMES[pending.os] ?? pending.os, pending.arch, pending.appVersion && `app ${pending.appVersion}`, pending.ip].filter(Boolean).join(" · ")}
              </p>
            </div>
          </div>
          <div className="flex w-full gap-2">
            <Button variant="outline" className="flex-1" disabled={state.kind === "deciding"} onClick={() => decide(pending, "deny")}>
              {state.kind === "deciding" && state.action === "deny" ? <Loader2Icon className="animate-spin" /> : <XIcon />}
              Deny
            </Button>
            <Button className="flex-1" disabled={state.kind === "deciding"} onClick={() => decide(pending, "approve")}>
              {state.kind === "deciding" && state.action === "approve" ? <Loader2Icon className="animate-spin" /> : <CheckIcon />}
              Approve
            </Button>
          </div>
        </>
      )}
      {state.kind === "approved" && (
        <>
          <h1 className="text-lg font-semibold">“{state.name}” is signed in</h1>
          <p className="text-muted-foreground text-sm">Go back to the desktop app; it finishes on its own. You can close this tab.</p>
        </>
      )}
      {state.kind === "denied" && (
        <>
          <h1 className="text-lg font-semibold">Sign-in denied</h1>
          <p className="text-muted-foreground text-sm">The desktop app was turned away. Start again there if that was a mistake.</p>
        </>
      )}
      {state.kind === "failed" && <InlineError>{state.error}</InlineError>}
      {(state.kind === "approved" || state.kind === "denied" || state.kind === "failed") && (
        <Button variant="outline" render={<TransitionLink href="/" />}>
          Open UCCH
        </Button>
      )}
    </div>
  )
}
