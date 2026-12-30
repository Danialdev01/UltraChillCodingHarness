"use client"

import * as React from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Loader2Icon, TruckIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { NativeSelect } from "@/components/ui/native-select"
import { Skeleton } from "@/components/ui/skeleton"
import { movePlaces } from "@/lib/move-places"
import { getWorkChoices } from "@/lib/project-server"
import { qk } from "@/lib/query-keys"
import { fetchSessionLeave, startSessionLeave } from "@/lib/session-leave"
import { asksToConfirm, fetchSessionMove, leftBehind, startSessionMove } from "@/lib/session-move"
import type { SidebarSession } from "@/lib/session-sidebar"

/**
 * Moving a session to another server, or from a person's computer to the cloud
 * (plan17 D8): where to, what comes along, and which files git ignores to
 * copy as well. The move itself is followed over the session's message box,
 * so this closes once it started.
 */
export function MoveSessionDialog({ session, onOpenChange }: { session: MovableSession | null; onOpenChange(open: boolean): void }) {
  return (
    <Dialog open={session !== null} onOpenChange={(next) => !next && onOpenChange(false)}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{`Move ${session?.title ?? "session"}`}</DialogTitle>
          <DialogDescription>Its files, uncommitted changes and conversation go along, and the agent works on there.</DialogDescription>
        </DialogHeader>
        {session?.hash && <MoveForm key={session.id} hash={session.hash} projectId={session.project.id} branch={session.branch !== null} close={() => onOpenChange(false)} />}
      </DialogContent>
    </Dialog>
  )
}

type MovableSession = Pick<SidebarSession, "id" | "hash" | "title" | "branch"> & { project: { id: string } }

function MoveForm({ hash, projectId, branch, close }: { hash: string; projectId: string; branch: boolean; close(): void }) {
  const qc = useQueryClient()
  const leave = useQuery({ queryKey: [...qk.delegation.leave(hash), "files"], queryFn: () => fetchSessionLeave(hash, true), retry: false, staleTime: 0 })
  // A session without a branch works in the project's own folder, which moves between servers with the project.
  const move = useQuery({ queryKey: [...qk.placement.session(hash), "files"], queryFn: () => fetchSessionMove(hash, true), retry: false, staleTime: 0, enabled: branch })
  const choices = useQuery({ queryKey: qk.placement.choices(projectId), queryFn: () => getWorkChoices({ projectId }), retry: false, enabled: branch })
  const [picked, setTarget] = React.useState<string | null>(null)
  const [files, setFiles] = React.useState<string[]>([])
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  /** The size the server asked about, and the choice it was asked for. */
  const [large, setLarge] = React.useState<string | null>(null)

  // One kind of move that cannot be looked up does not stand in the way of the other.
  const servers = branch ? (move.error ?? choices.error) : null
  const failed = leave.error && (!branch || servers) ? leave.error : null
  if (failed) return <p role="alert" className="text-destructive text-sm">{failed.message}</p>
  if (leave.isPending || (branch && !servers && (move.isPending || choices.isPending))) {
    return (
      <div className="flex flex-col gap-2" aria-busy="true">
        <Skeleton className="h-9 w-full" />
        <Skeleton className="h-3.5 w-3/4" />
      </div>
    )
  }

  const { places, stopped } = movePlaces(leave.data ?? null, move.data ?? null, choices.data?.choices ?? [])
  const target = picked ?? (places.length === 1 && !places[0]!.blocked ? places[0]!.key : "")
  const chosen = places.find((place) => place.key === target)
  const away = chosen !== undefined && chosen.kind !== "server"
  const ignored = leave.data?.ignored ?? move.data?.ignored ?? null
  const working = leave.data?.busy || move.data?.busy || false
  const rest = leftBehind(ignored, files)
  const hint = [
    chosen && !chosen.blocked && away && !chosen.online && (chosen.kind === "cloud" ? "This computer is not connected. The move starts when it is." : `${chosen.name} is offline. The move starts when it is back.`),
    chosen?.kind === "computer" && !chosen.blocked && "You allow it on that computer before anything is sent.",
    !chosen?.blocked && working && "The agent is working: it moves when this turn ends.",
  ].filter(Boolean).join(" ")

  const start = async () => {
    setBusy(true)
    setError(null)
    try {
      if (!chosen) return
      if (away) await startSessionLeave(hash, { to: chosen.id, files, confirmed: large !== null })
      else await startSessionMove(hash, { targetNodeId: chosen.id, files, confirmed: large !== null })
      await qc.invalidateQueries({ queryKey: away ? qk.delegation.all : qk.placement.all })
      close()
    } catch (e) {
      if (asksToConfirm(e)) setLarge((e as Error).message)
      else setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      {stopped ? (
        <p className="text-sm">{stopped}</p>
      ) : (
        <div className="flex flex-col gap-4 text-sm">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="session-move-target" className="font-medium">Move to</label>
            <NativeSelect
              id="session-move-target"
              value={target}
              onChange={(next) => {
                setTarget(next)
                setLarge(null)
              }}
              disabled={busy}
            >
              <option value="">Choose where to</option>
              {places.map((place) => (
                <option key={place.key} value={place.key} disabled={Boolean(place.blocked)}>
                  {place.name}
                  {place.online ? "" : " (offline)"}
                </option>
              ))}
            </NativeSelect>
            {hint && <p className="text-muted-foreground text-xs">{hint}</p>}
            {/* A choice that cannot be picked says why here, as nothing else would. */}
            {places.filter((place) => place.blocked && place.kind !== "server").map((place) => (
              <p key={place.key} className="text-muted-foreground text-xs">{place.blocked}</p>
            ))}
          </div>

          {ignored && ignored.files.length > 0 && (
            <fieldset className="flex flex-col gap-1.5" disabled={busy}>
              <legend className="mb-1.5 font-medium">Also copy files git ignores</legend>
              <div className="flex max-h-40 flex-col gap-1 overflow-y-auto">
                {ignored.files.map((name) => (
                  <label key={name} className="flex min-w-0 items-center gap-2 py-0.5">
                    <input
                      type="checkbox"
                      className="accent-primary size-3.5 shrink-0"
                      checked={files.includes(name)}
                      onChange={(e) => {
                        setFiles(e.target.checked ? [...files, name] : files.filter((f) => f !== name))
                        setLarge(null)
                      }}
                    />
                    <span className="min-w-0 truncate font-mono text-xs">{name}</span>
                  </label>
                ))}
              </div>
              <p className="text-muted-foreground text-xs">These can hold passwords and keys.</p>
            </fieldset>
          )}

          <ul className="text-muted-foreground flex list-disc flex-col gap-1 pl-4 text-xs">
            <li>Staged and unstaged changes arrive as one set of unstaged changes.</li>
            {/* One in the project's own folder leaves that folder, and what runs in it, alone. */}
            {branch && <li>Its terminals and dev servers are closed.</li>}
            {rest && <li className="break-words">{rest}</li>}
            {away && <li>Pictures in earlier messages stay here.</li>}
            <li>{away ? "This copy stays here, read-only. Settle it when you no longer need it." : "The old copy is removed a day later."}</li>
          </ul>
        </div>
      )}
      {large && <p role="alert" className="text-sm">{large}{away ? "" : " It can take a while."} Move it anyway?</p>}
      {error && <p role="alert" className="text-destructive text-sm break-words">{error}</p>}
      <DialogFooter>
        <DialogClose render={<Button variant="outline" disabled={busy} />}>{stopped ? "Close" : "Cancel"}</DialogClose>
        {!stopped && (
          <Button disabled={busy || !chosen || Boolean(chosen.blocked)} onClick={() => void start()}>
            {busy ? <Loader2Icon className="animate-spin" /> : <TruckIcon />}
            {large ? "Move anyway" : working ? "Move after this turn" : "Move"}
          </Button>
        )}
      </DialogFooter>
    </>
  )
}
