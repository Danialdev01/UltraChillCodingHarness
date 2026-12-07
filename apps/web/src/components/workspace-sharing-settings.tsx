"use client"

import * as React from "react"
import { BuildingIcon, CheckIcon, CopyIcon, FileIcon, GlobeIcon, Loader2Icon, PencilIcon, TrashIcon, UsersRoundIcon } from "lucide-react"

import { ListRowsSkeleton } from "@/components/page-skeletons"
import { useOutcome } from "@/components/settings-outcome"
import { Button } from "@/components/ui/button"
import type { Workspace } from "@/lib/session"
import { SettingsSection } from "@/components/layout/settings-section"
import { ShareFilesDialog } from "@/components/share-files-dialog"
import { listShares, revokeShare, shareUrl, type FileShare } from "@/lib/shares-api"

/**
 * Workspace Settings -> Shared files: the links to project files made from
 * the file tree's Share. Inviting people to the workspace itself is on
 * Members.
 */
export function WorkspaceSharingSettings({ workspace }: { workspace: Workspace }) {
  return <SharedFiles workspace={workspace} />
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
      : share.audience === "members"
        ? `Workspace members · ${share.publicAccess === "edit" ? "can edit" : "can view"}`
        : share.recipients.map((r) => `${r.email} (${r.access === "edit" ? "edit" : "view"})`).join(", ")

  return (
    <li className="flex items-center gap-3 py-2 text-sm first:pt-0 last:pb-0">
      {share.audience === "public" ? (
        <GlobeIcon className="text-muted-foreground size-4 shrink-0" aria-hidden />
      ) : share.audience === "members" ? (
        <BuildingIcon className="text-muted-foreground size-4 shrink-0" aria-hidden />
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
