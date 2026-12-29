"use client"

import * as React from "react"
import { Loader2Icon, TruckIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { desktopBridge, peerBridge, shellError, useDesktopSide } from "@/lib/native-client"
import { projectHref } from "@/lib/sections"
import { copySessionHere, sessionAt, stopSessionLeave } from "@/lib/session-leave"
import { useSessionLeave } from "@/lib/use-session-leave"
import { cn } from "@/lib/utils"
import { useTransitionRouter } from "@/lib/view-transitions"
import { useWorkspaceHash } from "@/lib/workspace-context"

/** Failed moves someone has read, by id: said once, not on every visit. */
const DISMISSED = "ucch.move-dismissed"
const dismissed = (): string[] => {
  try {
    return JSON.parse(localStorage.getItem(DISMISSED) ?? "[]") as string[]
  } catch {
    return []
  }
}

/**
 * Over the message box of a session that goes, or went, to another computer
 * or the cloud (plan17 D8): how far it is, and only what is safe to do now.
 */
export function SessionLeaveBanner({ hash, project }: { hash: string; project: { id: string; hash: string } }) {
  const { move, status, refetch } = useSessionLeave(hash, project.id)
  const side = useDesktopSide()
  const ws = useWorkspaceHash()
  const router = useTransitionRouter()
  const [busy, setBusy] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [hidden, setHidden] = React.useState<string[]>(dismissed)
  const failed = status?.tone === "bad" && !status.readOnly
  if (!move || !status || (failed && hidden.includes(move.id))) return null

  const run = async (what: string, work: () => Promise<unknown>) => {
    setBusy(what)
    setError(null)
    try {
      await work()
    } catch (e) {
      setError(shellError(e))
    } finally {
      setBusy(null)
    }
  }
  const stop = async () => {
    try {
      await stopSessionLeave(hash)
    } finally {
      await refetch()
    }
  }
  const goTo = (session: string) => router.push(projectHref(ws, "project", project.hash, session))
  const copy = async () => {
    const made = await copySessionHere(hash)
    await refetch()
    goTo(made.hash)
  }

  // The other side is another server's page, which only the desktop app can show.
  const place = sessionAt(move.path)
  const cloud = desktopBridge()?.openAccount
  const peer = peerBridge()
  const openThere = !place || !move.path
    ? null
    : side === "local" && move.nodeId === null && cloud
      ? () => cloud(move.path!)
      : side === "cloud" && move.nodeId !== null && peer
        ? () => peer.openPeer(place)
        : null

  const button = (what: string, label: string, work: () => Promise<unknown>, variant: "outline" | "default" = "outline") => (
    <Button size="sm" variant={variant} className="h-7 text-xs" disabled={busy !== null} onClick={() => void run(what, work)}>
      {busy === what && <Loader2Icon className="animate-spin" />}
      {label}
    </Button>
  )
  return (
    <div className="bg-card/60 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border px-3 py-2 text-xs" data-testid="session-leave">
      {status.open ? (
        <Loader2Icon className="text-muted-foreground size-3.5 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden />
      ) : (
        <TruckIcon className={cn("size-3.5 shrink-0", status.tone === "bad" ? "text-destructive" : "text-muted-foreground")} aria-hidden />
      )}
      <p role="status" className="min-w-0 flex-1 basis-52 break-words">
        {status.text}
        {move.state === "active" && !openThere && move.nodeId !== null && ` Open UCCH on ${move.machine} to go on.`}
      </p>
      <div className="flex flex-wrap gap-2">
        {openThere && button("open", "Open there", openThere, "default")}
        {move.can.includes("stop") && button("stop", "Stop the move", stop)}
        {move.can.includes("continue") && button("stop", "Continue here", stop)}
        {/* Asked for again, the server names the copy it made, or makes one if that is gone. */}
        {move.can.includes("copy")
          ? button("copy", move.copiedTo ? "Open the copy" : "Make a copy here", copy)
          : move.copiedTo && button("copy", "Open the copy", async () => goTo(move.copiedTo!))}
        {failed && (
          <Button
            size="sm"
            variant="ghost"
            className="h-7 text-xs"
            onClick={() => {
              const next = [...dismissed(), move.id].slice(-50)
              setHidden(next)
              try {
                localStorage.setItem(DISMISSED, JSON.stringify(next))
              } catch {
                // Said again on the next visit.
              }
            }}
          >
            Dismiss
          </Button>
        )}
      </div>
      {error && <p role="alert" className="text-destructive w-full">{error}</p>}
    </div>
  )
}
