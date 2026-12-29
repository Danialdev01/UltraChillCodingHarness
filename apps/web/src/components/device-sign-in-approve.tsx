"use client"

import * as React from "react"
import { CheckIcon, Loader2Icon, MonitorIcon, ServerIcon, XIcon } from "lucide-react"
import type { PendingDeviceSignIn } from "@ucch/protocol"

import { InlineError } from "@/components/layout/inline-error"
import { LogoMark } from "@/components/logo-mark"
import { useStepUp } from "@/components/step-up"
import { Button } from "@/components/ui/button"
import { ApiError, approveDeviceSignIn, denyDeviceSignIn, fetchPendingDeviceSignIn } from "@/lib/connect-api"
import { TransitionLink } from "@/lib/view-transitions"

type State =
  | { kind: "loading" }
  | { kind: "ready"; pending: PendingDeviceSignIn; error?: string }
  | { kind: "deciding"; pending: PendingDeviceSignIn; action: "approve" | "deny" }
  | { kind: "approved"; name: string; server: boolean }
  | { kind: "denied"; server: boolean }
  | { kind: "failed"; error: string }

const OS_NAMES: Record<string, string> = { linux: "Linux", windows: "Windows", darwin: "macOS" }

/**
 * `/pair?device=<code>` (plan14 §1): the browser half of a UCCH Native
 * sign-in. The desktop opened this page with its code; the person, already
 * signed in here, checks what is asking and approves it. A browser that is
 * not signed in is sent to sign in first and comes back.
 *
 * A headless server asks the same way (plan17 D9). Only a server admin gets
 * to see and approve it, and confirms their password first.
 */
export function DeviceSignInApprove({ code }: { code: string }) {
  const [state, setState] = React.useState<State>({ kind: "loading" })
  const { guarded, field } = useStepUp()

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
    const server = pending.kind === "server"
    const done =
      action === "approve"
        ? guarded(() => approveDeviceSignIn(pending.userCode)).then((d) => setState({ kind: "approved", name: d.name, server }))
        : denyDeviceSignIn(pending.userCode).then(() => setState({ kind: "denied", server }))
    done.catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      // Not main's answer to the code: a password to confirm, or no network. The code is still good.
      setState(!(error instanceof ApiError) ? { kind: "ready", pending, error: message } : { kind: "failed", error: message })
    })
  }

  const pending = state.kind === "ready" || state.kind === "deciding" ? state.pending : null
  const server = pending?.kind === "server"
  const Icon = server ? ServerIcon : MonitorIcon

  return (
    <div className="flex flex-col items-center gap-4 text-center">
      <LogoMark className="size-10" />
      {state.kind === "loading" && <Loader2Icon className="text-muted-foreground size-5 animate-spin" />}
      {pending && (
        <>
          <h1 className="text-lg font-semibold text-balance">{server ? "Add this server to UCCH?" : "Sign in UCCH on this computer?"}</h1>
          <p className="text-muted-foreground text-sm text-pretty">
            Check that the {server ? "server’s terminal" : "desktop app"} shows <span className="text-foreground font-mono font-medium">{pending.userCode}</span>.{" "}
            {server ? "Approving lets it hold workspaces, run agents and receive the logins they need." : "Approving lets it run your projects and use your saved logins."}
          </p>
          <div className="bg-muted/50 flex w-full items-center gap-3 rounded-lg border px-3 py-2.5 text-left">
            <Icon className="text-muted-foreground size-5 shrink-0" />
            <div className="min-w-0">
              <p className="truncate text-sm font-medium">{pending.name}</p>
              <p className="text-muted-foreground truncate text-xs">
                {[pending.label ?? OS_NAMES[pending.os] ?? pending.os, pending.arch, pending.appVersion && `${server ? "release" : "app"} ${pending.appVersion}`, pending.ip].filter(Boolean).join(" · ")}
              </p>
            </div>
          </div>
          {field && <div className="w-full text-left">{field}</div>}
          {state.kind === "ready" && state.error && <InlineError>{state.error}</InlineError>}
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
          <h1 className="text-lg font-semibold">
            “{state.name}” is {state.server ? "approved" : "signed in"}
          </h1>
          <p className="text-muted-foreground text-sm">
            {state.server ? "It connects within a few seconds and appears in Admin → Servers." : "Go back to the desktop app; it finishes on its own."} You can close this tab.
          </p>
        </>
      )}
      {state.kind === "denied" && (
        <>
          <h1 className="text-lg font-semibold">{state.server ? "Server turned down" : "Sign-in denied"}</h1>
          <p className="text-muted-foreground text-sm">
            {state.server ? (
              <>
                It was not added. If that was a mistake, run <code>ucch-node restart</code> on it.
              </>
            ) : (
              "The desktop app was turned away. Start again there if that was a mistake."
            )}
          </p>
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
