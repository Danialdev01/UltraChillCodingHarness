"use client"

import * as React from "react"
import type { GitLanding } from "@ucch/protocol"
import { CheckIcon, CrownIcon, GitMergeIcon, Loader2Icon, SparklesIcon, TriangleAlertIcon, XIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

import { branchNameFrom, NewBranchForm } from "./new-branch-form"

/**
 * How a session's work stands with its branch: merging by itself needs no
 * button, so this only speaks up when it waits, went through, or could not.
 * Then there are two ways on: its agent resolves it, or the work is kept on
 * a branch with a name.
 */
export function LandingBanner({
  landing,
  unresolved,
  title,
  busy,
  onFix,
  onSaveAs,
  onRetry,
  onMergeStaff,
  onShow,
}: {
  landing: GitLanding
  /** Files of an unfinished merge that still hold a conflict. */
  unresolved: number
  /** The session's, to suggest a branch name from. */
  title: string | null
  busy: string | null
  onFix(): void
  onSaveAs(name: string): void
  onRetry(): void
  /** Merges blocked staff work on the person's word. */
  onMergeStaff(): void
  /** Shows a merged commit. */
  onShow(sha: string): void
}) {
  const [naming, setNaming] = React.useState(false)
  const [dismissed, setDismissed] = React.useState<string | null>(null)
  const { branch, last, staff } = landing

  if (staff?.state === "held") {
    return <Strip icon={<CrownIcon />} title={`The Orchestrator merges this into ${branch}`} detail="It does so when the work is reported done and its checks pass." />
  }
  if (staff) {
    return (
      <Strip icon={<TriangleAlertIcon className="text-warning" />} title={`Not merged into ${branch}`} {...(staff.problem ? { detail: sentence(staff.problem) } : {})}>
        {(landing.waiting || landing.merging) && (
          <Button size="sm" disabled={busy !== null || landing.busy} onClick={onMergeStaff}>
            {busy === "Merge" ? <Loader2Icon className="animate-spin" /> : <GitMergeIcon />}
            <span className="max-w-40 truncate">Merge into {branch}</span>
          </Button>
        )}
      </Strip>
    )
  }

  if (landing.fixing && landing.busy) {
    return <Strip icon={<Loader2Icon className="animate-spin" />} title={`The agent is resolving the conflict with ${branch}`} detail="It is merged when the agent finishes. You can follow it in the chat." />
  }
  if (landing.pending && !landing.fixing) {
    return <Strip icon={<GitMergeIcon />} title={`Merges into ${branch} when the agent finishes`} />
  }
  if (landing.merging && unresolved === 0 && !landing.fixing) {
    return <Strip icon={<CheckIcon />} title="All conflicts resolved" detail={`Commit to finish, and it is merged into ${branch}.`} />
  }

  const failed = last?.state === "failed" ? last : null
  if (failed || landing.merging) {
    const conflict = landing.merging || failed?.reason === "conflict"
    const files = failed?.files ?? []
    return (
      <div role="alert" className="bg-warning-soft border-b text-xs">
        <div className="flex flex-wrap items-start gap-x-3 gap-y-2 px-3 py-2">
          <TriangleAlertIcon className="text-warning mt-0.5 size-4 shrink-0" aria-hidden />
          <div className="min-w-0 flex-1 basis-56">
            <p className="font-medium">{conflict ? `This work and ${branch} changed the same lines` : `Not merged into ${branch} yet`}</p>
            <p className="text-muted-foreground">
              {conflict ? `Nothing is lost, and ${branch} is as it was.` : sentence(failed?.error ?? "")}
              {failed?.reason === "overlap" && " Commit or discard those edits in the session that made them, then try again."}
            </p>
            {files.length > 0 && (
              <ul className="text-muted-foreground mt-1 font-mono">
                {files.slice(0, 5).map((file) => (
                  <li key={file} className="truncate">{file}</li>
                ))}
                {files.length > 5 && <li>and {files.length - 5} more</li>}
              </ul>
            )}
          </div>
          {!naming && (
            <div className="flex flex-wrap gap-2">
              {conflict ? (
                <Button size="sm" disabled={busy !== null || landing.busy} onClick={onFix}>
                  {busy === "Fix" ? <Loader2Icon className="animate-spin" /> : <SparklesIcon />}
                  Fix with AI
                </Button>
              ) : (
                <Button size="sm" disabled={busy !== null} onClick={onRetry}>
                  {busy === "Merge" && <Loader2Icon className="animate-spin" />}
                  Try again
                </Button>
              )}
              <Button variant="outline" size="sm" disabled={busy !== null || landing.busy} onClick={() => setNaming(true)}>
                Save as a new branch
              </Button>
            </div>
          )}
        </div>
        {naming && (
          <div className="max-w-md px-4 pb-1">
            <NewBranchForm
              initial={branchNameFrom(title ?? "")}
              hint={`Keeps this work on its own branch. ${branch} is not changed.`}
              submitLabel="Save"
              busy={busy !== null}
              onCancel={() => setNaming(false)}
              onCreate={(name) => {
                setNaming(false)
                onSaveAs(name)
              }}
            />
          </div>
        )}
      </div>
    )
  }

  if (last?.state !== "landed" || landing.waiting || dismissed === last.sha) return null
  const done = last.files > 0 ? `Merged into ${branch} · ${last.files} ${last.files === 1 ? "file" : "files"}` : `Saved on ${branch}`
  return (
    <Strip icon={<CheckIcon className="text-success" />} title={last.pushed ? `${done} · pushed` : done} {...(last.pushError ? { detail: `It could not be pushed: ${last.pushError}`, problem: true } : {})}>
      {last.sha && (
        <Button variant="outline" size="xs" onClick={() => onShow(last.sha)}>
          See what changed
        </Button>
      )}
      <Button variant="ghost" size="icon-xs" aria-label="Dismiss" onClick={() => setDismissed(last.sha)}>
        <XIcon />
      </Button>
    </Strip>
  )
}

function Strip({ icon, title, detail, problem = false, children }: { icon: React.ReactNode; title: string; detail?: string; problem?: boolean; children?: React.ReactNode }) {
  return (
    <div role="status" className="bg-muted/40 flex flex-wrap items-center gap-2 border-b px-3 py-2 text-xs">
      <span className="text-muted-foreground [&_svg]:size-4">{icon}</span>
      <div className="min-w-0 flex-1 basis-48">
        <p className="font-medium">{title}</p>
        {detail && <p className={cn("break-words", problem ? "text-destructive" : "text-muted-foreground")}>{detail}</p>}
      </div>
      {children}
    </div>
  )
}

/** The server's reason as a sentence of its own. */
const sentence = (text: string) => (text ? `${text[0]!.toUpperCase()}${text.slice(1).replace(/\.$/, "")}.` : "")
