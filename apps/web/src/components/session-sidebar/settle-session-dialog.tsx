"use client"

import * as React from "react"
import { CheckIcon, GitMergeIcon, Loader2Icon, SparklesIcon, TriangleAlertIcon } from "lucide-react"

import { branchNameFrom, NewBranchForm } from "@/components/git/new-branch-form"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Skeleton } from "@/components/ui/skeleton"
import { gitLandingBranch, gitLandingFix } from "@/lib/git-api"
import { fetchSettleCheck, SettleConflictError, type SettleCheck } from "@/lib/project-sessions"
import type { SidebarSession } from "@/lib/session-sidebar"

type Check = { state: "loading" } | { state: "ready"; check: SettleCheck } | { state: "unknown" }

/**
 * Settling a project session: its work committed and merged into the branch
 * it is for, then its own copy of the files removed.
 *
 * What will not merge leaves everything as it was, and there are two ways on:
 * the session's agent resolves it, or the work is kept on a new branch and
 * the session settled with that. "Don't commit" drops the changes instead.
 */
export function SettleSessionDialog({
  session,
  onOpenChange,
  onSettle,
  onDiscard,
}: {
  session: SidebarSession | null
  onOpenChange(open: boolean): void
  onSettle(session: SidebarSession): Promise<void>
  onDiscard(session: SidebarSession): Promise<void>
}) {
  const [check, setCheck] = React.useState<Check>({ state: "loading" })
  const [pending, setPending] = React.useState<"settle" | "discard" | "fix" | "save" | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [failure, setFailure] = React.useState<SettleConflictError | null>(null)
  const [naming, setNaming] = React.useState(false)
  const [fixing, setFixing] = React.useState(false)

  const projectHash = session?.project.hash
  const sessionHash = session?.hash

  const refresh = React.useCallback(async () => {
    if (!projectHash || !sessionHash) return
    setCheck({ state: "loading" })
    try {
      setCheck({ state: "ready", check: await fetchSettleCheck(projectHash, sessionHash) })
    } catch {
      // Unknown: offer both, and let the server say why if settling fails.
      setCheck({ state: "unknown" })
    }
  }, [projectHash, sessionHash])

  React.useEffect(() => {
    if (!session) {
      setPending(null)
      setError(null)
      setFailure(null)
      setNaming(false)
      setFixing(false)
      return
    }
    void refresh()
  }, [session, refresh])

  async function attempt(kind: NonNullable<typeof pending>, work: () => Promise<void>) {
    setPending(kind)
    setError(null)
    setFailure(null)
    try {
      await work()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Something went wrong.")
      if (caught instanceof SettleConflictError) setFailure(caught)
    } finally {
      setPending(null)
    }
  }

  const run = (kind: "settle" | "discard") =>
    attempt(kind, async () => {
      if (!session) return
      await (kind === "settle" ? onSettle(session) : onDiscard(session))
      onOpenChange(false)
    })

  const ready = check.state === "ready" ? check.check : null
  const changes = ready ? ready.changes : check.state === "unknown"
  const busy = pending !== null || check.state === "loading" || ready?.running === true
  const branch = ready?.branch ?? session?.branch ?? null
  const base = ready?.baseBranch ?? session?.baseBranch ?? session?.project.baseBranch ?? null
  // The folder the session works in: what the two ways on are asked of.
  const target = session && ready?.treeHash ? { hash: session.project.hash, session: ready.treeHash } : null

  const fix = () =>
    attempt("fix", async () => {
      if (!target) return
      const { landing } = await gitLandingFix(target, session?.hash ?? undefined)
      // It went through after all: nothing is in the way of settling.
      if (!landing.fixing && session) {
        await onSettle(session)
        return onOpenChange(false)
      }
      setFixing(true)
    })
  const save = (name: string) =>
    attempt("save", async () => {
      if (!target || !session) return
      await gitLandingBranch(target, name, true)
      setNaming(false)
      await onSettle(session)
      onOpenChange(false)
    })

  const description =
    check.state === "loading"
      ? null
      : !branch
        ? "This session works in the project's own folder, so there is nothing to merge: the session is just removed."
        : ready && !ready.changes
          ? `It has no changes of its own, or they are in ${base ?? "the base branch"} already, so there is nothing left to merge.`
          : `Its work is merged into ${base ?? "the base branch"}, and its own copy of the files is removed.`

  return (
    <Dialog open={session !== null} onOpenChange={(next) => pending === null && !next && onOpenChange(false)}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{`Settle ${(session?.title ?? "session").replace(/\?+$/, "")}?`}</DialogTitle>
          <DialogDescription render={<div />}>
            {description ?? (
              <span className="flex flex-col gap-1.5" aria-busy="true">
                <Skeleton className="h-3.5 w-full" />
                <Skeleton className="h-3.5 w-2/3" />
              </span>
            )}
          </DialogDescription>
        </DialogHeader>
        {branch && (
          <div className="bg-muted/50 flex min-w-0 flex-col gap-1 rounded-md px-3 py-2 text-xs">
            <span className="text-muted-foreground truncate">
              {session?.project.name}
              {session?.project.repo ? ` · ${session.project.repo}` : " · local repository"}
            </span>
            <span className="flex min-w-0 items-center gap-1.5 font-mono">
              <GitMergeIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden />
              <span className="truncate font-medium">{base ?? "…"}</span>
            </span>
          </div>
        )}
        {ready?.running && (
          <p className="text-muted-foreground text-sm">The agent is still working in this session. Stop it first.</p>
        )}
        {fixing && (
          <p role="status" className="flex items-start gap-1.5 text-sm">
            <CheckIcon className="text-success mt-0.5 size-3.5 shrink-0" aria-hidden />
            The agent is resolving the conflict in the session. Its work is merged when it finishes; settle again then.
          </p>
        )}
        {error && !naming && (
          <div role="alert" className="text-destructive flex flex-col gap-1 text-sm">
            <p className="flex items-start gap-1.5">
              <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              {error}
            </p>
            {failure && failure.conflicts.length > 0 && (
              <ul className="text-muted-foreground max-h-32 overflow-y-auto pl-5 font-mono text-xs">
                {failure.conflicts.map((path) => (
                  <li key={path} className="truncate">
                    {path}
                  </li>
                ))}
              </ul>
            )}
            {failure && (
              <p className="text-muted-foreground text-xs">
                {failure.reason === "overlap"
                  ? `Nothing was changed. Commit or discard those edits and settle again, or save this work as a new branch.`
                  : `Nothing was changed. The session's agent can resolve it, or you can save this work as a new branch.`}
              </p>
            )}
          </div>
        )}
        {naming && (
          <div className="rounded-md border">
            <NewBranchForm
              initial={branchNameFrom(session?.title ?? "")}
              hint={`Keeps this work on its own branch and settles the session. ${base ?? "The base branch"} is not changed.`}
              submitLabel="Save and settle"
              busy={pending !== null}
              onCancel={() => setNaming(false)}
              onCreate={(name) => void save(name)}
            />
          </div>
        )}
        {!naming && <DialogFooter>
          <DialogClose render={<Button type="button" variant="outline" disabled={pending !== null} />}>
            {fixing ? "Close" : "Cancel"}
          </DialogClose>
          {changes && !failure && !fixing && (
            <Button
              type="button"
              variant="outline"
              className="text-destructive hover:text-destructive"
              disabled={busy}
              onClick={() => void run("discard")}
            >
              {pending === "discard" && <Loader2Icon className="animate-spin" />}
              Don&apos;t commit
            </Button>
          )}
          {failure && target && (
            <Button type="button" variant="outline" disabled={busy} onClick={() => setNaming(true)}>
              Save as a new branch
            </Button>
          )}
          {failure?.reason === "conflict" && target ? (
            <Button type="button" disabled={busy} onClick={() => void fix()}>
              {pending === "fix" ? <Loader2Icon className="animate-spin" /> : <SparklesIcon />}
              Fix with AI
            </Button>
          ) : (
            !fixing && (
              <Button type="button" disabled={busy} onClick={() => void run("settle")}>
                {pending === "settle" && <Loader2Icon className="animate-spin" />}
                {failure ? "Try again" : branch && changes ? `Merge into ${base ?? "base"}` : "Settle"}
              </Button>
            )
          )}
        </DialogFooter>}
      </DialogContent>
    </Dialog>
  )
}
