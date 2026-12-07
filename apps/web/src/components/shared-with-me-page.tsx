"use client"

import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { ArrowLeftIcon, BuildingIcon, FileIcon, GlobeIcon, LinkIcon, UsersRoundIcon } from "lucide-react"

import { FileTypeIcon } from "@/components/file-type-icon"
import { SharedDrive, sharedKindOf } from "@/components/shared-drive"
import { Button } from "@/components/ui/button"
import { Segmented } from "@/components/ui/segmented"
import { listSharedWithMe, openShare, sharedRawUrl, type FileShare, type SharedView } from "@/lib/shares-api"
import { useMe } from "@/lib/workspace-context"
import { cn } from "@/lib/utils"

type Filter = "all" | "members" | "people" | "mine"

const AUDIENCE_LABEL: Record<FileShare["audience"], string> = {
  members: "Workspace members",
  users: "Specific people",
  public: "Anyone with the link",
}

/**
 * The workspace's Shared section: every share a member can open here, as a
 * grid of cards like a drive's "Shared with me" -- members-only links, links
 * naming you, and the ones you made. One opened becomes a drive of its own
 * files (`SharedDrive`), web pages and outputs previewed in place.
 */
export function SharedWithMePage({ workspaceId }: { workspaceId: string }) {
  const me = useMe()
  const { data, error, isPending } = useQuery({
    queryKey: ["shared-with-me", workspaceId],
    queryFn: () => listSharedWithMe(workspaceId),
  })
  const [filter, setFilter] = React.useState<Filter>("all")
  const [opened, setOpened] = React.useState<FileShare | null>(null)

  if (opened?.token) {
    return <OpenedShare share={opened} token={opened.token} onBack={() => setOpened(null)} />
  }
  if (isPending) return <SharedGridSkeleton />
  if (error) {
    return <p className="text-destructive p-6 text-sm">{error instanceof Error ? error.message : String(error)}</p>
  }

  const mine = (share: FileShare) => !!me && share.createdBy?.id === me.userId
  const shown = data.filter((share) =>
    filter === "members"
      ? share.audience === "members"
      : filter === "people"
        ? share.audience === "users" && !mine(share)
        : filter === "mine"
          ? mine(share)
          : true,
  )

  return (
    <div className="flex flex-1 flex-col gap-4 p-4">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-base font-semibold">Shared</h1>
        <Segmented
          aria-label="Show"
          value={filter}
          onChange={setFilter}
          options={[
            { value: "all", label: "All" },
            { value: "members", label: "Members" },
            { value: "people", label: "Shared with me" },
            { value: "mine", label: "By me" },
          ]}
        />
      </div>

      {shown.length === 0 ? (
        <div className="text-muted-foreground flex flex-col items-center gap-2 py-16 text-center text-sm">
          <FileIcon className="size-6" />
          <p>Nothing shared here yet.</p>
          <p className="max-w-sm text-xs">
            Share a file or folder from a project&apos;s file tree and pick <strong>Workspace members</strong> to put it
            here for everyone in the workspace.
          </p>
        </div>
      ) : (
        <ul className="grid grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-3">
          {shown.map((share) => (
            <li key={share.id}>
              <ShareCard share={share} onOpen={() => setOpened(share)} />
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function ShareCard({ share, onOpen }: { share: FileShare; onOpen: () => void }) {
  const first = share.paths[0]!
  const title = share.paths.length === 1 ? first.slice(first.lastIndexOf("/") + 1) : `${first.split("/")[0]} and ${share.paths.length - 1} more`
  const Icon = share.audience === "members" ? BuildingIcon : share.audience === "public" ? GlobeIcon : UsersRoundIcon
  const access = share.audience === "users" ? null : share.publicAccess === "edit" ? "can edit" : "can view"
  const image = share.token && sharedKindOf(first) === "image" ? sharedRawUrl(share.token, first) : null

  return (
    <button
      type="button"
      onClick={onOpen}
      disabled={!share.token}
      title={share.token ? share.paths.join("\n") : "This link can no longer be opened here (the server has no SECRET_KEY)."}
      className="bg-card hover:bg-muted/60 focus-visible:ring-ring flex w-full flex-col overflow-hidden rounded-lg border text-left outline-none focus-visible:ring-2 disabled:opacity-60"
    >
      <div className="bg-muted/50 relative grid aspect-[16/9] w-full place-items-center overflow-hidden border-b">
        {image ? (
          // eslint-disable-next-line @next/next/no-img-element -- a same-origin API stream, not a static asset
          <img src={image} alt="" loading="lazy" className="size-full object-cover" />
        ) : (
          <FileTypeIcon name={first} kind={share.paths.length === 1 ? "file" : "folder"} className="size-10" />
        )}
        <span className="bg-popover/90 text-muted-foreground absolute top-2 left-2 flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-2xs backdrop-blur">
          <Icon className="size-3" />
          {AUDIENCE_LABEL[share.audience]}
        </span>
      </div>
      <div className="grid min-w-0 gap-0.5 px-3 py-2 leading-tight">
        <span className="truncate text-sm font-medium">{title}</span>
        <span className="text-muted-foreground truncate text-xs">
          {share.projectName}
          {access ? ` · ${access}` : ""}
        </span>
        <span className="text-muted-foreground truncate text-2xs">
          {share.createdBy ? `${share.createdBy.name} · ` : ""}
          {new Date(share.createdAt).toLocaleDateString()}
        </span>
      </div>
    </button>
  )
}

/** One share opened as a drive, with a way back to the list. */
function OpenedShare({ share, token, onBack }: { share: FileShare; token: string; onBack: () => void }) {
  const [state, setState] = React.useState<{ view: SharedView } | { error: string } | null>(null)
  React.useEffect(() => {
    let live = true
    openShare(token).then(
      (view) => live && setState({ view }),
      (err) => live && setState({ error: err instanceof Error ? err.message : String(err) }),
    )
    return () => {
      live = false
    }
  }, [token])

  const back = (
    <Button variant="ghost" size="icon-sm" onClick={onBack} aria-label="Back to shared files">
      <ArrowLeftIcon />
    </Button>
  )
  if (state && "view" in state) return <SharedDrive token={token} view={state.view} toolbar={back} />
  return (
    <div className="flex flex-1 flex-col">
      <div className="flex h-12 items-center gap-3 border-b px-4">
        {back}
        <span className="truncate text-sm font-medium">{share.projectName}</span>
      </div>
      {state && "error" in state ? (
        <p className="text-muted-foreground flex items-center gap-2 p-6 text-sm">
          <LinkIcon className="size-4" />
          {state.error}
        </p>
      ) : (
        <SharedGridSkeleton />
      )}
    </div>
  )
}

export function SharedGridSkeleton({ className }: { className?: string }) {
  return (
    <div className={cn("grid grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-3 p-4", className)} aria-busy="true">
      {Array.from({ length: 8 }, (_, i) => (
        <div key={i} className="bg-muted/50 aspect-[4/3] animate-pulse rounded-lg border" />
      ))}
    </div>
  )
}
