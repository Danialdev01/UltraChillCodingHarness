"use client"

import * as React from "react"
import { ShieldCheckIcon } from "lucide-react"

import { LogoMark } from "@/components/logo-mark"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { fetchApprovalStatus, signOut, type ApprovalStatus } from "@/lib/connect-api"
import { TransitionLink } from "@/lib/view-transitions"

const POLL_MS = 3_000

/**
 * `/approve-device` (plan9 §E5): a new device the approval gate holds back
 * shows its code here and waits. Once another of the account's devices
 * approves it, it goes into the app.
 */
export function ApproveDeviceWaiting() {
  const [status, setStatus] = React.useState<ApprovalStatus | null>(null)
  const [now, setNow] = React.useState(() => Date.now())

  React.useEffect(() => {
    let stopped = false
    const check = () =>
      fetchApprovalStatus()
        .then((next) => {
          if (stopped) return
          setStatus(next)
          // A full load: the shell is drawn for the session now let in.
          if (next.state === "approved") window.location.assign("/")
        })
        .catch(() => {})
    void check()
    const poll = setInterval(check, POLL_MS)
    const tick = setInterval(() => setNow(Date.now()), 1000)
    return () => {
      stopped = true
      clearInterval(poll)
      clearInterval(tick)
    }
  }, [])

  const left = status?.state === "pending" ? Math.max(0, Math.round((new Date(status.expiresAt).getTime() - now) / 1000)) : 0
  const waiting = status?.state === "pending" && left > 0

  return (
    <div className="flex flex-col items-center gap-4 text-center">
      <LogoMark className="size-10" />
      <ShieldCheckIcon className="text-muted-foreground size-6" />
      <h1 className="text-lg font-semibold">Approve this device</h1>
      {status?.state === "pending" && waiting ? (
        <>
          <p className="text-muted-foreground text-sm">
            On a device that is already signed in to this account, open Settings → Account → Devices and approve the one
            showing this code.
          </p>
          <p className="bg-muted rounded-md px-4 py-2 font-mono text-3xl tracking-[0.3em]" aria-label="Approval code">
            {status.code}
          </p>
          <p className="text-muted-foreground text-xs" aria-live="polite">
            Waiting… expires in {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}
          </p>
        </>
      ) : status === null ? (
        <Skeleton className="h-12 w-52 rounded-md" />
      ) : (
        <p className="text-muted-foreground text-sm">
          This sign-in was not approved in time, or was turned away. Sign in again to get a new code.
        </p>
      )}
      {waiting ? (
        <Button variant="outline" onClick={() => void signOut().finally(() => window.location.assign("/login"))}>
          Cancel and sign out
        </Button>
      ) : (
        status !== null && <Button render={<TransitionLink href="/login" />}>Sign in again</Button>
      )}
    </div>
  )
}
