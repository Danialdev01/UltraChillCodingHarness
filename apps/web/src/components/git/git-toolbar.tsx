"use client"

import * as React from "react"
import { isSessionBranch } from "@ucch/protocol/plain"
import type { GitBranch, GitBranchList, GitStatus } from "@ucch/protocol"
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  ChevronDownIcon,
  CloudUploadIcon,
  GitBranchIcon,
  GitMergeIcon,
  HistoryIcon,
  Loader2Icon,
  MoreHorizontalIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Switch } from "@/components/ui/switch"
import { relativeTime } from "@/lib/stats-format"
import { cn } from "@/lib/utils"

import { NewBranchForm } from "./new-branch-form"

interface ReviewControls {
  running: boolean
  base: string | null
  onReview(scope: "uncommitted" | "branch"): void
}

/**
 * The strip along the top: which branch, and the one button that talks to
 * the remote.
 *
 * The button reads like GitHub Desktop's: it says what pressing it would do
 * given where the branch stands -- add a remote when there is none, push
 * when it has no upstream, pull when behind, push when ahead, fetch
 * otherwise -- so there is never a question of which of three buttons is
 * the right one.
 *
 * On a phone those two are all there is room for; the rest is in `MoreMenu`.
 */
export function GitToolbar({
  status,
  branches,
  busy,
  onCheckout,
  onCreateBranch,
  onFetch,
  onPull,
  onPush,
  onAddRemote,
  onMerge,
  review,
  ownFolder = false,
  defaultBranch = null,
}: {
  status: GitStatus
  branches: GitBranchList | null
  busy: string | null
  onCheckout(branch: string, remote: boolean): void
  onCreateBranch(name: string): void
  onFetch(unshallow?: boolean): void
  onPull(): void
  onPush(): void
  onAddRemote(): void
  /** Merges another branch into the current one; squashed into one commit when asked. */
  onMerge?(branch: string, squash: boolean): void
  /** OMP's code review (OM7.8): of the working tree, or of the branch since `base`. */
  review?: ReviewControls
  /** The view is of a session's own folder, so switching moves only that session. */
  ownFolder?: boolean
  /** The project's default (production) branch, from its settings. */
  defaultBranch?: string | null
}) {
  const sync = syncAction(status)
  return (
    <div className="flex items-stretch gap-px border-b bg-muted/40">
      <BranchMenu
        status={status}
        branches={branches}
        disabled={busy !== null}
        ownFolder={ownFolder}
        defaultBranch={defaultBranch}
        onCheckout={onCheckout}
        onCreate={onCreateBranch}
      />
      <div className="bg-border w-px" />
      <ToolbarButton
        icon={busy === sync.busyLabel ? <Loader2Icon className="animate-spin" /> : sync.icon}
        title={sync.title}
        subtitle={sync.subtitle(status)}
        disabled={busy !== null || sync.disabled}
        onClick={() => {
          if (sync.kind === "push") onPush()
          else if (sync.kind === "pull") onPull()
          else if (sync.kind === "add-remote") onAddRemote()
          else onFetch()
        }}
        trailing={
          <>
            {status.behind > 0 && (
              <Count icon={<ArrowDownIcon className="size-3" />} n={status.behind} />
            )}
            {status.ahead > 0 && <Count icon={<ArrowUpIcon className="size-3" />} n={status.ahead} />}
          </>
        }
      />
      {onMerge && (
        <div className="contents max-md:hidden">
          <div className="bg-border w-px" />
          <MergeMenu status={status} branches={branches} busy={busy} defaultBranch={defaultBranch} onMerge={onMerge} />
        </div>
      )}
      {review && (
        <div className="contents max-md:hidden">
          <div className="bg-border w-px" />
          <ReviewMenu status={status} review={review} />
        </div>
      )}
      {status.isShallow && status.hasRemote && (
        <div className="contents max-md:hidden">
          <div className="bg-border w-px" />
          <ToolbarButton
            icon={busy === "Fetch full history" ? <Loader2Icon className="animate-spin" /> : <HistoryIcon />}
            title="Fetch full history"
            subtitle="This clone is shallow"
            disabled={busy !== null}
            onClick={() => onFetch(true)}
          />
        </div>
      )}
      <MoreMenu
        status={status}
        branches={branches}
        busy={busy}
        defaultBranch={defaultBranch}
        review={review}
        onMerge={onMerge}
        onFetchAll={status.isShallow && status.hasRemote ? () => onFetch(true) : undefined}
      />
    </div>
  )
}

/** What to review: the uncommitted changes, or the branch since it left its base. */
function ReviewMenu({ status, review }: { status: GitStatus; review: ReviewControls }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <ToolbarButton
            data-testid="review-menu"
            icon={review.running ? <Loader2Icon className="animate-spin" /> : <ShieldCheckIcon />}
            title={review.running ? "Reviewing…" : "Review"}
            subtitle="OMP's reviewer reads the diff"
            disabled={review.running || status.unborn}
            trailing={<ChevronDownIcon className="text-muted-foreground size-3.5" />}
          />
        }
      />
      <DropdownMenuContent align="start" className="w-64">
        <ReviewItems status={status} review={review} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** The two reviews to pick from, in the toolbar's own menu and in the phone's. */
function ReviewItems({ status, review }: { status: GitStatus; review: ReviewControls }) {
  const onBase = !!review.base && status.branch === review.base
  const blocked = review.running || status.unborn
  return (
    <>
      <DropdownMenuItem disabled={blocked || status.files.length === 0} onClick={() => review.onReview("uncommitted")}>
        <div className="grid leading-tight">
          <span>Review changes</span>
          <span className="text-muted-foreground text-xs">
            {status.files.length === 0 ? "Nothing uncommitted" : `${status.files.length} changed ${status.files.length === 1 ? "file" : "files"}`}
          </span>
        </div>
      </DropdownMenuItem>
      <DropdownMenuItem disabled={blocked || !review.base || onBase} onClick={() => review.onReview("branch")}>
        <div className="grid leading-tight">
          <span>Review branch</span>
          <span className="text-muted-foreground text-xs">
            {!review.base ? "No base branch to compare with" : onBase ? `This is ${review.base} itself` : `Since it left ${review.base}`}
          </span>
        </div>
      </DropdownMenuItem>
    </>
  )
}

/**
 * Merges a branch, local or a remote one, into the one checked out. A conflict lands in the Changes list with the resolver.
 */
function MergeMenu({
  status,
  branches,
  busy,
  defaultBranch,
  onMerge,
}: {
  status: GitStatus
  branches: GitBranchList | null
  busy: string | null
  defaultBranch: string | null
  onMerge(branch: string, squash: boolean): void
}) {
  const [open, setOpen] = React.useState(false)
  const [squash, setSquash] = React.useState(false)
  const blocked = mergeBlocked(status)
  const pick = (name: string) => {
    setOpen(false)
    onMerge(name, squash)
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <ToolbarButton
            data-testid="merge-menu"
            icon={busy === "Merge" ? <Loader2Icon className="animate-spin" /> : <GitMergeIcon />}
            title="Merge"
            subtitle={blocked ?? `Into ${status.branch ?? "this branch"}`}
            disabled={busy !== null || blocked !== null}
            trailing={<ChevronDownIcon className="text-muted-foreground size-3.5" />}
          />
        }
      />
      <PopoverContent side="bottom" align="start" sideOffset={4} className="w-80 p-0">
        <MergePicker current={status.branch} branches={branches} defaultBranch={defaultBranch} squash={squash} onSquashChange={setSquash} onPick={pick} />
      </PopoverContent>
    </Popover>
  )
}

/** Why nothing can be merged into this tree now; null when it can. */
function mergeBlocked(status: GitStatus): string | null {
  if (status.unborn) return "No commits yet"
  if (status.detached) return "Not on a branch"
  if (status.mergeInProgress || status.rebaseInProgress) return "Finish the merge first"
  return null
}

/** The branches that can be merged into the current one, and whether to squash. */
function MergePicker({
  current,
  branches,
  defaultBranch,
  squash,
  onSquashChange,
  onPick,
}: {
  current: string | null
  branches: GitBranchList | null
  defaultBranch: string | null
  squash: boolean
  onSquashChange(squash: boolean): void
  onPick(branch: string): void
}) {
  const local = (branches?.local ?? []).filter((b) => b.name !== current && !isSessionBranch(b.name))
  const remote = (branches?.remote ?? []).filter((b) => !isSessionBranch(b.name, true))
  return (
    <Command>
      <CommandInput placeholder={`Merge a branch into ${current ?? "this branch"}…`} />
      <label className="flex items-center justify-between gap-3 border-b px-3 py-2 text-xs">
        <span className="grid leading-tight">
          <span className="font-medium">Squash</span>
          <span className="text-muted-foreground">One commit instead of the branch's history</span>
        </span>
        <Switch checked={squash} onCheckedChange={onSquashChange} aria-label="Squash the merge" />
      </label>
      <CommandList>
        <CommandEmpty>No branch matches that.</CommandEmpty>
        {local.length > 0 && (
          <CommandGroup heading="Branches">
            {local.map((branch) => (
              <CommandItem key={branch.name} value={branch.name} onSelect={() => onPick(branch.name)}>
                <GitBranchIcon />
                <span className="flex min-w-0 flex-1 items-center gap-1.5">
                  <span className="truncate">{branch.name}</span>
                  {branch.name === defaultBranch && <DefaultBadge />}
                </span>
              </CommandItem>
            ))}
          </CommandGroup>
        )}
        {remote.length > 0 && (
          <>
            <CommandSeparator />
            <CommandGroup heading="Remote branches">
              {remote.map((branch) => (
                <CommandItem key={branch.name} value={branch.name} onSelect={() => onPick(branch.name)}>
                  <CloudUploadIcon />
                  <span className="truncate">{branch.name}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          </>
        )}
      </CommandList>
    </Command>
  )
}

/**
 * On a phone, everything but the branch and the sync button: merging,
 * reviewing, and the rest of a shallow history.
 */
function MoreMenu({
  status,
  branches,
  busy,
  defaultBranch,
  review,
  onMerge,
  onFetchAll,
}: {
  status: GitStatus
  branches: GitBranchList | null
  busy: string | null
  defaultBranch: string | null
  review?: ReviewControls
  onMerge?(branch: string, squash: boolean): void
  /** Fetches the history a shallow clone left out; absent when there is none to fetch. */
  onFetchAll?(): void
}) {
  const [merging, setMerging] = React.useState(false)
  const [squash, setSquash] = React.useState(false)
  const blocked = mergeBlocked(status)
  const working = review?.running || busy === "Merge" || busy === "Fetch full history"
  if (!onMerge && !review && !onFetchAll) return null
  return (
    <>
      <div className="bg-border w-px md:hidden" />
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button variant="ghost" aria-label="More Git actions" className="h-12 w-12 shrink-0 rounded-none md:hidden">
              {working ? <Loader2Icon className="animate-spin" /> : <MoreHorizontalIcon />}
            </Button>
          }
        />
        <DropdownMenuContent align="end" className="w-72">
          {onMerge && (
            <DropdownMenuItem disabled={busy !== null || blocked !== null} onClick={() => setMerging(true)}>
              <div className="grid min-w-0 leading-tight">
                <span>Merge a branch…</span>
                <span className="text-muted-foreground truncate text-xs">{blocked ?? `Into ${status.branch ?? "this branch"}`}</span>
              </div>
            </DropdownMenuItem>
          )}
          {review && <ReviewItems status={status} review={review} />}
          {onFetchAll && (
            <DropdownMenuItem disabled={busy !== null} onClick={onFetchAll}>
              <div className="grid leading-tight">
                <span>Fetch full history</span>
                <span className="text-muted-foreground text-xs">This clone is shallow</span>
              </div>
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {onMerge && (
        <Dialog open={merging} onOpenChange={setMerging}>
          <DialogContent className="gap-2 p-2">
            <DialogHeader className="px-2 pt-2">
              <DialogTitle>Merge a branch</DialogTitle>
              <DialogDescription>Into {status.branch ?? "this branch"}</DialogDescription>
            </DialogHeader>
            <MergePicker
              current={status.branch}
              branches={branches}
              defaultBranch={defaultBranch}
              squash={squash}
              onSquashChange={setSquash}
              onPick={(name) => {
                setMerging(false)
                onMerge(name, squash)
              }}
            />
          </DialogContent>
        </Dialog>
      )}
    </>
  )
}

type SyncKind = "fetch" | "pull" | "push" | "add-remote" | "none"

function syncAction(status: GitStatus): {
  kind: SyncKind
  title: string
  busyLabel: string
  icon: React.ReactNode
  disabled: boolean
  subtitle(status: GitStatus): string
} {
  const fetched = (s: GitStatus) => (s.lastFetchedAt ? `Last fetched ${relativeTime(s.lastFetchedAt)}` : "Never fetched")
  if (!status.hasRemote) {
    return { kind: "add-remote", title: "Add remote", busyLabel: "Connect remote", icon: <CloudUploadIcon />, disabled: false, subtitle: () => "Connect a repository to push to" }
  }
  if (status.mergeInProgress || status.rebaseInProgress) {
    return { kind: "none", title: "Resolve conflicts", busyLabel: "", icon: <RefreshCwIcon />, disabled: true, subtitle: () => "Finish the merge first" }
  }
  if (status.detached) {
    return { kind: "fetch", title: "Fetch origin", busyLabel: "Fetch", icon: <RefreshCwIcon />, disabled: false, subtitle: fetched }
  }
  if (!status.upstream && !status.unborn) {
    return { kind: "push", title: "Push origin", busyLabel: "Push", icon: <ArrowUpIcon />, disabled: false, subtitle: () => "Not on origin yet" }
  }
  if (status.behind > 0) {
    return { kind: "pull", title: "Pull origin", busyLabel: "Pull", icon: <ArrowDownIcon />, disabled: false, subtitle: fetched }
  }
  if (status.ahead > 0) {
    return { kind: "push", title: "Push origin", busyLabel: "Push", icon: <ArrowUpIcon />, disabled: false, subtitle: fetched }
  }
  return { kind: "fetch", title: "Fetch origin", busyLabel: "Fetch", icon: <RefreshCwIcon />, disabled: status.unborn, subtitle: fetched }
}

function ToolbarButton({
  icon,
  title,
  subtitle,
  subtitleFirst = false,
  trailing,
  className,
  ...props
}: {
  icon: React.ReactNode
  title: string
  subtitle: string
  /** The small line above the title, as GitHub Desktop names the current branch. */
  subtitleFirst?: boolean
  trailing?: React.ReactNode
} & Omit<React.ComponentProps<typeof Button>, "title" | "children">) {
  // The rest is spread so a `PopoverTrigger render={<ToolbarButton />}`
  // reaches the button with its own handlers and aria state.
  return (
    <Button
      variant="ghost"
      size="lg"
      {...props}
      className={cn("h-12 min-w-0 flex-1 justify-start gap-3 rounded-none px-3 md:min-w-44 md:flex-initial", className)}
    >
      <span className="text-muted-foreground [&_svg]:size-4">{icon}</span>
      <span className="grid min-w-0 flex-1 text-left leading-tight">
        <span className="truncate text-sm font-medium">{title}</span>
        <span className={cn("text-muted-foreground truncate text-xs font-normal", subtitleFirst && "order-first")}>{subtitle}</span>
      </span>
      {trailing}
    </Button>
  )
}

function Count({ icon, n }: { icon: React.ReactNode; n: number }) {
  return (
    <span className="text-muted-foreground bg-background inline-flex items-center gap-0.5 rounded border px-1 text-[0.7rem] tabular-nums">
      {icon}
      {n}
    </span>
  )
}

/** A branch as the menu lists it: once, whether it is here, on origin, or both. */
interface BranchRow {
  name: string
  date: string
  /** Only on origin: `origin/x`, which switching to makes a local `x` of. */
  remote: string | null
}

function branchRows(branches: GitBranchList | null): BranchRow[] {
  const row = (b: GitBranch, remote: boolean): BranchRow => ({ name: remote ? b.name.replace(/^[^/]+\//, "") : b.name, date: b.date, remote: remote ? b.name : null })
  const local = (branches?.local ?? []).filter((b) => !isSessionBranch(b.name)).map((b) => row(b, false))
  const here = new Set(local.map((b) => b.name))
  const remote = (branches?.remote ?? []).filter((b) => !isSessionBranch(b.name, true)).map((b) => row(b, true))
  return [...local, ...remote.filter((b) => !here.has(b.name))].sort((a, b) => b.date.localeCompare(a.date))
}

/**
 * The branch picker, as GitHub Desktop has it: a filter beside **New
 * branch**, the default branch first, then the others, newest first.
 */
function BranchMenu({
  status,
  branches,
  disabled,
  ownFolder,
  defaultBranch,
  onCheckout,
  onCreate,
}: {
  status: GitStatus
  branches: GitBranchList | null
  disabled: boolean
  ownFolder: boolean
  defaultBranch: string | null
  onCheckout(branch: string, remote: boolean): void
  onCreate(name: string): void
}) {
  const [open, setOpen] = React.useState(false)
  const [query, setQuery] = React.useState("")
  const [naming, setNaming] = React.useState(false)
  const rows = React.useMemo(() => branchRows(branches), [branches])
  const label = status.detached ? "Detached HEAD" : (status.branch ?? "No branch")
  const close = () => {
    setOpen(false)
    setQuery("")
    setNaming(false)
  }
  const pick = (row: BranchRow) => {
    close()
    if (row.name !== status.branch) onCheckout(row.remote ?? row.name, row.remote !== null)
  }
  const item = (row: BranchRow) => (
    <CommandItem key={row.name} value={row.name} data-testid="branch-option" aria-current={row.name === status.branch || undefined} onSelect={() => pick(row)}>
      {row.name === status.branch ? <CheckIcon /> : row.remote ? <CloudUploadIcon /> : <GitBranchIcon />}
      <span className="min-w-0 flex-1 truncate" title={row.remote ? `${row.name}, on origin` : row.name}>{row.name}</span>
      <span className="text-muted-foreground shrink-0 text-xs">{relativeTime(row.date)}</span>
    </CommandItem>
  )
  const first = rows.filter((row) => row.name === defaultBranch)
  const others = rows.filter((row) => row.name !== defaultBranch)
  return (
    <Popover open={open} onOpenChange={(next) => (next ? setOpen(true) : close())}>
      <PopoverTrigger
        render={
          <ToolbarButton
            data-testid="branch-menu"
            icon={<GitBranchIcon />}
            title={label}
            subtitle={status.unborn ? "No commits yet" : "Current branch"}
            subtitleFirst
            disabled={disabled}
            trailing={<ChevronDownIcon className={cn("text-muted-foreground size-3.5", open && "rotate-180")} />}
          />
        }
      />
      <PopoverContent side="bottom" align="start" sideOffset={4} className="w-88 max-w-[calc(100vw-1rem)] p-0">
        {naming ? (
          <NewBranchForm
            initial={query.trim()}
            taken={rows.map((row) => row.name)}
            hint={ownFolder ? "Starts from this session's work, which moves onto it." : `Starts from ${label}. Every session in the project's folder moves to it.`}
            onCancel={() => setNaming(false)}
            onCreate={(name) => {
              close()
              onCreate(name)
            }}
          />
        ) : (
          <Command>
            <div className="flex items-center gap-2 border-b pr-2 [&>[data-slot=command-input-wrapper]]:flex-1 [&>[data-slot=command-input-wrapper]]:border-b-0">
              <CommandInput placeholder="Filter" aria-label="Filter branches" value={query} onValueChange={setQuery} />
              <Button type="button" variant="outline" size="sm" className="shrink-0" onClick={() => setNaming(true)}>
                New branch
              </Button>
            </div>
            <CommandList>
              <CommandEmpty>{branches === null ? "Reading the branches…" : "No branch matches that."}</CommandEmpty>
              {first.length > 0 && <CommandGroup heading="Default branch">{first.map(item)}</CommandGroup>}
              {others.length > 0 && <CommandGroup heading={first.length > 0 ? "Other branches" : "Branches"}>{others.map(item)}</CommandGroup>}
            </CommandList>
          </Command>
        )}
      </PopoverContent>
    </Popover>
  )
}

/** Marks the project's default (production) branch, as set in Project Settings. */
function DefaultBadge() {
  return (
    <span
      data-testid="default-branch-badge"
      title="The project's default branch: sessions settle into it"
      className="text-muted-foreground bg-background shrink-0 rounded border px-1 text-[0.65rem] leading-4"
    >
      default
    </span>
  )
}
