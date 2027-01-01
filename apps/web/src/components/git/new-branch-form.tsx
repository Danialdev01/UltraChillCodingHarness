"use client"

import * as React from "react"
import { isReservedBranchName } from "@ucch/protocol/plain"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"

/** Why a name cannot be a new branch's; null when it can. */
export function branchNameProblem(name: string, taken: readonly string[] = []): string | null {
  if (!name) return null
  if (isReservedBranchName(name)) return "UCCH keeps names like that for itself. Pick another."
  if (taken.includes(name)) return "There is already a branch with that name."
  if (/[\s~^:?*[\\]|\.\.|@\{|\/\/|^[-/.]|[/.]$|\.lock$/.test(name)) return "Use letters, digits, dashes and slashes, without spaces."
  return null
}

/** A branch name made of a session's title. */
export function branchNameFrom(title: string): string {
  const name = title
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 48)
    .replace(/^-+|-+$/g, "")
  return name === "untitled" || branchNameProblem(name) ? "" : name
}

/** Names a new branch. */
export function NewBranchForm({
  initial = "",
  taken,
  hint,
  busy = false,
  submitLabel = "Create branch",
  onCreate,
  onCancel,
}: {
  initial?: string
  taken?: readonly string[]
  hint?: string
  busy?: boolean
  submitLabel?: string
  onCreate(name: string): void
  onCancel(): void
}) {
  const id = React.useId()
  const [name, setName] = React.useState(initial)
  const trimmed = name.trim()
  const problem = branchNameProblem(trimmed, taken)
  return (
    <form
      className="flex flex-col gap-2 p-3"
      onSubmit={(event) => {
        event.preventDefault()
        event.stopPropagation()
        if (trimmed && !problem && !busy) onCreate(trimmed)
      }}
    >
      <label htmlFor={id} className="text-xs font-medium">
        New branch name
      </label>
      <Input id={id} value={name} onChange={(e) => setName(e.target.value)} autoFocus spellCheck={false} autoComplete="off" maxLength={200} disabled={busy} aria-invalid={problem !== null} aria-describedby={`${id}-hint`} placeholder="my-changes" className="h-8 text-sm" />
      <p id={`${id}-hint`} role={problem ? "alert" : undefined} className={problem ? "text-destructive text-xs" : "text-muted-foreground text-xs"}>
        {problem ?? hint}
      </p>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" size="sm" disabled={busy || !trimmed || problem !== null}>
          {submitLabel}
        </Button>
      </div>
    </form>
  )
}
