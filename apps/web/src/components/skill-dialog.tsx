"use client"

import * as React from "react"
import { FileIcon, FolderIcon } from "lucide-react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  SKILL_BODY_MAX,
  SKILL_DESCRIPTION_MAX,
  SKILL_NAME_MAX,
  SKILL_NAME_PATTERN,
  skillSlug,
  triggerProblem,
  type SkillUsageMode,
} from "@ucch/protocol/plain"

import { ConfirmDialog } from "@/components/confirm-dialog"
import { AuditBadge } from "@/components/skills/skill-badges"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { NativeSelect } from "@/components/ui/native-select"
import { Skeleton } from "@/components/ui/skeleton"
import { FIELD, FormDialog, FormDialogFooter, FormField, TEXTAREA } from "@/components/form-dialog"
import {
  AUDIT_POLL_MS,
  approveSkill,
  auditSkill,
  createSkill,
  fetchSkill,
  updateSkill,
  type Skill,
} from "@/lib/skills-api"
import { qk } from "@/lib/query-keys"
import { formatBytes } from "@/lib/stats-format"
import { cn } from "@/lib/utils"

/**
 * A skill written by hand, or an existing one's edit (`skillId`): the name
 * the AI calls it by, the line that says when to use it, the person's
 * trigger word and how it is used, and the instructions. An existing one
 * also shows its files and what the audit found.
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
    // The chat may have changed the folder since it was last read here.
    staleTime: 0,
    refetchInterval: (query) => (query.state.data?.auditStatus === "pending" ? AUDIT_POLL_MS : false),
  })
  const [name, setName] = React.useState("")
  const [description, setDescription] = React.useState("")
  const [body, setBody] = React.useState("")
  const [trigger, setTrigger] = React.useState("")
  const [usageMode, setUsageMode] = React.useState<SkillUsageMode | "default">("default")
  /** The skill whose fields are filled: a poll must not overwrite what is being typed. */
  const [filled, setFilled] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [pending, setPending] = React.useState(false)

  // A fresh form each time it opens; an edit fills in once its skill arrives.
  React.useEffect(() => {
    if (!open) {
      setFilled(null)
      return
    }
    setError(null)
    if (!editing) {
      setName("")
      setDescription("")
      setBody("")
      setTrigger("")
      setUsageMode("default")
    }
  }, [open, editing])
  React.useEffect(() => {
    if (!open || !existing.data || existing.isFetching || filled === existing.data.id) return
    setFilled(existing.data.id)
    setName(existing.data.name)
    setDescription(existing.data.description)
    setBody(existing.data.body)
    setTrigger(existing.data.trigger ?? "")
    setUsageMode(existing.data.usageMode ?? "default")
  }, [open, existing.data, existing.isFetching, filled])

  const loading = editing && filled !== skillId && !existing.error
  const nameOk = SKILL_NAME_PATTERN.test(name)
  const triggerError = trigger ? triggerProblem(trigger) : null
  const ready = nameOk && !triggerError && description.trim().length > 0 && body.trim().length > 0 && !loading

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!ready || pending) return
    setPending(true)
    setError(null)
    try {
      const fields = {
        name,
        description: description.trim(),
        body: body.trim(),
        trigger: trigger || null,
        usageMode: usageMode === "default" ? null : usageMode,
      }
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
      icon={FolderIcon}
      title={editing ? "Edit skill" : "New skill"}
      description="The AI sees each usable skill's name and description in every session, and loads the rest only when a task calls for it."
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
        <div className="grid gap-4 sm:grid-cols-2">
          <FormField
            label="Trigger word"
            htmlFor="skill-trigger"
            helper="Optional. Typing it in a message, or /word, asks for this skill."
            error={triggerError}
          >
            <input
              id="skill-trigger"
              className={cn(FIELD, "font-mono")}
              value={trigger}
              onChange={(e) => setTrigger(e.target.value.toLowerCase().replace(/\s+/g, "-"))}
              placeholder="brief"
              maxLength={32}
              disabled={pending}
            />
          </FormField>
          <FormField label="Use" htmlFor="skill-usage" helper="Default is set under Settings, Preferences.">
            <NativeSelect
              id="skill-usage"
              value={usageMode}
              onChange={(value) => setUsageMode(value as SkillUsageMode | "default")}
              disabled={pending}
            >
              <option value="default">Follow default</option>
              <option value="auto">Auto</option>
              <option value="permission">Permission</option>
            </NativeSelect>
          </FormField>
        </div>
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
        {existing.data && editing && <SkillAudit skill={existing.data} />}
      </div>
      )}
    </FormDialog>
  )
}

/**
 * The folder's files and what the audit found. Approving and auditing again
 * act at once, apart from Save: they speak of the folder as it was last
 * saved, not of what is being typed above.
 */
function SkillAudit({ skill }: { skill: Skill }) {
  const client = useQueryClient()
  const [confirming, setConfirming] = React.useState(false)
  const [running, setRunning] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const refresh = () => client.invalidateQueries({ queryKey: qk.skills.all })

  async function again() {
    setRunning(true)
    setError(null)
    try {
      await auditSkill(skill.id)
      await refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setRunning(false)
    }
  }

  return (
    <>
      <section aria-label="Files" className="flex flex-col gap-1">
        <h3 className="text-xs font-medium">Files</h3>
        <ul className="flex max-h-40 flex-col gap-1 overflow-auto rounded-lg border p-2">
          {skill.files.map((file) => (
            <li key={file.path} className="flex min-w-0 items-center gap-2 text-xs">
              <FileIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden />
              <span className="min-w-0 flex-1 truncate font-mono">{file.path}</span>
              <span className="text-muted-foreground shrink-0 tabular-nums">
                {file.binary ? "binary · " : ""}
                {formatBytes(file.size)}
              </span>
            </li>
          ))}
        </ul>
      </section>

      <section aria-label="Audit" className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-xs font-medium">Audit</h3>
          <AuditBadge status={skill.auditStatus} />
          <span className="ml-auto flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={running || skill.auditStatus === "pending"}
              onClick={() => void again()}
            >
              Run audit again
            </Button>
            {skill.auditStatus === "flagged" && (
              <Button type="button" variant="outline" size="sm" disabled={running} onClick={() => setConfirming(true)}>
                Approve anyway
              </Button>
            )}
          </span>
        </div>
        {skill.findings.length > 0 ? (
          <ul className="flex max-h-56 flex-col divide-y overflow-auto rounded-lg border">
            {skill.findings.map((finding, i) => (
              <li key={i} className="flex min-w-0 flex-col gap-1 p-2 text-xs">
                <div className="flex min-w-0 items-center gap-2">
                  <Badge tone={finding.severity === "high" ? "danger" : finding.severity === "medium" ? "warning" : "neutral"}>
                    {finding.severity}
                  </Badge>
                  <span className="text-muted-foreground min-w-0 font-mono wrap-anywhere">
                    {finding.file}
                    {finding.line !== null && `:${finding.line}`}
                  </span>
                </div>
                <p className="wrap-anywhere">{finding.message}</p>
              </li>
            ))}
          </ul>
        ) : (
          skill.auditStatus !== "pending" && <p className="text-muted-foreground text-xs">No findings.</p>
        )}
        {error && (
          <p role="alert" className="text-destructive text-xs">
            {error}
          </p>
        )}
      </section>

      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={`Approve ${skill.name} anyway?`}
        description="Sessions will be able to use it despite the findings. A later change to the folder is checked again."
        confirmLabel="Approve"
        onConfirm={async () => {
          try {
            await approveSkill(skill.id, skill.contentHash)
          } finally {
            // Refused because it changed: show what it holds now.
            await refresh()
          }
        }}
      />
    </>
  )
}
