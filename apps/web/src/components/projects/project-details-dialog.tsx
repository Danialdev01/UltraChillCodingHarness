"use client"

import * as React from "react"
import { PencilIcon } from "lucide-react"
import { PROJECT_CARD_LIMITS, isCardLink, type ProjectCard } from "@ucch/protocol/plain"

import { FIELD, FormDialog, FormDialogFooter, FormField, TEXTAREA } from "@/components/form-dialog"
import { updateProjectCard } from "@/lib/projects-api"

/** What a project's card says: whose it is, what it is, what it is working towards, and a link. */
export function ProjectDetailsDialog({
  card,
  types,
  onClose,
  onSaved,
}: {
  card: ProjectCard
  /** Types in use, offered while typing. */
  types: readonly string[]
  onClose: () => void
  onSaved: () => void
}) {
  const [type, setType] = React.useState(card.type ?? "")
  const [description, setDescription] = React.useState(card.description)
  const [goal, setGoal] = React.useState(card.goal)
  const [label, setLabel] = React.useState(card.link?.label ?? "")
  const [url, setUrl] = React.useState(card.link?.url ?? "")
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const typed = url.trim()
  // "example.com" means the site, as it does in an address bar.
  const address = typed && !/^[a-z][a-z0-9+.-]*:/i.test(typed) ? `https://${typed}` : typed
  const linkProblem = address && !isCardLink(address) ? "Use a link that starts with http:// or https://." : null

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending || linkProblem) return
    setPending(true)
    setError(null)
    try {
      await updateProjectCard(card.hash, {
        type: type.trim() || null,
        description: description.trim(),
        goal: goal.trim(),
        link: address ? { label: label.trim(), url: address } : null,
      })
      onSaved()
      onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save it.")
      setPending(false)
    }
  }

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      busy={pending}
      icon={PencilIcon}
      title={card.name}
      description="What its card shows on the Projects page."
      onSubmit={submit}
      footer={
        <FormDialogFooter busy={pending} disabled={Boolean(linkProblem)}>
          {pending ? "Saving…" : "Save"}
        </FormDialogFooter>
      }
    >
      <FormField label="Type" htmlFor="project-type" helper="Personal, or the client or company it is for.">
        <input id="project-type" className={FIELD} list="project-types" value={type} onChange={(e) => setType(e.target.value)} maxLength={PROJECT_CARD_LIMITS.type} placeholder="Personal" disabled={pending} />
        <datalist id="project-types">
          {[...new Set(["Personal", ...types])].map((name) => (
            <option key={name} value={name} />
          ))}
        </datalist>
      </FormField>
      <FormField label="Description" htmlFor="project-description">
        <textarea id="project-description" className={TEXTAREA} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={PROJECT_CARD_LIMITS.description} disabled={pending} />
      </FormField>
      <FormField label="Current goal" htmlFor="project-goal">
        <input id="project-goal" className={FIELD} value={goal} onChange={(e) => setGoal(e.target.value)} maxLength={PROJECT_CARD_LIMITS.goal} disabled={pending} />
      </FormField>
      <div className="grid gap-3 sm:grid-cols-[1fr_2fr]">
        <FormField label="Link name" htmlFor="project-link-label">
          <input id="project-link-label" className={FIELD} value={label} onChange={(e) => setLabel(e.target.value)} maxLength={PROJECT_CARD_LIMITS.linkLabel} disabled={pending} />
        </FormField>
        <FormField label="Link" htmlFor="project-link-url" error={linkProblem ?? error}>
          <input id="project-link-url" className={FIELD} inputMode="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://" disabled={pending} />
        </FormField>
      </div>
    </FormDialog>
  )
}
