"use client"

import * as React from "react"
import { SparklesIcon } from "lucide-react"
import { useQuery } from "@tanstack/react-query"
import {
  SKILL_BODY_MAX,
  SKILL_DESCRIPTION_MAX,
  SKILL_NAME_MAX,
  SKILL_NAME_PATTERN,
  skillSlug,
} from "@ucch/protocol/plain"

import { Skeleton } from "@/components/ui/skeleton"
import { FIELD, FormDialog, FormDialogFooter, FormField, TEXTAREA } from "@/components/form-dialog"
import { createSkill, fetchSkill, updateSkill } from "@/lib/skills-api"
import { qk } from "@/lib/query-keys"
import { cn } from "@/lib/utils"

/**
 * New skill, or an existing one's edit (`skillId`). Three fields: the name
 * the AI calls it by, the one line that says when to use it -- the only
 * part every session carries -- and the instructions, which it loads only
 * when it picks the skill.
 */
export function SkillDialog({
  open,
  onOpenChange,
  skillId,
  onSaved,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Null for a new skill. */
  skillId: string | null
  onSaved: (message: string) => void
}) {
  const editing = skillId !== null
  const existing = useQuery({
    queryKey: qk.skills.one(skillId ?? ""),
    queryFn: () => fetchSkill(skillId!),
    enabled: open && editing,
  })
  const [name, setName] = React.useState("")
  const [description, setDescription] = React.useState("")
  const [body, setBody] = React.useState("")
  const [error, setError] = React.useState<string | null>(null)
  const [pending, setPending] = React.useState(false)

  // A fresh form each time it opens; an edit fills in once its skill arrives.
  React.useEffect(() => {
    if (!open) return
    setError(null)
    if (!editing) {
      setName("")
      setDescription("")
      setBody("")
    }
  }, [open, editing])
  React.useEffect(() => {
    if (!open || !existing.data) return
    setName(existing.data.name)
    setDescription(existing.data.description)
    setBody(existing.data.body)
  }, [open, existing.data])

  const loading = editing && !existing.data && !existing.error
  const nameOk = SKILL_NAME_PATTERN.test(name)
  const ready = nameOk && description.trim().length > 0 && body.trim().length > 0 && !loading

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!ready || pending) return
    setPending(true)
    setError(null)
    try {
      const fields = { name, description: description.trim(), body: body.trim() }
      if (skillId) await updateSkill(skillId, fields)
      else await createSkill(fields)
      onSaved(skillId ? `Saved ${name}.` : `Added ${name}.`)
      onOpenChange(false)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setPending(false)
    }
  }

  const loadError = existing.error ? (existing.error instanceof Error ? existing.error.message : String(existing.error)) : null

  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      busy={pending}
      icon={SparklesIcon}
      title={editing ? "Edit skill" : "New skill"}
      description="The AI sees each enabled skill's name and description in every session, and loads the instructions only when a task calls for them."
      onSubmit={submit}
      footer={
        <FormDialogFooter hint={`${body.length.toLocaleString()} / ${SKILL_BODY_MAX.toLocaleString()} characters`} busy={pending} disabled={!ready}>
          {pending ? "Saving…" : editing ? "Save skill" : "Add skill"}
        </FormDialogFooter>
      }
    >
      {loading ? (
        <div className="flex flex-col gap-4" aria-busy>
          <Skeleton className="h-[34px] w-full" />
          <Skeleton className="h-[34px] w-full" />
          <Skeleton className="h-56 w-full" />
        </div>
      ) : (
      <div className="flex flex-col gap-4">
        <FormField
          label="Name"
          htmlFor="skill-name"
          helper="Lower-case letters, digits and hyphens. The AI calls the skill by this name."
          error={name && !nameOk ? "Use lower-case letters, digits and hyphens, starting with a letter or digit." : null}
        >
          <input
            id="skill-name"
            className={cn(FIELD, "font-mono")}
            value={name}
            onChange={(e) => setName(e.target.value.toLowerCase().replace(/\s+/g, "-"))}
            onBlur={() => setName((value) => skillSlug(value))}
            placeholder="commit-messages"
            maxLength={SKILL_NAME_MAX}
            autoFocus={!editing}
            required
            disabled={pending}
          />
        </FormField>
        <FormField
          label="When to use it"
          htmlFor="skill-description"
          helper={`One line the AI reads every session to decide whether this skill fits. ${description.length}/${SKILL_DESCRIPTION_MAX}`}
        >
          <input
            id="skill-description"
            className={FIELD}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Use when writing a git commit message"
            maxLength={SKILL_DESCRIPTION_MAX}
            required
            disabled={pending}
          />
        </FormField>
        <FormField label="Instructions" htmlFor="skill-body" helper="Markdown. Loaded only when the AI uses the skill." error={error ?? loadError}>
          <textarea
            id="skill-body"
            className={cn(TEXTAREA, "min-h-56 font-mono text-[12px]")}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            placeholder={"# Commit messages\n\n- Subject line under 72 characters, imperative mood\n- Explain why, not what"}
            maxLength={SKILL_BODY_MAX}
            required
            disabled={pending}
          />
        </FormField>
      </div>
      )}
    </FormDialog>
  )
}
