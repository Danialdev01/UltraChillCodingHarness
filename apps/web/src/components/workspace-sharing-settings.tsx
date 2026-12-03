"use client"

import * as React from "react"
import {
  CheckIcon,
  CopyIcon,
  FileIcon,
  GlobeIcon,
  LinkIcon,
  Loader2Icon,
  PencilIcon,
  Share2Icon,
  TrashIcon,
  UsersRoundIcon,
} from "lucide-react"
import { canAssignRole } from "@ucch/protocol/plain"
import type { AssignableRole } from "@ucch/protocol"

import { ListRowsSkeleton } from "@/components/page-skeletons"
import { Outcome, useOutcome } from "@/components/settings-outcome"
import { ROLE_LABELS } from "@/components/workspace-members-settings"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { NativeSelect } from "@/components/ui/native-select"
import type { Workspace } from "@/lib/session"
import {
  createInvite,
  inviteUrl,
  listInvites,
  revokeInvite,
  type WorkspaceInvite,
} from "@/lib/workspace-api"
import { SettingsSection } from "@/components/layout/settings-section"
import { ShareFilesDialog } from "@/components/share-files-dialog"
import { listShares, revokeShare, shareUrl, type FileShare } from "@/lib/shares-api"

const EXPIRY_DAYS = [1, 7, 30] as const

/**
 * Making the workspace shareable: invite links that let anyone with an
 * account join with a preset role. A link is shown once, when it is made --
 * the server keeps only its hash -- and can be revoked at any time.
 */
export function WorkspaceSharingSettings({ workspace }: { workspace: Workspace }) {
  const manages = workspace.permissions.includes("members.manage")
  const [invites, setInvites] = React.useState<WorkspaceInvite[] | null>(null)
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [fresh, setFresh] = React.useState<string | null>(null)

  const load = React.useCallback(async () => {
    try {
      setInvites(await listInvites(workspace.id))
      setLoadError(null)
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : String(e))
    }
  }, [workspace.id])

  React.useEffect(() => {
    if (manages) void load()
  }, [load, manages])

  if (!manages) {
    return (
      <div className="flex flex-col gap-4">
        <SettingsSection icon={Share2Icon} title="Sharing" description={<>{workspace.shared
              ? `${workspace.ownerName} shared this workspace with you as ${ROLE_LABELS[workspace.role].toLowerCase()}. Only an owner or admin can invite others.`
              : "Only an owner or admin can invite others."}</>} />
        <SharedFiles workspace={workspace} />
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-4">
      <CreateInvite
        workspace={workspace}
        onCreated={async (token) => {
          setFresh(inviteUrl(token))
          await load()
        }}
      />

      {fresh && <FreshLink url={fresh} />}

      <SettingsSection icon={LinkIcon} title="Active invite links" bare>{loadError && <p className="text-destructive mt-4 text-sm">{loadError}</p>}
        {!invites && !loadError && <ListRowsSkeleton rows={2} className="mt-4 flex flex-col gap-2" />}
        {invites && invites.filter((invite) => invite.email === null).length === 0 && (
          <p className="text-muted-foreground mt-2 text-sm">No links are active.</p>
        )}
        {invites && invites.some((invite) => invite.email === null) && (
          <ul className="mt-4 flex flex-col divide-y">
            {invites.filter((invite) => invite.email === null).map((invite) => (
              <InviteRow key={invite.id} workspaceId={workspace.id} invite={invite} onRevoked={load} />
            ))}
          </ul>
        )}
      </SettingsSection>

      <SharedFiles workspace={workspace} />
    </div>
  )
}

/**
 * Links to project files made from the file tree's Share: who each is for,
 * the link to copy again, and changing or revoking it. A manager sees every
 * link in the workspace; anyone else, the links they made.
 */
function SharedFiles({ workspace }: { workspace: Workspace }) {
  const manages = workspace.permissions.includes("members.manage")
  const [shares, setShares] = React.useState<FileShare[] | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [editing, setEditing] = React.useState<FileShare | null>(null)

  const load = React.useCallback(async () => {
    try {
      setShares(await listShares(workspace.id))
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [workspace.id])

  React.useEffect(() => {
    void load()
  }, [load])

  return (
    <SettingsSection
      icon={FileIcon}
      title="Shared files"
      description={
        <>
          Links to project files, made from a file&apos;s menu in the file tree.{" "}
          {manages ? "Every link in this workspace is listed." : "The links you made are listed."}
        </>
      }
      bare
    >
      {error && <p className="text-destructive mt-4 text-sm">{error}</p>}
      {!shares && !error && <ListRowsSkeleton rows={2} className="mt-4 flex flex-col gap-2" />}
      {shares && shares.length === 0 && <p className="text-muted-foreground mt-2 text-sm">No files are shared.</p>}
      {shares && shares.length > 0 && (
        <ul className="mt-4 flex flex-col divide-y">
          {shares.map((share) => (
            <ShareRow
              key={share.id}
              workspaceId={workspace.id}
              share={share}
              onEdit={() => setEditing(share)}
              onRevoked={load}
            />
          ))}
        </ul>
      )}
      {editing && (
        <ShareFilesDialog
          paths={editing.paths}
          edit={{ workspaceId: workspace.id, share: editing }}
          onClose={() => setEditing(null)}
          onSaved={() => void load()}
        />
      )}
    </SettingsSection>
  )
}

function ShareRow({
  workspaceId,
  share,
  onEdit,
  onRevoked,
}: {
  workspaceId: string
  share: FileShare
  onEdit: () => void
  onRevoked: () => Promise<void>
}) {
  const { busy, error, run } = useOutcome()
  const [copied, setCopied] = React.useState(false)
  const files =
    share.paths.length === 1 ? share.paths[0]! : `${share.paths[0]} and ${share.paths.length - 1} more`
  const who =
    share.audience === "public"
      ? `Anyone with the link · ${share.publicAccess === "edit" ? "can edit" : "can view"}`
      : share.recipients.map((r) => `${r.email} (${r.access === "edit" ? "edit" : "view"})`).join(", ")

  return (
    <li className="flex items-center gap-3 py-2 text-sm first:pt-0 last:pb-0">
      {share.audience === "public" ? (
        <GlobeIcon className="text-muted-foreground size-4 shrink-0" aria-hidden />
      ) : (
        <UsersRoundIcon className="text-muted-foreground size-4 shrink-0" aria-hidden />
      )}
      <div className="grid min-w-0 flex-1 leading-tight">
        <span className="truncate" title={share.paths.join("\n")}>
          {files}
        </span>
        <span className="text-muted-foreground truncate text-xs" title={who}>
          {share.projectName} · {who}
        </span>
        <span className="text-muted-foreground text-xs">
          {share.createdBy ? `By ${share.createdBy.name} · ` : ""}
          {new Date(share.createdAt).toLocaleDateString()}
        </span>
        {error && <span className="text-destructive text-xs">{error}</span>}
      </div>
      {share.token && (
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            void navigator.clipboard.writeText(shareUrl(share.token!)).then(() => {
              setCopied(true)
              setTimeout(() => setCopied(false), 2000)
            })
          }}
        >
          {copied ? <CheckIcon /> : <CopyIcon />}
          {copied ? "Copied" : "Copy link"}
        </Button>
      )}
      <Button variant="outline" size="sm" onClick={onEdit}>
        <PencilIcon />
        Edit
      </Button>
      <Button
        variant="outline"
        size="sm"
        disabled={busy}
        onClick={() =>
          void run(async () => {
            await revokeShare(workspaceId, share.id)
            await onRevoked()
            return "Revoked."
          })
        }
      >
        {busy ? <Loader2Icon className="animate-spin" /> : <TrashIcon />}
        Revoke
      </Button>
    </li>
  )
}

function CreateInvite({
  workspace,
  onCreated,
}: {
  workspace: Workspace
  onCreated: (token: string) => Promise<void>
}) {
  const actor = { role: workspace.role, canCreateProject: null, canCreateSession: null }
  const roles = (["admin", "member", "viewer"] as const).filter((r) => canAssignRole(actor, r))
  const [role, setRole] = React.useState<AssignableRole>("member")
  const [days, setDays] = React.useState<number>(7)
  const [maxUses, setMaxUses] = React.useState("")
  const { busy, error, done, run } = useOutcome()

  return (
    <SettingsSection icon={Share2Icon} title={<>Share {workspace.name}</>} description={<>Anyone who opens the link while signed in joins with the role you pick. Copy it now: it is
        only shown once.</>} bare>
      <form
        className="mt-4 grid max-w-xl gap-3 sm:grid-cols-3 sm:items-end"
        onSubmit={(e) => {
          e.preventDefault()
          void run(async () => {
            const uses = maxUses.trim() ? Number.parseInt(maxUses, 10) : null
            const { token } = await createInvite(workspace.id, {
              role,
              expiresInDays: days,
              maxUses: uses && uses > 0 ? uses : null,
            })
            await onCreated(token)
            return "Link created."
          })
        }}
      >
        <div className="grid gap-1.5">
          <Label htmlFor="invite-role">Role</Label>
          <NativeSelect id="invite-role" value={role} onChange={(v) => setRole(v as AssignableRole)}>
            {roles.map((r) => (
              <option key={r} value={r}>
                {ROLE_LABELS[r]}
              </option>
            ))}
          </NativeSelect>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="invite-expiry">Expires after</Label>
          <NativeSelect id="invite-expiry" value={String(days)} onChange={(v) => setDays(Number(v))}>
            {EXPIRY_DAYS.map((d) => (
              <option key={d} value={d}>
                {d === 1 ? "1 day" : `${d} days`}
              </option>
            ))}
          </NativeSelect>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="invite-uses">Max uses</Label>
          <Input
            id="invite-uses"
            inputMode="numeric"
            placeholder="Unlimited"
            value={maxUses}
            onChange={(e) => setMaxUses(e.target.value.replace(/\D/g, ""))}
          />
        </div>
        <Button type="submit" disabled={busy} className="sm:col-span-3 sm:justify-self-start">
          {busy && <Loader2Icon className="animate-spin" />}
          Create invite link
        </Button>
      </form>
      <Outcome error={error} done={done} />
    </SettingsSection>
  )
}

function FreshLink({ url }: { url: string }) {
  const [copied, setCopied] = React.useState(false)
  return (
    <section className="border-ucch-active/40 bg-card rounded-lg border p-4">
      <h2 className="text-sm font-medium">Your new invite link</h2>
      <div className="mt-3 flex max-w-xl gap-2">
        <Input readOnly value={url} className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
        <Button
          variant="outline"
          onClick={() => {
            void navigator.clipboard.writeText(url).then(() => {
              setCopied(true)
              setTimeout(() => setCopied(false), 2000)
            })
          }}
        >
          {copied ? <CheckIcon /> : <CopyIcon />}
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
    </section>
  )
}

function InviteRow({
  workspaceId,
  invite,
  onRevoked,
}: {
  workspaceId: string
  invite: WorkspaceInvite
  onRevoked: () => Promise<void>
}) {
  const { busy, error, run } = useOutcome()
  return (
    <li className="flex items-center gap-3 py-2 first:pt-0 last:pb-0 text-sm">
      <div className="grid min-w-0 flex-1 leading-tight">
        <span>{ROLE_LABELS[invite.role]} link</span>
        <span className="text-muted-foreground text-xs">
          Expires {new Date(invite.expiresAt).toLocaleDateString()} · used {invite.uses}
          {invite.maxUses !== null ? ` of ${invite.maxUses}` : ""} time{invite.uses === 1 ? "" : "s"}
        </span>
        {error && <span className="text-destructive text-xs">{error}</span>}
      </div>
      <Button
        variant="outline"
        size="sm"
        disabled={busy}
        onClick={() =>
          void run(async () => {
            await revokeInvite(workspaceId, invite.id)
            await onRevoked()
            return "Revoked."
          })
        }
      >
        {busy ? <Loader2Icon className="animate-spin" /> : <TrashIcon />}
        Revoke
      </Button>
    </li>
  )
}
