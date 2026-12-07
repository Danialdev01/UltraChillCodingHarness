"use client"

import * as React from "react"
import { BuildingIcon, CheckIcon, CopyIcon, GlobeIcon, LinkIcon, PlusIcon, Share2Icon, UsersRoundIcon, XIcon } from "lucide-react"

import {
  FIELD,
  FormDialog,
  FormDialogFooter,
  FormField,
  HELPER,
  SECONDARY_BUTTON,
  Segmented,
} from "@/components/form-dialog"
import type { ProjectTarget } from "@/lib/project-target"
import {
  createShare,
  shareUrl,
  updateShare,
  type FileShare,
  type ShareAccess,
  type ShareAudience,
  type ShareRecipient,
} from "@/lib/shares-api"
import { TransitionLink } from "@/lib/view-transitions"
import { cn } from "@/lib/utils"

const AUDIENCES = [
  { value: "public", label: "Anyone with the link" },
  { value: "members", label: "Workspace members" },
  { value: "users", label: "Specific people" },
] as const satisfies readonly { value: ShareAudience; label: string }[]

const ACCESS = [
  { value: "view", label: "Can view" },
  { value: "edit", label: "Can edit" },
] as const satisfies readonly { value: ShareAccess; label: string }[]

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * Who a link to some of the project's files is for.
 *
 * Opened from a file's menu in the tree, it makes the link and then shows
 * it to copy. Opened from Workspace Settings → Sharing with `edit`, it
 * changes who an existing link is for; the link itself stays the same.
 */
export function ShareFilesDialog({
  paths,
  folder = false,
  create,
  edit,
  manageHref,
  onClose,
  onSaved,
}: {
  paths: readonly string[]
  /** `paths` is one folder: the link opens every file in it, as it is when visited. */
  folder?: boolean
  /** Making a new link to `paths` in this project. */
  create?: { target: ProjectTarget }
  /** Changing an existing link. */
  edit?: { workspaceId: string; share: FileShare }
  /** Workspace Settings → Sharing, shown once a link is made. */
  manageHref?: string
  onClose: () => void
  onSaved?: (share: FileShare) => void
}) {
  const initial = edit?.share
  const [audience, setAudience] = React.useState<ShareAudience>(initial?.audience ?? "public")
  const [publicAccess, setPublicAccess] = React.useState<ShareAccess>(initial?.publicAccess ?? "view")
  const [recipients, setRecipients] = React.useState<ShareRecipient[]>(initial?.recipients ?? [])
  const [draft, setDraft] = React.useState("")
  const [draftAccess, setDraftAccess] = React.useState<ShareAccess>("view")
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [made, setMade] = React.useState<string | null>(null)

  const draftValid = EMAIL.test(draft.trim())
  const addDraft = () => {
    const email = draft.trim().toLowerCase()
    if (!EMAIL.test(email)) return
    setRecipients((list) => [...list.filter((r) => r.email !== email), { email, access: draftAccess }])
    setDraft("")
  }

  // A typed address not yet added still counts: pressing Share should not drop it.
  const pending = draftValid ? [{ email: draft.trim().toLowerCase(), access: draftAccess }] : []
  const allRecipients = [...recipients.filter((r) => !pending.some((p) => p.email === r.email)), ...pending]
  const ready = audience !== "users" || allRecipients.length > 0

  const title = paths.length === 1 ? `Share ${basename(paths[0]!)}` : `Share ${paths.length} files`

  if (made) {
    return (
      <FormDialog
        open
        onOpenChange={(open) => !open && onClose()}
        icon={LinkIcon}
        title={title}
        description={
          audience === "public"
            ? `Anyone with this link ${publicAccess === "edit" ? "can view and edit" : "can view"} ${folder ? "the folder and every file in it" : paths.length === 1 ? "the file" : "these files"}, without signing in.`
            : audience === "members"
              ? `Only members of this workspace can open it, signed in${publicAccess === "edit" ? ", and they can edit" : ""}. It also shows on the workspace's Shared page.`
              : "Only the people you added can open it. The first time, each sets a password for their address."
        }
        onSubmit={(e) => {
          e.preventDefault()
          onClose()
        }}
        footer={
          <FormDialogFooter
            hint={
              manageHref && (
                <TransitionLink href={manageHref} className="underline underline-offset-2" onClick={onClose}>
                  Manage share links
                </TransitionLink>
              )
            }
          >
            Done
          </FormDialogFooter>
        }
      >
        <CopyField url={made} />
      </FormDialog>
    )
  }

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      busy={busy}
      icon={Share2Icon}
      title={edit ? `Who can open this link` : title}
      description={
        paths.length === 1 ? paths[0] : `${paths.slice(0, 3).join(", ")}${paths.length > 3 ? `, and ${paths.length - 3} more` : ""}`
      }
      onSubmit={async (e) => {
        e.preventDefault()
        if (!ready || busy) return
        setBusy(true)
        setError(null)
        const input = { audience, publicAccess, recipients: audience === "users" ? allRecipients : [] }
        try {
          if (edit) {
            const share = await updateShare(edit.workspaceId, edit.share.id, input)
            onSaved?.(share)
            onClose()
          } else if (create) {
            const { token, share } = await createShare(create.target, paths, input)
            setRecipients(input.recipients)
            setDraft("")
            onSaved?.(share)
            setMade(shareUrl(token))
          }
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err))
        } finally {
          setBusy(false)
        }
      }}
      footer={
        <FormDialogFooter busy={busy} disabled={!ready} hint={error && <span role="alert" className="text-destructive">{error}</span>}>
          {edit ? "Save" : "Create link"}
        </FormDialogFooter>
      }
    >
      <div className="flex flex-col gap-4">
        <FormField label="Who can open it" labelId="share-audience">
          <Segmented options={AUDIENCES} value={audience} onChange={setAudience} labelledBy="share-audience" />
        </FormField>

        {audience === "public" ? (
          <FormField
            label="What they can do"
            labelId="share-public-access"
            helper={
              <span className="flex items-center gap-1.5">
                <GlobeIcon className="size-3 shrink-0" />
                No sign-in: whoever has the link {publicAccess === "edit"
                  ? folder ? "can change the files in it" : "can change the file"
                  : "can read and download it"}.
              </span>
            }
          >
            <Segmented options={ACCESS} value={publicAccess} onChange={setPublicAccess} labelledBy="share-public-access" />
          </FormField>
        ) : audience === "members" ? (
          <FormField
            label="What they can do"
            labelId="share-members-access"
            helper={
              <span className="flex items-center gap-1.5">
                <BuildingIcon className="size-3 shrink-0" />
                Members sign in with their own account; anyone else is turned away. Listed on the workspace&apos;s Shared page.
              </span>
            }
          >
            <Segmented options={ACCESS} value={publicAccess} onChange={setPublicAccess} labelledBy="share-members-access" />
          </FormField>
        ) : (
          <FormField
            label="People"
            htmlFor="share-email"
            helper={
              <span className="flex items-center gap-1.5">
                <UsersRoundIcon className="size-3 shrink-0" />
                Each signs in with their address; the first time, they set a password.
              </span>
            }
          >
            <div className="flex gap-2">
              <input
                id="share-email"
                type="email"
                autoComplete="off"
                placeholder="name@example.com"
                className={FIELD}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault()
                    addDraft()
                  }
                }}
              />
              <AccessSelect value={draftAccess} onChange={setDraftAccess} label="Access for the new address" />
              <button type="button" className={SECONDARY_BUTTON} disabled={!draftValid} onClick={addDraft}>
                <PlusIcon /> Add
              </button>
            </div>
            {recipients.length > 0 && (
              <ul className="mt-2 flex flex-col gap-1">
                {recipients.map((r) => (
                  <li key={r.email} className="flex items-center gap-2 text-[12.5px]">
                    <span className="min-w-0 flex-1 truncate">{r.email}</span>
                    <AccessSelect
                      value={r.access}
                      label={`Access for ${r.email}`}
                      onChange={(access) =>
                        setRecipients((list) => list.map((x) => (x.email === r.email ? { ...x, access } : x)))
                      }
                    />
                    <button
                      type="button"
                      aria-label={`Remove ${r.email}`}
                      className="text-muted-foreground hover:text-foreground grid size-7 place-items-center rounded-md"
                      onClick={() => setRecipients((list) => list.filter((x) => x.email !== r.email))}
                    >
                      <XIcon className="size-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </FormField>
        )}
        {edit?.share.token && <CopyField url={shareUrl(edit.share.token)} />}
      </div>
    </FormDialog>
  )
}

function AccessSelect({
  value,
  onChange,
  label,
}: {
  value: ShareAccess
  onChange: (value: ShareAccess) => void
  label: string
}) {
  return (
    <select
      aria-label={label}
      className={cn(FIELD, "w-auto shrink-0")}
      value={value}
      onChange={(e) => onChange(e.target.value as ShareAccess)}
    >
      {ACCESS.map((a) => (
        <option key={a.value} value={a.value}>
          {a.label}
        </option>
      ))}
    </select>
  )
}

/** A link in a read-only field, with a button that copies it. */
export function CopyField({ url }: { url: string }) {
  const [copied, setCopied] = React.useState(false)
  return (
    <div className="flex flex-col gap-1">
      <div className="flex gap-2">
        <input readOnly value={url} className={cn(FIELD, "font-mono text-[11.5px]")} onFocus={(e) => e.currentTarget.select()} />
        <button
          type="button"
          className={SECONDARY_BUTTON}
          onClick={() => {
            void navigator.clipboard.writeText(url).then(() => {
              setCopied(true)
              setTimeout(() => setCopied(false), 2000)
            })
          }}
        >
          {copied ? <CheckIcon /> : <CopyIcon />}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <span className={HELPER}>Anyone you send it to opens it at this address.</span>
    </div>
  )
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1)
}
