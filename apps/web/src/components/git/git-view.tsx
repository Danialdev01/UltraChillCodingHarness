"use client"

import * as React from "react"
import type { GitCommitFile, GitLandingResult, GitStatus, ReviewFinding, ReviewRecord } from "@ucch/protocol"
import { GitBranchIcon, Loader2Icon, ShieldCheckIcon, XIcon } from "lucide-react"

import { useFilesPanel } from "@/components/files-panel"
import { PullRefsProvider } from "@/components/pull-ref"
import { FileTypeIcon } from "@/components/file-type-icon"
import { CodeLinesSkeleton, GitSkeleton } from "@/components/page-skeletons"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs"
import {
  fetchGitStatus,
  gitAbortMerge,
  gitCheckout,
  gitCommit,
  gitCommitMessage,
  gitConnectRemote,
  gitCreateBranch,
  gitDiscard,
  gitFetch,
  gitLandingBranch,
  gitLandingFix,
  gitLandingPush,
  gitMerge,
  gitPull,
  gitPush,
  gitResolve,
  gitStage,
  gitUnstage,
} from "@/lib/git-api"
import { findingsOn, reviewApplies } from "@/lib/review-api"
import { relativeTime } from "@/lib/stats-format"
import { targetOf } from "@/lib/project-target"
import type { Project } from "@/lib/session"
import { cn } from "@/lib/utils"
import { gitRepairPrompt } from "@/lib/git-repair"
import { usePresenceLocation } from "@/lib/realtime"

import { BackBar } from "./back-bar"
import { ChangesList, newlyChanged, StatusBadge } from "./changes-list"
import { CommitForm } from "./commit-form"
import { ConflictBanner } from "./conflict-banner"
import { ConnectRemoteDialog } from "./connect-remote-dialog"
import { DiffView, EmptyPane } from "./diff-view"
import { GitToolbar } from "./git-toolbar"
import { HistoryList } from "./history-list"
import { LandingBanner } from "./landing-banner"
import { CreatePullDialog, PullList, PullPane } from "./pull-requests"
import { ReviewBanner } from "./review-banner"
import { scopeFor, useGitState } from "./use-git-state"
import { useReviews } from "./use-reviews"

/**
 * The project's repository, laid out like GitHub Desktop.
 *
 * A toolbar for the branch and the remote; a column of changes or history;
 * and the diff of whatever is picked. The state hook owns every fetch and
 * every mutation; this only says what goes where and asks before the two
 * things that cannot be undone.
 *
 * OMP's code review (OM7.8) reviews the changes, the branch or a commit;
 * its verdict is a banner and its findings are drawn on the diff. `session`
 * is the page's session: the thread a review's findings are sent to, and
 * whose worktree is reviewed when it has one.
 */
export function GitView({
  project,
  session,
  onFixWithAI,
}: {
  project: Project
  session?: { id: string; hash?: string; title?: string; baseBranch: string | null; branch?: string | null } | null
  onFixWithAI?(prompt: string): void
}) {
  usePresenceLocation(project.id, "git")
  const git = useGitState(project)
  const reviews = useReviews(project, session ? { id: session.id, worktree: !!project.sessionHash } : null)
  const { openFile, setMode } = useFilesPanel()
  const [tab, setTab] = React.useState<Tab>("changes")
  const [pull, setPull] = React.useState<number | null>(null)
  const [creatingPull, setCreatingPull] = React.useState(false)
  const [discarding, setDiscarding] = React.useState<string[] | "all" | null>(null)
  const [connecting, setConnecting] = React.useState(false)
  const hash = targetOf(project)
  // On a person's computer the changes are only shown: committing is done there, or by asking in the session.
  const readOnly = Boolean(project.onComputer)

  // Every change starts selected: a file the agent or anyone else changes
  // is staged the first time it shows, ready to commit; unchecking one
  // keeps it out (`newlyChanged`). Per checkout, so a session's branch and
  // the main one keep their own.
  const seen = React.useRef<{ checkout: string; paths: Set<string> } | null>(null)
  const files = git.status?.files
  const busy = git.busy !== null
  const mutate = git.mutate
  // In a session's own folder everything is merged, so nothing is picked for it while that goes on.
  const merges = git.settling || git.landing?.busy === true || git.landing?.merging === true
  const checkout = `${project.hash}:${project.sessionHash ?? ""}`
  React.useEffect(() => {
    if (!files || busy || readOnly || merges) return
    const key = `ucch:git-seen:${checkout}`
    let current = seen.current
    if (current?.checkout !== checkout) {
      let stored: unknown = []
      try {
        stored = JSON.parse(sessionStorage.getItem(key) ?? "[]")
      } catch {}
      current = seen.current = { checkout, paths: new Set(Array.isArray(stored) ? (stored as string[]) : []) }
    }
    const fresh = newlyChanged(files, current.paths)
    // Kept for the tab, so a reload does not tick again what was unticked.
    try {
      sessionStorage.setItem(key, JSON.stringify([...current.paths]))
    } catch {}
    if (fresh.length > 0) void mutate("Stage", () => gitStage(hash, fresh))
    // `hash` follows `checkout`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [files, busy, checkout, mutate, readOnly, merges])

  const open = (path: string) => {
    openFile(path)
    setMode("file")
  }

  // The shown review's findings on the shown file, when it is about what is shown.
  const selection = git.selection
  const active = reviews.active?.status === "completed" ? reviews.active : null
  const findings = React.useMemo(() => {
    if (!active || !selection?.path) return NO_FINDINGS
    const view = selection.kind === "commit" ? ({ kind: "commit", sha: selection.sha } as const) : ({ kind: "change" } as const)
    return reviewApplies(active, view) ? findingsOn(active, selection.path) : NO_FINDINGS
  }, [active, selection])

  if (git.notRepo) {
    return (
      <EmptyPane
        title="This project is not a git repository."
        hint="Run `git init` in the terminal, or create the project from a repository."
      />
    )
  }
  if (git.loading || !git.status) {
    if (git.error) return <EmptyPane title={git.error} />
    return <GitSkeleton />
  }

  const { status } = git
  const unresolved = status.files.filter((f) => f.conflicted).length
  const merging = status.mergeInProgress || status.rebaseInProgress
  // What this work is for, and a review of the branch compares with.
  const landing = git.landing
  const base = landing?.branch ?? project.defaultBranch ?? session?.baseBranch ?? null
  // On a phone the list and what is picked in it take turns on the screen.
  const detail = tab === "pulls" ? pull !== null : selection !== null
  const commitFiles = selection?.kind === "commit" && selection.path === null && (git.commit?.files.length ?? 0) > 0

  return (
    <div data-slot="git-view" className="flex min-h-0 flex-1 flex-col">
      {readOnly && (
        <p className="text-muted-foreground flex items-center gap-2 border-b px-3 py-2 text-xs">
          <GitBranchIcon className="size-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 truncate">{status.branch ?? "No branch"} on {project.onComputer}. Ask in the session to commit or push.</span>
        </p>
      )}
      {!readOnly && <GitToolbar
        status={status}
        branches={git.branches}
        busy={git.busy ?? (git.settling ? "Merge" : null)}
        onCheckout={(branch, remote) =>
          void git.mutate("Switch branch", async () => (landing ? gitLandingBranch(hash, remote ? branch.replace(/^[^/]+\//, "") : branch) : gitCheckout(hash, branch, remote)))
        }
        onCreateBranch={(name) => void git.mutate("Create branch", async () => (landing ? gitLandingBranch(hash, name, true) : gitCreateBranch(hash, name)))}
        onFetch={(unshallow) =>
          void git.mutate(unshallow ? "Fetch full history" : "Fetch", async () => {
            // A session's branch is the project's: that is where origin is read.
            const fetched = await gitFetch(landing ? project.hash : hash, unshallow)
            return landing ? fetchGitStatus(hash) : fetched
          })
        }
        onPull={async () => {
          if (landing) return git.land(true)
          const result = await git.mutate("Pull", () => gitPull(hash))
          if (result?.conflicts) {
            setTab("changes")
            const file = result.status.files.find((file) => file.conflicted)
            if (file) git.select({ kind: "change", path: file.path, scope: scopeFor(file) })
          }
        }}
        onPush={() => void git.mutate("Push", async () => (landing ? gitLandingPush(hash) : gitPush(hash)))}
        onAddRemote={() => {
          git.clearError()
          setConnecting(true)
        }}
        onMerge={async (branch, squash) => {
          const result = await git.mutate("Merge", () => gitMerge(hash, branch, squash))
          if (result?.conflicts) {
            setTab("changes")
            const file = result.status.files.find((file) => file.conflicted)
            if (file) git.select({ kind: "change", path: file.path, scope: scopeFor(file) })
          } else if (result && landing) await git.land()
        }}
        ownFolder={landing !== null}
        defaultBranch={project.defaultBranch ?? null}
        review={{
          running: reviews.running,
          base,
          onReview: (scope) => void reviews.run(scope),
        }}
      />}
      {landing && !readOnly && (
        <LandingBanner
          landing={landing}
          unresolved={unresolved}
          title={session?.title ?? null}
          busy={git.busy}
          onFix={() => void git.mutate("Fix", () => gitLandingFix(hash, session?.hash))}
          onSaveAs={(name) => void git.mutate("Create branch", () => gitLandingBranch(hash, name, true))}
          onRetry={() => void git.land()}
          onMergeStaff={() => void git.mergeStaff()}
          onShow={(sha) => {
            setTab("history")
            git.select({ kind: "commit", sha, path: null })
          }}
        />
      )}
      {merging && !readOnly && !landing && (
        <ConflictBanner
          unresolved={unresolved}
          rebase={status.rebaseInProgress}
          busy={git.busy !== null}
          onAbort={() => void git.mutate("Abort merge", () => gitAbortMerge(hash))}
        />
      )}
      {git.error && !connecting && (
        <div role="alert" className="bg-danger-soft text-destructive flex items-start gap-2 border-b px-3 py-2 text-xs">
          <p className="min-w-0 flex-1 break-words whitespace-pre-wrap">{git.error}</p>
          <button type="button" onClick={git.clearError} aria-label="Dismiss" className="shrink-0 rounded p-0.5 hover:bg-danger-soft">
            <XIcon className="size-3.5" />
          </button>
        </div>
      )}
      {onFixWithAI && !readOnly && (git.error || (!landing && (unresolved > 0 || merging))) && !connecting && (
        <div className="flex items-center gap-3 border-b px-3 py-2 text-xs">
          <p className="text-muted-foreground min-w-0 flex-1">Open this session's chat to choose an AI harness and model, then send the Git issue for repair.</p>
          <Button variant="outline" size="sm" disabled={git.busy !== null} onClick={() => onFixWithAI(gitRepairPrompt(status, git.error))}>
            Fix with AI
          </Button>
        </div>
      )}
      {reviews.loaded && (
        <ReviewBanner
          state={reviews}
          onOpen={(finding: ReviewFinding, review: ReviewRecord) => {
            if (review.scope === "commit" && review.ref) {
              setTab("history")
              git.select({ kind: "commit", sha: review.ref, path: finding.file })
              return
            }
            const changed = status.files.find((file) => file.path === finding.file)
            if (changed) {
              setTab("changes")
              git.select({ kind: "change", path: changed.path, scope: scopeFor(changed) })
            } else {
              // Committed on the branch and unchanged since: the file itself.
              open(finding.file)
            }
          }}
        />
      )}

      <div className="flex min-h-0 flex-1">
        <Tabs
          value={tab}
          onValueChange={(value) => setTab(value as Tab)}
          // Hidden rather than unmounted: a commit message being written stays.
          className={cn("flex w-full shrink-0 flex-col gap-0 md:w-80 md:border-r", detail && "max-md:hidden")}
        >
          <TabsList className={cn("grid w-full rounded-none border-b bg-transparent p-0", readOnly ? "grid-cols-2" : "grid-cols-3")}>
            <TabsTab value="changes" className="rounded-none">
              Changes
              {status.files.length > 0 && (
                <span className="bg-muted text-muted-foreground ml-1.5 rounded-full px-1.5 text-[0.65rem] tabular-nums">
                  {status.files.length}
                </span>
              )}
            </TabsTab>
            <TabsTab value="history" className="rounded-none">
              History
            </TabsTab>
            {!readOnly && (
              <TabsTab value="pulls" className="rounded-none" data-testid="pulls-tab">
                Pull requests
              </TabsTab>
            )}
          </TabsList>
          <TabsPanel value="changes" className="flex min-h-0 flex-1 flex-col">
            <ChangesList
              files={status.files}
              truncated={status.truncated}
              selection={git.selection}
              disabled={git.busy !== null}
              readOnly={readOnly}
              onSelect={git.select}
              onStage={(paths) => void git.mutate("Stage", () => gitStage(hash, paths))}
              onUnstage={(paths) => void git.mutate("Unstage", () => gitUnstage(hash, paths))}
              onDiscard={setDiscarding}
              onResolve={(path, strategy) => void git.mutate("Resolve", () => gitResolve(hash, path, strategy))}
              onOpen={open}
            />
            {!readOnly && <CommitForm
              status={status}
              busy={git.busy === "Commit"}
              onCommit={async (summary, description) => {
                const result = await git.mutate("Commit", () => gitCommit(hash, summary, description || undefined))
                if (result && landing) await git.land()
                return result !== null
              }}
              onGenerate={() => gitCommitMessage(hash)}
            />}
          </TabsPanel>
          <TabsPanel value="history" className="flex min-h-0 flex-1 flex-col">
            <HistoryList
              commits={git.commits}
              page={git.log}
              selectedSha={git.selection?.kind === "commit" ? git.selection.sha : null}
              onSelect={(sha) => git.select({ kind: "commit", sha, path: null })}
              onLoadMore={() => void git.loadMoreHistory()}
              onUnshallow={() => void git.mutate("Fetch full history", () => gitFetch(hash, true))}
              busy={git.busy !== null}
            />
          </TabsPanel>
          <TabsPanel value="pulls" className="flex min-h-0 flex-1 flex-col">
            {tab === "pulls" && (
              <PullList
                hash={hash}
                projectHash={project.hash}
                selected={pull}
                onSelect={setPull}
                onCreate={() => setCreatingPull(true)}
              />
            )}
          </TabsPanel>
        </Tabs>

        <div className={cn("min-h-0 min-w-0 flex-1 flex-col", tab === "pulls" ? "flex" : "hidden", !detail && "max-md:hidden")}>
          <BackBar label="Pull requests" onBack={() => setPull(null)} />
          {tab === "pulls" &&
            (pull === null ? (
              <EmptyPane title="Select a pull request to review it." />
            ) : (
              <PullRefsProvider target={hash} projectHash={project.hash}>
              <PullPane
                key={pull}
                hash={hash}
                projectHash={project.hash}
                number={pull}
                busy={git.busy !== null}
                onCheckout={(branch) => void git.mutate("Switch branch", async () => (landing ? gitLandingBranch(hash, branch) : gitCheckout(hash, `origin/${branch}`, true)))}
                {...(onFixWithAI ? { onAskAgent: onFixWithAI } : {})}
              />
              </PullRefsProvider>
            ))}
        </div>
        <div className={cn("min-h-0 min-w-0 flex-1 flex-col", tab === "pulls" ? "hidden" : "flex", !detail && "max-md:hidden")}>
          {selection?.kind === "commit" && selection.path !== null ? (
            <BackBar label="Commit" onBack={() => git.select({ ...selection, path: null })} />
          ) : (
            <BackBar label={selection?.kind === "commit" ? "History" : "Changes"} onBack={() => git.select(null)} />
          )}
          {git.selection?.kind === "commit" && git.commit ? (
            <CommitPane
              commit={git.commit}
              selectedPath={git.selection.path}
              onSelectFile={(path) => git.select({ kind: "commit", sha: git.commit!.commit.sha, path })}
              reviewing={reviews.running}
              onReview={readOnly ? undefined : () => void reviews.run("commit", git.commit!.commit.sha)}
            />
          ) : null}
          <div className={cn("relative min-h-0 flex-1 overflow-auto", commitFiles && "max-md:hidden")}>
            {git.diffLoading && (
              <div className="bg-background absolute inset-0 z-20">
                <CodeLinesSkeleton rows={12} />
              </div>
            )}
            {git.selection === null ? (
              <EmptyPane
                title={tab === "changes" ? "Select a file to see what changed." : "Select a commit to see what it changed."}
                hint={tab === "changes" && status.files.length === 0 ? `${status.branch ?? "HEAD"} is clean.` : undefined}
              />
            ) : git.selection.kind === "commit" && git.selection.path === null ? (
              git.commit && git.commit.files.length === 0 ? <EmptyPane title="This commit changed no files." /> : null
            ) : git.diff ? (
              <DiffView diff={git.diff} path={git.selection.path!} findings={findings} />
            ) : null}
          </div>
        </div>
      </div>

      <CreatePullDialog
        hash={hash}
        projectHash={project.hash}
        open={creatingPull}
        onOpenChange={setCreatingPull}
        status={status}
        branches={git.branches}
        defaultBranch={project.defaultBranch ?? null}
        onCreated={(created) => setPull(created.number)}
      />

      <ConnectRemoteDialog
        open={connecting}
        status={status}
        busy={git.busy}
        error={connecting ? git.error : null}
        onOpenChange={setConnecting}
        onConnect={(url) => git.mutate("Connect remote", () => gitConnectRemote(hash, url))}
        onPush={() => git.mutate("Push", async (): Promise<GitStatus | GitLandingResult> => (landing ? gitLandingPush(hash) : gitPush(hash)))}
      />

      <Dialog open={discarding !== null} onOpenChange={(next) => !next && setDiscarding(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {discarding === "all"
                ? "Discard all changes?"
                : discarding && discarding.length === 1
                  ? `Discard changes to ${discarding[0]}?`
                  : `Discard ${discarding?.length ?? 0} files' changes?`}
            </DialogTitle>
            <DialogDescription>
              Edits go back to the last commit and new files are deleted. This cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDiscarding(null)}>
              Keep
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                const paths = discarding
                setDiscarding(null)
                if (paths) void git.mutate("Discard", () => gitDiscard(hash, paths))
              }}
            >
              Discard
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

const NO_FINDINGS: readonly ReviewFinding[] = []

type Tab = "changes" | "history" | "pulls"

/** A commit's message and the files it touched, above the diff of one of them. */
function CommitPane({
  commit,
  selectedPath,
  onSelectFile,
  reviewing,
  onReview,
}: {
  commit: NonNullable<ReturnType<typeof useGitState>["commit"]>
  selectedPath: string | null
  onSelectFile(path: string): void
  reviewing: boolean
  onReview?: () => void
}) {
  const { commit: meta, files } = commit
  return (
    // On a phone: the whole pane until a file is picked, then out of the diff's way.
    <div
      data-slot="commit-pane"
      className={cn(
        "border-b",
        selectedPath !== null ? "max-md:hidden" : files.length > 0 && "max-md:min-h-0 max-md:flex-1 max-md:overflow-y-auto max-md:border-b-0",
      )}
    >
      <div className="px-4 pt-3 pb-2">
        <div className="flex items-start gap-2">
          <h2 className="min-w-0 flex-1 text-sm font-semibold">{meta.subject || "(no message)"}</h2>
          {onReview && <Button variant="outline" size="xs" data-testid="review-commit" disabled={reviewing || files.length === 0} onClick={onReview}>
            {reviewing ? <Loader2Icon className="animate-spin" /> : <ShieldCheckIcon />}
            Review
          </Button>}
        </div>
        {meta.body && <p className="text-muted-foreground mt-1 text-xs whitespace-pre-wrap">{meta.body}</p>}
        <p className="text-muted-foreground mt-1.5 flex flex-wrap items-center gap-x-2 text-xs">
          <span>{meta.authorName}</span>
          <span>·</span>
          <span title={new Date(meta.date).toLocaleString()}>{relativeTime(meta.date)}</span>
          <span>·</span>
          <span className="font-mono">{meta.shortSha}</span>
          {meta.parents.length > 1 && (
            <>
              <span>·</span>
              <span className="inline-flex items-center gap-1">
                <GitBranchIcon className="size-3" /> merge
              </span>
            </>
          )}
        </p>
      </div>
      <ul className="flex max-h-40 flex-col overflow-y-auto border-t py-1 max-md:max-h-none max-md:overflow-visible">
        {files.map((file) => (
          <CommitFileRow key={file.path} file={file} selected={file.path === selectedPath} onSelect={() => onSelectFile(file.path)} />
        ))}
      </ul>
    </div>
  )
}

function CommitFileRow({ file, selected, onSelect }: { file: GitCommitFile; selected: boolean; onSelect(): void }) {
  const slash = file.path.lastIndexOf("/")
  const dir = slash >= 0 ? file.path.slice(0, slash + 1) : ""
  const name = file.path.slice(slash + 1)
  return (
    <li>
      <button
        type="button"
        onClick={onSelect}
        aria-current={selected || undefined}
        className={cn(
          "flex w-full items-center gap-1.5 px-4 py-1 text-left text-xs pointer-coarse:py-2.5",
          selected ? "bg-ucch-active-bg" : "hover:bg-muted/60",
        )}
      >
        <FileTypeIcon name={name} kind="file" className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">
          {dir && <span className="text-muted-foreground">{dir}</span>}
          {name}
          {file.origPath && <span className="text-muted-foreground"> ← {file.origPath}</span>}
        </span>
        <StatusBadge file={{ index: file.status, worktree: ".", untracked: false, conflicted: false }} />
      </button>
    </li>
  )
}
