"use client"

import * as React from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { FileUpIcon, Loader2Icon, PencilIcon, PlusIcon, SparklesIcon, TrashIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { ConfirmDialog } from "@/components/confirm-dialog"
import { InlineError } from "@/components/layout/inline-error"
import { SettingsSection } from "@/components/layout/settings-section"
import { Outcome, useOutcome } from "@/components/settings-outcome"
import { SkillDialog } from "@/components/skill-dialog"
import { deleteSkill, fetchSkills, importSkill, setSkillEnabled, type SkillSummary } from "@/lib/skills-api"
import { qk } from "@/lib/query-keys"

/** A SKILL.md is text; anything much bigger than the server's limit is not one. */
const IMPORT_MAX_BYTES = 128 * 1024

/**
 * Settings → Account → Skills: instruction packs the AI uses on its own
 * judgement. Every session lists the enabled ones by name and description;
 * the AI loads a skill's instructions only when a task calls for it, so
 * nobody types a slash command and an unused skill costs one line.
 */
export function SkillsSection() {
  const queryClient = useQueryClient()
  const { busy, error, done, run } = useOutcome()
  const query = useQuery({ queryKey: qk.skills.all, queryFn: fetchSkills })
  const skills = query.data?.skills ?? null
  const limit = query.data?.limit ?? null
  const loadError = query.error ? (query.error instanceof Error ? query.error.message : String(query.error)) : null

  /** The skill being edited, `"new"` for a new one, null when the dialog is shut. */
  const [editing, setEditing] = React.useState<string | null>(null)
  const [deleting, setDeleting] = React.useState<SkillSummary | null>(null)
  /** Ids whose switch is saving, for their own spinner. */
  const [toggling, setToggling] = React.useState<ReadonlySet<string>>(new Set())
  const fileInput = React.useRef<HTMLInputElement>(null)

  const refresh = React.useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: qk.skills.all })
  }, [queryClient])

  /** Optimistic: the switch moves at once and moves back if the server says no. */
  async function toggle(skill: SkillSummary, enabled: boolean) {
    const key = qk.skills.all
    const previous = queryClient.getQueryData<{ skills: SkillSummary[]; limit: number }>(key)
    queryClient.setQueryData<{ skills: SkillSummary[]; limit: number }>(key, (data) =>
      data ? { ...data, skills: data.skills.map((s) => (s.id === skill.id ? { ...s, enabled } : s)) } : data,
    )
    setToggling((ids) => new Set(ids).add(skill.id))
    try {
      await setSkillEnabled(skill.id, enabled)
    } catch (e) {
      if (previous) queryClient.setQueryData(key, previous)
      void run(async () => {
        throw e
      })
    } finally {
      setToggling((ids) => {
        const next = new Set(ids)
        next.delete(skill.id)
        return next
      })
    }
  }

  async function onImport(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ""
    if (!file) return
    await run(async () => {
      if (file.size > IMPORT_MAX_BYTES) throw new Error("That file is too large to be a SKILL.md.")
      const created = await importSkill(await file.text(), file.name)
      await refresh()
      return `Imported ${created.name}.`
    })
  }

  const full = limit !== null && skills !== null && skills.length >= limit
  const enabledCount = skills?.filter((skill) => skill.enabled).length ?? 0

  return (
    <SettingsSection
      icon={SparklesIcon}
      title="Skills"
      description="Instructions the AI uses on its own when a task calls for them, with no slash command. Each session sees the enabled skills' names and descriptions, and loads a skill's instructions only when it uses one."
      action={
        <div className="flex items-center gap-2">
          <input
            ref={fileInput}
            type="file"
            accept=".md,text/markdown,text/plain"
            className="sr-only"
            tabIndex={-1}
            aria-hidden
            onChange={(e) => void onImport(e)}
          />
          <Button variant="outline" size="sm" disabled={busy || full} onClick={() => fileInput.current?.click()}>
            <FileUpIcon />
            Import SKILL.md
          </Button>
          <Button variant="outline" size="sm" disabled={busy || full} onClick={() => setEditing("new")}>
            <PlusIcon />
            New skill
          </Button>
        </div>
      }
    >
      <SkillDialog
        open={editing !== null}
        onOpenChange={(open) => !open && setEditing(null)}
        skillId={editing === "new" ? null : editing}
        onSaved={(message) => {
          void refresh()
          if (editing && editing !== "new") void queryClient.invalidateQueries({ queryKey: qk.skills.one(editing) })
          void run(async () => message)
        }}
      />
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        title={`Delete ${deleting?.name ?? "skill"}?`}
        description="The AI stops seeing it from its next turn. This cannot be undone."
        onConfirm={async () => {
          if (!deleting) return
          const name = deleting.name
          await deleteSkill(deleting.id)
          await refresh()
          void run(async () => `Deleted ${name}.`)
        }}
      />
      {loadError ? (
        <div className="p-4">
          <InlineError>{loadError}</InlineError>
        </div>
      ) : !skills ? (
        [0, 1].map((i) => (
          <div key={i} className="flex items-center gap-3 px-4 py-3">
            <Skeleton className="size-8 rounded-md" />
            <div className="flex-1">
              <Skeleton className="h-3.5 w-40" />
              <Skeleton className="mt-1.5 h-3 w-64" />
            </div>
          </div>
        ))
      ) : skills.length === 0 ? (
        <p className="text-muted-foreground px-4 py-3 text-sm">
          No skills yet. Add one, or import a SKILL.md from Claude Code or Codex.
        </p>
      ) : (
        <>
          {skills.map((skill) => (
            <div key={skill.id} className="flex items-center gap-3 px-4 py-3">
              <div className="bg-muted text-muted-foreground flex size-8 shrink-0 items-center justify-center rounded-md">
                <SparklesIcon className="size-4" />
              </div>
              <div className="min-w-0 flex-1">
                <p className="truncate font-mono text-sm font-medium">{skill.name}</p>
                <p className="text-muted-foreground truncate text-xs" title={skill.description}>
                  {skill.description}
                </p>
              </div>
              <Button variant="ghost" size="sm" disabled={busy} aria-label={`Edit ${skill.name}`} onClick={() => setEditing(skill.id)}>
                <PencilIcon />
              </Button>
              <Button variant="ghost" size="sm" disabled={busy} aria-label={`Delete ${skill.name}`} onClick={() => setDeleting(skill)}>
                <TrashIcon />
              </Button>
              <div className="flex w-12 items-center justify-end">
                {toggling.has(skill.id) ? (
                  <Loader2Icon className="text-muted-foreground size-4 animate-spin" aria-label="Saving" />
                ) : (
                  <Switch
                    checked={skill.enabled}
                    aria-label={`${skill.enabled ? "Turn off" : "Turn on"} ${skill.name}`}
                    onCheckedChange={(next) => void toggle(skill, next)}
                  />
                )}
              </div>
            </div>
          ))}
          <p className="text-muted-foreground px-4 py-2.5 text-xs">
            {enabledCount} of {skills.length} enabled{limit !== null ? ` · up to ${limit} skills` : ""}
          </p>
        </>
      )}
      {(error || done) && (
        <div className="px-4 pb-3">
          <Outcome error={error} done={done} />
        </div>
      )}
    </SettingsSection>
  )
}
