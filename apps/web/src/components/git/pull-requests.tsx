"use client"

import * as React from "react"
import type { GitBranchList, GitStatus } from "@ucch/protocol"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  BotIcon,
  CheckIcon,
  ChevronDownIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  GitMergeIcon,
  GitPullRequestClosedIcon,
  GitPullRequestCreateArrowIcon,
  GitPullRequestIcon,
  Loader2Icon,
  MessageSquareIcon,
  RefreshCwIcon,
} from "lucide-react"

import { FileTypeIcon } from "@/components/file-type-icon"
import { Markdown } from "@/components/markdown"
import { CodeLinesSkeleton, ListRowsSkeleton } from "@/components/page-skeletons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import type { ProjectTarget } from "@/lib/project-target"
import {
  commentOnPull,
  createPull,
  fetchPull,
  fetchPullComments,
  mergePull,
  pullNoun,
  pullReviewPrompt,
  PullsUnavailableError,
  reviewPull,
  setPullState,
  type PullComment,
  type PullDetail,
  type PullFile,
  type PullListState,
  type PullMergeMethod,
  type PullReviewEvent,
  type PullState,
  type PullSummary,
} from "@/lib/pulls-api"
import { usePulls } from "@/lib/queries/pulls"
import { qk } from "@/lib/query-keys"
import { relativeTime } from "@/lib/stats-format"
import { cn } from "@/lib/utils"

import { BackBar } from "./back-bar"
import { DiffView, EmptyPane } from "./diff-view"
import { PullStateBadge, PullStateIcon } from "./pull-state"

export { PullStateBadge, PullStateIcon, usePulls }

const errorText = (error: unknown, fallback: string) => (error instanceof Error ? error.message : fallback)

/**
 * The column of pull requests: open, closed or all, newest activity first.
 * When the project cannot have any -- no remote, or no connected account
 * for its host -- it says which, and where to fix it.
 */
export function PullList({
  hash,
  projectHash,
  selected,
  onSelect,
  onCreate,
}: {
  hash: ProjectTarget
  projectHash: string
  selected: number | null
  onSelect(number: number): void
  onCreate(): void
}) {
  const [state, setState] = React.useState<PullListState>("open")
  const query = usePulls(hash, projectHash, state)
  const unavailable = query.error instanceof PullsUnavailableError ? query.error : null
  const noun = pullNoun(query.data?.provider)

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-1 border-b px-2 py-1.5">
        {(["open", "closed", "all"] as const).map((value) => (
          <Button
            key={value}
            variant={state === value ? "secondary" : "ghost"}
            size="xs"
            aria-pressed={state === value}
            onClick={() => setState(value)}
          >
            {value[0]!.toUpperCase() + value.slice(1)}
          </Button>
        ))}
        <span className="flex-1" />
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="Refresh"
          disabled={query.isFetching || !!unavailable}
          onClick={() => void query.refetch()}
        >
          <RefreshCwIcon className={cn(query.isFetching && !query.isPending && "animate-spin")} />
        </Button>
        <Button variant="outline" size="xs" disabled={!!query.error || query.isPending} onClick={onCreate} data-testid="create-pull">
          <GitPullRequestCreateArrowIcon />
          New
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {query.isPending ? (
          <ListRowsSkeleton rows={5} />
        ) : unavailable ? (
          <p className="text-muted-foreground p-4 text-xs">{unavailable.message}</p>
        ) : query.error ? (
          <p role="alert" className="text-destructive p-4 text-xs">
            {errorText(query.error, "Could not list pull requests.")}
          </p>
        ) : query.data.pulls.length === 0 ? (
          <p className="text-muted-foreground p-4 text-xs">
            No {state === "all" ? "" : `${state} `}
            {noun}s on {query.data.repo}.
          </p>
        ) : (
          <ul className="flex flex-col py-1" data-testid="pull-list">
            {query.data.pulls.map((pull) => (
              <li key={pull.number}>
                <button
                  type="button"
                  onClick={() => onSelect(pull.number)}
                  aria-current={pull.number === selected || undefined}
                  className={cn(
                    "flex w-full items-start gap-2 px-3 py-2 text-left",
                    pull.number === selected ? "bg-ucch-active-bg" : "hover:bg-muted/60",
                  )}
                >
                  <PullStateIcon state={pull.state} draft={pull.draft} className="mt-0.5 size-4 shrink-0" />
                  <span className="grid min-w-0 flex-1 leading-tight">
                    <span className="truncate text-sm">{pull.title}</span>
                    <span className="text-muted-foreground truncate text-xs">
                      #{pull.number} · {pull.head} → {pull.base}
                      {pull.author ? ` · ${pull.author}` : ""}
                      {pull.updatedAt ? ` · ${relativeTime(pull.updatedAt)}` : ""}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}

/**
 * One pull request: what it is, its conversation and its files, and what
 * can be done to it -- comment, approve or ask for changes, merge, close or
 * reopen, check its branch out here, or hand it to the session's agent.
 */
export function PullPane({
  hash,
  projectHash,
  number,
  busy,
  onCheckout,
  onAskAgent,
}: {
  hash: ProjectTarget
  projectHash: string
  number: number
  busy: boolean
  /** Checks the head branch out in this tree. */
  onCheckout(branch: string): void
  /** Sends a prompt to the session's chat; absent where there is none. */
  onAskAgent?(prompt: string): void
}) {
  const queryClient = useQueryClient()
  const pull = useQuery({
    queryKey: qk.pulls.one(projectHash, number),
    queryFn: () => fetchPull(hash, number),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    retry: false,
  })
  const comments = useQuery({
    queryKey: qk.pulls.comments(projectHash, number),
    queryFn: () => fetchPullComments(hash, number),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    retry: false,
  })
  const [acting, setActing] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [tab, setTab] = React.useState<"conversation" | "files">("conversation")
  const [file, setFile] = React.useState<string | null>(null)

  /** After a change: this one as the host now has it, and every list. */
  const settle = React.useCallback(
    async (fresh?: PullDetail) => {
      if (fresh) queryClient.setQueryData(qk.pulls.one(projectHash, number), fresh)
      await queryClient.invalidateQueries({ queryKey: qk.pulls.all(projectHash) })
    },
    [queryClient, projectHash, number],
  )

  const act = async (label: string, work: () => Promise<PullDetail | void>) => {
    setActing(label)
    setError(null)
    try {
      await settle((await work()) ?? undefined)
      return true
    } catch (caught) {
      setError(errorText(caught, `${label} failed.`))
      return false
    } finally {
      setActing(null)
    }
  }

  if (pull.isPending) return <CodeLinesSkeleton rows={10} />
  if (pull.error || !pull.data) return <EmptyPane title={errorText(pull.error, "Could not read this pull request.")} />
  const p = pull.data
  const files = p.files
  const shown = files.find((f) => f.path === file) ?? null
  // On a phone a file's diff has the pane to itself.
  const reading = tab === "files" && shown !== null

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="pull-pane">
      <div className={cn("border-b px-4 pt-3 pb-2", reading && "max-md:hidden")}>
        <div className="flex items-start gap-2">
          <h2 className="min-w-0 flex-1 text-sm font-semibold">
            {p.title} <span className="text-muted-foreground font-normal">#{p.number}</span>
          </h2>
          {p.url && (
            <Button variant="ghost" size="icon-xs" aria-label="Open on the host" nativeButton={false} render={<a href={p.url} target="_blank" rel="noreferrer" />}>
              <ExternalLinkIcon />
            </Button>
          )}
        </div>
        <p className="text-muted-foreground mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
          <PullStateBadge state={p.state} draft={p.draft} />
          {p.author && <span>{p.author}</span>}
          <span className="font-mono">
            {p.head} → {p.base}
          </span>
          {p.updatedAt && <span title={new Date(p.updatedAt).toLocaleString()}>updated {relativeTime(p.updatedAt)}</span>}
          {p.state === "open" && p.mergeable === false && <Badge tone="warning">Conflicts</Badge>}
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {p.state === "open" && (
            <MergeButton
              disabled={acting !== null || p.draft}
              running={acting === "Merge"}
              onMerge={(method) => void act("Merge", () => mergePull(hash, number, method))}
            />
          )}
          {p.state !== "merged" && (
            <Button
              variant="outline"
              size="xs"
              disabled={acting !== null}
              data-testid="pull-toggle-state"
              onClick={() => void act(p.state === "open" ? "Close" : "Reopen", () => setPullState(hash, number, p.state === "open" ? "closed" : "open"))}
            >
              {acting === "Close" || acting === "Reopen" ? <Loader2Icon className="animate-spin" /> : p.state === "open" ? <GitPullRequestClosedIcon /> : <GitPullRequestIcon />}
              {p.state === "open" ? "Close" : "Reopen"}
            </Button>
          )}
          {p.state === "open" && p.head && (
            <Button variant="outline" size="xs" disabled={busy || acting !== null} onClick={() => onCheckout(p.head)}>
              <GitBranchIcon />
              Check out
            </Button>
          )}
          {onAskAgent && (
            <Button variant="outline" size="xs" onClick={() => onAskAgent(pullReviewPrompt(p))} data-testid="pull-ask-agent">
              <BotIcon />
              Review with agent
            </Button>
          )}
        </div>
        {error && (
          <p role="alert" className="text-destructive mt-2 text-xs">
            {error}
          </p>
        )}
      </div>

      <Tabs value={tab} onValueChange={(value) => setTab(value as "conversation" | "files")} className="flex min-h-0 flex-1 flex-col gap-0">
        <TabsList className={cn("w-full justify-start rounded-none border-b bg-transparent px-2", reading && "max-md:hidden")}>
          <TabsTab value="conversation">
            <MessageSquareIcon className="size-3.5" />
            Conversation
            {comments.data && comments.data.length > 0 && <Count n={comments.data.length} />}
          </TabsTab>
          <TabsTab value="files">
            Files
            <Count n={files.length} more={p.filesTruncated} />
          </TabsTab>
        </TabsList>
        <TabsPanel value="conversation" className="min-h-0 flex-1 overflow-y-auto">
          <Conversation
            pull={p}
            comments={comments.data ?? null}
            commentsError={comments.error ? errorText(comments.error, "Could not read the comments.") : null}
            onComment={async (body) => {
              const ok = await act("Comment", () => commentOnPull(hash, number, body).then(() => undefined))
              if (ok) await queryClient.invalidateQueries({ queryKey: qk.pulls.comments(projectHash, number) })
              return ok
            }}
            onReview={async (event, body) => {
              const ok = await act("Review", () => reviewPull(hash, number, event, body).then(() => undefined))
              if (ok) await queryClient.invalidateQueries({ queryKey: qk.pulls.comments(projectHash, number) })
              return ok
            }}
            acting={acting}
          />
        </TabsPanel>
        <TabsPanel value="files" className="flex min-h-0 flex-1">
          <ul
            className={cn(
              "flex w-60 shrink-0 flex-col overflow-y-auto border-r py-1 max-md:w-full max-md:border-r-0",
              (reading || files.length === 0) && "max-md:hidden",
            )}
            data-testid="pull-files"
          >
            {files.map((f) => (
              <PullFileRow key={f.path} file={f} selected={f.path === file} onSelect={() => setFile(f.path)} />
            ))}
            {p.filesTruncated && <li className="text-muted-foreground px-3 py-1 text-xs">More files on the host.</li>}
          </ul>
          <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col", !reading && files.length > 0 && "max-md:hidden")}>
            {reading && <BackBar label="Files" onBack={() => setFile(null)} />}
            <div className="min-h-0 flex-1 overflow-auto">
              {!shown ? (
                <EmptyPane title={files.length ? "Select a file to see what changed." : "This pull request changes no files."} />
              ) : (
                <>
                  {shown.patch === null ? (
                    <EmptyPane title="The host shows no diff for this file." hint="It may be binary or too large." />
                  ) : (
                    <DiffView diff={{ conflict: false, patch: shown.patch, binary: false, truncated: false }} path={shown.path} />
                  )}
                  <LineComments
                    comments={(comments.data ?? []).filter((c) => c.path === shown.path)}
                    canComment={p.state === "open"}
                    acting={acting}
                    onComment={async (line, body) => {
                      const ok = await act("Comment", () => commentOnPull(hash, number, body, { path: shown.path, line }).then(() => undefined))
                      if (ok) await queryClient.invalidateQueries({ queryKey: qk.pulls.comments(projectHash, number) })
                      return ok
                    }}
                  />
                </>
              )}
            </div>
          </div>
        </TabsPanel>
      </Tabs>
    </div>
  )
}

function Count({ n, more = false }: { n: number; more?: boolean }) {
  return (
    <span className="bg-muted text-muted-foreground ml-1 rounded-full px-1.5 text-[0.65rem] tabular-nums">
      {n}
      {more ? "+" : ""}
    </span>
  )
}

const METHODS: { method: PullMergeMethod; label: string; detail: string }[] = [
  { method: "merge", label: "Create a merge commit", detail: "Every commit, joined by a merge commit" },
  { method: "squash", label: "Squash and merge", detail: "One commit on the base" },
  { method: "rebase", label: "Rebase and merge", detail: "Its commits replayed on the base" },
]

function MergeButton({ disabled, running, onMerge }: { disabled: boolean; running: boolean; onMerge(method: PullMergeMethod): void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button size="xs" disabled={disabled} data-testid="pull-merge">
            {running ? <Loader2Icon className="animate-spin" /> : <GitMergeIcon />}
            Merge
            <ChevronDownIcon />
          </Button>
        }
      />
      <DropdownMenuContent align="start" className="w-64">
        {METHODS.map((m) => (
          <DropdownMenuItem key={m.method} onClick={() => onMerge(m.method)}>
            <div className="grid leading-tight">
              <span>{m.label}</span>
              <span className="text-muted-foreground text-xs">{m.detail}</span>
            </div>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function Conversation({
  pull,
  comments,
  commentsError,
  onComment,
  onReview,
  acting,
}: {
  pull: PullDetail
  comments: PullComment[] | null
  commentsError: string | null
  onComment(body: string): Promise<boolean>
  onReview(event: PullReviewEvent, body: string): Promise<boolean>
  acting: string | null
}) {
  const [draft, setDraft] = React.useState("")
  const open = pull.state === "open"
  return (
    <div className="flex flex-col gap-3 p-4">
      <article className="rounded-lg border">
        <header className="text-muted-foreground border-b px-3 py-1.5 text-xs">
          {pull.author ?? "Someone"} opened this {pull.createdAt ? relativeTime(pull.createdAt) : ""}
        </header>
        <div className="px-3 py-2">
          {pull.body.trim() ? <Markdown>{pull.body}</Markdown> : <p className="text-muted-foreground text-sm italic">No description.</p>}
        </div>
      </article>
      {commentsError && (
        <p role="alert" className="text-destructive text-xs">
          {commentsError}
        </p>
      )}
      {comments === null && !commentsError ? (
        <ListRowsSkeleton rows={2} />
      ) : (
        comments?.map((comment) => <CommentCard key={comment.id} comment={comment} />)
      )}
      <form
        className="flex flex-col gap-2"
        onSubmit={async (event) => {
          event.preventDefault()
          if (await onComment(draft.trim())) setDraft("")
        }}
      >
        <Textarea
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder={open ? "Leave a comment, or a review…" : "Leave a comment…"}
          rows={3}
          aria-label="Comment"
        />
        <div className="flex flex-wrap justify-end gap-1.5">
          {open && (
            <>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={acting !== null || !draft.trim()}
                onClick={async () => {
                  if (await onReview("request_changes", draft.trim())) setDraft("")
                }}
              >
                Request changes
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={acting !== null}
                onClick={async () => {
                  if (await onReview("approve", draft.trim())) setDraft("")
                }}
              >
                {acting === "Review" ? <Loader2Icon className="animate-spin" /> : <CheckIcon />}
                Approve
              </Button>
            </>
          )}
          <Button type="submit" size="xs" disabled={acting !== null || !draft.trim()}>
            {acting === "Comment" && <Loader2Icon className="animate-spin" />}
            Comment
          </Button>
        </div>
      </form>
    </div>
  )
}

function CommentCard({ comment }: { comment: PullComment }) {
  return (
    <article className="rounded-lg border">
      <header className="text-muted-foreground flex flex-wrap gap-x-2 border-b px-3 py-1.5 text-xs">
        <span className="text-foreground font-medium">{comment.author ?? "Someone"}</span>
        {comment.path && (
          <span className="font-mono">
            {comment.path}
            {comment.line ? `:${comment.line}` : ""}
          </span>
        )}
        {comment.createdAt && <span>{relativeTime(comment.createdAt)}</span>}
      </header>
      <div className="px-3 py-2">
        <Markdown>{comment.body}</Markdown>
      </div>
    </article>
  )
}

/** A file's line comments under its diff, and a form for a new one. */
function LineComments({
  comments,
  canComment,
  acting,
  onComment,
}: {
  comments: PullComment[]
  canComment: boolean
  acting: string | null
  onComment(line: number, body: string): Promise<boolean>
}) {
  const [line, setLine] = React.useState("")
  const [body, setBody] = React.useState("")
  const lineNo = Number(line)
  const valid = Number.isInteger(lineNo) && lineNo > 0 && body.trim().length > 0
  return (
    <div className="flex flex-col gap-2 border-t p-3">
      {comments.map((comment) => (
        <CommentCard key={comment.id} comment={comment} />
      ))}
      {canComment && (
        <form
          className="flex flex-col gap-2"
          onSubmit={async (event) => {
            event.preventDefault()
            if (valid && (await onComment(lineNo, body.trim()))) setBody("")
          }}
        >
          <div className="flex items-center gap-2 text-xs">
            <label htmlFor="pull-line" className="text-muted-foreground">
              Comment on line
            </label>
            <Input id="pull-line" inputMode="numeric" value={line} onChange={(e) => setLine(e.target.value.replace(/\D/g, ""))} className="h-7 w-20" placeholder="12" />
            <span className="text-muted-foreground">of the new side</span>
          </div>
          <Textarea value={body} onChange={(e) => setBody(e.target.value)} rows={2} placeholder="What about this line?" aria-label="Line comment" />
          <div className="flex justify-end">
            <Button type="submit" size="xs" disabled={acting !== null || !valid}>
              {acting === "Comment" && <Loader2Icon className="animate-spin" />}
              Comment on line
            </Button>
          </div>
        </form>
      )}
    </div>
  )
}

function PullFileRow({ file, selected, onSelect }: { file: PullFile; selected: boolean; onSelect(): void }) {
  const slash = file.path.lastIndexOf("/")
  const name = file.path.slice(slash + 1)
  const dir = slash >= 0 ? file.path.slice(0, slash + 1) : ""
  return (
    <li>
      <button
        type="button"
        onClick={onSelect}
        aria-current={selected || undefined}
        title={file.previousPath ? `${file.previousPath} → ${file.path}` : file.path}
        className={cn("flex w-full items-center gap-1.5 px-3 py-1 text-left text-xs pointer-coarse:py-2.5", selected ? "bg-ucch-active-bg" : "hover:bg-muted/60")}
      >
        <FileTypeIcon name={name} kind="file" className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">
          {dir && <span className="text-muted-foreground">{dir}</span>}
          {name}
        </span>
        <span className="text-success tabular-nums">+{file.additions}</span>
        <span className="text-danger tabular-nums">-{file.deletions}</span>
      </button>
    </li>
  )
}

/** Opens a pull request from a branch into another, the current one into the default by default. */
export function CreatePullDialog({
  hash,
  projectHash,
  open,
  onOpenChange,
  status,
  branches,
  defaultBranch,
  onCreated,
}: {
  hash: ProjectTarget
  projectHash: string
  open: boolean
  onOpenChange(open: boolean): void
  status: GitStatus
  branches: GitBranchList | null
  defaultBranch: string | null
  onCreated(pull: PullSummary): void
}) {
  const queryClient = useQueryClient()
  // What the host has: a branch must be pushed before it can be proposed.
  const remoteNames = React.useMemo(
    () => (branches?.remote ?? []).map((b) => b.name.replace(/^[^/]+\//, "")).filter((name) => name !== "HEAD"),
    [branches],
  )
  const [head, setHead] = React.useState("")
  const [base, setBase] = React.useState("")
  const [title, setTitle] = React.useState("")
  const [body, setBody] = React.useState("")
  const [draft, setDraft] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (!open) return
    const current = status.branch ?? ""
    setHead(current)
    setBase(defaultBranch && defaultBranch !== current ? defaultBranch : (remoteNames.find((n) => n !== current) ?? ""))
    setTitle("")
    setBody("")
    setDraft(false)
    setError(null)
  }, [open, status.branch, defaultBranch, remoteNames])

  const unpushed = !!head && !remoteNames.includes(head)
  const options = Array.from(new Set([...(status.branch ? [status.branch] : []), ...remoteNames]))

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New pull request</DialogTitle>
          <DialogDescription>Propose the changes on one branch for another, on the project&apos;s host.</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={async (event) => {
            event.preventDefault()
            setBusy(true)
            setError(null)
            try {
              const pull = await createPull(hash, { head, base, title: title.trim(), body, draft })
              await queryClient.invalidateQueries({ queryKey: qk.pulls.all(projectHash) })
              onCreated(pull)
              onOpenChange(false)
            } catch (caught) {
              setError(errorText(caught, "Could not open the pull request."))
            } finally {
              setBusy(false)
            }
          }}
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="grid gap-1.5 text-sm font-medium">
              From
              <NativeSelect id="pull-head" value={head} onChange={setHead} disabled={busy}>
                {options.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </NativeSelect>
            </label>
            <label className="grid gap-1.5 text-sm font-medium">
              Into
              <NativeSelect id="pull-base" value={base} onChange={setBase} disabled={busy}>
                <option value="">Choose a branch</option>
                {remoteNames
                  .filter((name) => name !== head)
                  .map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
              </NativeSelect>
            </label>
          </div>
          {unpushed && <p className="text-warning text-xs">{head} is not on the remote yet. Publish it first.</p>}
          <label className="grid gap-1.5 text-sm font-medium">
            Title
            <Input value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={256} disabled={busy} />
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            Description
            <Textarea value={body} onChange={(e) => setBody(e.target.value)} rows={5} disabled={busy} />
          </label>
          <label className="flex items-center gap-2 text-sm">
            <Switch checked={draft} onCheckedChange={setDraft} disabled={busy} />
            Open as a draft
          </label>
          {error && (
            <p role="alert" className="text-destructive text-sm">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || !head || !base || !title.trim() || unpushed}>
              {busy && <Loader2Icon className="animate-spin" />}
              Open pull request
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
