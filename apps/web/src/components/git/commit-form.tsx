"use client"

import * as React from "react"
import type { GitStatus } from "@ucch/protocol"
import { BrainIcon, GitCommitHorizontalIcon, Loader2Icon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"

/**
 * Summary, description, and a button that names the branch it commits to.
 *
 * The button is the only place the target is stated, which is how GitHub
 * Desktop stops people committing to the wrong branch: it is written on the
 * thing they press. ⌘/Ctrl+Enter from either field commits.
 *
 * The brain beside the summary asks the summary agent (Settings →
 * Preferences) to write both fields from the changes: the staged ones, or
 * every change when none are staged. It overwrites what is in the fields.
 */
export function CommitForm({
  status,
  busy,
  onCommit,
  onGenerate,
}: {
  status: GitStatus
  busy: boolean
  onCommit(summary: string, description: string): Promise<boolean>
  /** Drafts a message from the changes; throws with what went wrong. */
  onGenerate?(): Promise<{ summary: string; description: string }>
}) {
  const [summary, setSummary] = React.useState("")
  const [description, setDescription] = React.useState("")
  const [generating, setGenerating] = React.useState(false)
  const [generateError, setGenerateError] = React.useState<string | null>(null)
  const staged = status.files.filter((f) => !f.untracked && f.index !== ".").length
  const unresolved = status.files.filter((f) => f.conflicted).length
  const merging = status.mergeInProgress || status.rebaseInProgress
  const canCommit = summary.trim().length > 0 && unresolved === 0 && (staged > 0 || (merging && status.files.length === 0)) && !busy

  const submit = async () => {
    if (!canCommit) return
    const ok = await onCommit(summary.trim(), description)
    if (ok) {
      setSummary("")
      setDescription("")
    }
  }
  const onKeyDown = (e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault()
      void submit()
    }
  }

  const generate = async () => {
    if (!onGenerate || generating) return
    setGenerating(true)
    setGenerateError(null)
    try {
      const message = await onGenerate()
      setSummary(message.summary)
      setDescription(message.description)
    } catch (e) {
      setGenerateError(e instanceof Error ? e.message : String(e))
    } finally {
      setGenerating(false)
    }
  }
  const canGenerate = Boolean(onGenerate) && status.files.length > 0 && !busy && !generating

  const target = status.detached ? "detached HEAD" : (status.branch ?? "HEAD")
  const hint =
    unresolved > 0
      ? `Resolve ${unresolved} conflicted ${unresolved === 1 ? "file" : "files"} first`
      : staged === 0 && !merging
        ? "Stage a file to commit it"
        : null

  return (
    <form
      className="flex flex-col gap-2 border-t p-3"
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      <div className="flex items-center gap-1.5">
        <Input
          value={summary}
          onChange={(e) => setSummary(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={generating ? "Writing a summary…" : merging ? "Merge commit" : "Summary (required)"}
          maxLength={200}
          disabled={busy || generating}
          aria-label="Commit summary"
          // 16px on a phone: iOS zooms the page into any smaller field.
          className="h-8 min-w-0 flex-1 text-xs max-md:h-10 max-md:text-[16px]"
        />
        {onGenerate && (
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="shrink-0 max-md:size-10"
            disabled={!canGenerate}
            onClick={() => void generate()}
            aria-label="Write the summary and description with AI"
            title="Write the summary and description with the summary agent (Settings → Preferences)"
            data-testid="commit-generate"
          >
            {generating ? <Loader2Icon className="animate-spin" /> : <BrainIcon />}
          </Button>
        )}
      </div>
      <Textarea
        value={description}
        onChange={(e) => setDescription(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder="Description"
        rows={3}
        maxLength={5000}
        disabled={busy || generating}
        aria-label="Commit description"
        className="min-h-16 resize-none text-xs max-md:h-16 max-md:text-[16px]"
      />
      <Button type="submit" size="sm" disabled={!canCommit} className="justify-start gap-2 max-md:h-10">
        {busy ? <Loader2Icon className="animate-spin" /> : <GitCommitHorizontalIcon />}
        <span className="truncate">
          Commit to <span className="font-semibold">{target}</span>
        </span>
        {staged > 0 && <span className="text-muted-foreground ml-auto text-xs tabular-nums">{staged}</span>}
      </Button>
      {generateError && (
        <p role="alert" className="text-destructive text-xs">
          {generateError}
        </p>
      )}
      {hint && <p className="text-muted-foreground text-xs">{hint}</p>}
    </form>
  )
}
