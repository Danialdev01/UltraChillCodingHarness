"use client"

import * as React from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { NetworkIcon, RefreshCwIcon, ScanIcon, ScanSearchIcon } from "lucide-react"
import type { CodeIndexProjectStatus, CodeIndexState, CodeIndexWorkspaceStatus, CodeLink, CodeLinkEnd } from "@ucch/protocol"

import { useFilesPanel } from "@/components/files-panel"
import { SettingsSection } from "@/components/layout/settings-section"
import { Outcome, useOutcome } from "@/components/settings-outcome"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { projectHref } from "@/lib/sections"
import { useTransitionRouter } from "@/lib/view-transitions"
import { fetchCodeIndexStatus, fetchCodeLinks, reindexCode, setAgentSettings, type WorkspaceHarnessSettings } from "@/lib/workspace-api"
import { useShell } from "@/lib/workspace-context"

/**
 * The code index (plan7 §7): every project's main checkout indexed by
 * codebase-memory-mcp, offered to every harness as the `code_*` tools. The
 * switches, each project's index, and the links found between projects.
 */

const codeIndexKey = (workspaceId: string) => ["code-index", workspaceId] as const
const codeLinksKey = (workspaceId: string) => ["code-index-links", workspaceId] as const

/** While a job runs, the list follows it. */
const busyState = (state: CodeIndexState) => state === "queued" || state === "indexing"

export function useCodeIndexStatus(workspaceId: string) {
  return useQuery({
    queryKey: codeIndexKey(workspaceId),
    queryFn: () => fetchCodeIndexStatus(workspaceId),
    refetchInterval: (query) => {
      const data = query.state.data as CodeIndexWorkspaceStatus | undefined
      return data && (data.projects.some((p) => busyState(p.state)) || data.cross.state === "running" || data.cross.state === "queued") ? 3_000 : false
    },
  })
}

const STATE_LABEL: Record<CodeIndexState, string> = {
  none: "Not indexed",
  queued: "Queued",
  indexing: "Indexing",
  ready: "Ready",
  stale: "Stale",
  error: "Error",
  disabled: "Off",
}

const STATE_TONE: Record<CodeIndexState, "neutral" | "active" | "success" | "warning" | "danger"> = {
  none: "neutral",
  queued: "active",
  indexing: "active",
  ready: "success",
  stale: "warning",
  error: "danger",
  disabled: "neutral",
}

export function CodeIndexStateBadge({ state, progress }: { state: CodeIndexState; progress?: number | null }) {
  return (
    <Badge tone={STATE_TONE[state]}>
      {STATE_LABEL[state]}
      {state === "indexing" && progress != null ? ` ${progress}%` : ""}
    </Badge>
  )
}

/** CBM's error as a sentence: its message, else its code. */
function errorText(error: unknown): string | null {
  if (!error || typeof error !== "object") return null
  const record = error as Record<string, unknown>
  const message = typeof record.message === "string" ? record.message : typeof record.error === "string" ? record.error : null
  const code = typeof record.code === "string" ? record.code.replace(/_/g, " ") : null
  return message ?? code
}

function when(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "never"
}

export function CodeIndexSection({
  workspaceId,
  settings,
  manages,
  canWrite,
  onChange,
}: {
  workspaceId: string
  settings: WorkspaceHarnessSettings
  manages: boolean
  /** May reindex: `project.write`. */
  canWrite: boolean
  onChange: (settings: WorkspaceHarnessSettings) => void
}) {
  const queryClient = useQueryClient()
  const status = useCodeIndexStatus(workspaceId)
  const { busy, error, done, run } = useOutcome()
  const { enabled, linkProjects } = settings.agent.codeIndex ?? { enabled: true, linkProjects: true }
  const save = (next: { enabled: boolean; linkProjects: boolean }) =>
    void run(async () => {
      onChange(await setAgentSettings(workspaceId, { codeIndex: next }))
      await queryClient.invalidateQueries({ queryKey: codeIndexKey(workspaceId) })
      return "Saved."
    })
  const reindex = (projectId?: string) =>
    void run(async () => {
      queryClient.setQueryData(codeIndexKey(workspaceId), await reindexCode(workspaceId, projectId))
      return projectId ? "Reindexing." : "Reindexing every project."
    })

  const data = status.data
  return (
    <SettingsSection
      icon={ScanSearchIcon}
      title="Code index"
      description={
        <>
          Indexes each project&apos;s main branch into a graph of its symbols and calls, and gives every agent -- the
          built-in agent, Claude Code, Codex and OMP -- read-only <code>code_*</code> tools to search it, so they find the
          right file and line before reading. Sessions see their own edits on top. Nothing leaves this server.
        </>
      }
      bare
    >
      {data && !data.available && (
        <p className="text-muted-foreground mt-4 text-sm">The code index is unavailable on this server: {data.unavailableReason}.</p>
      )}
      <div className="mt-4 flex flex-col gap-3">
        <label className="flex items-center gap-2 text-sm">
          <Switch
            checked={enabled}
            disabled={!manages || busy}
            onCheckedChange={(checked) => save({ enabled: checked, linkProjects })}
            aria-label="Index this workspace's code"
          />
          Index this workspace&apos;s code
        </label>
        {data?.linkable && (
          <label className="flex items-center gap-2 text-sm">
            <Switch
              checked={linkProjects}
              disabled={!manages || busy || !enabled}
              onCheckedChange={(checked) => save({ enabled, linkProjects: checked })}
              aria-label="Link projects"
            />
            Link projects: find where one project calls another&apos;s API, topics or RPCs
          </label>
        )}
      </div>
      {!manages && <p className="text-muted-foreground mt-3 text-xs">Only an owner or admin can change these switches.</p>}

      <div className="mt-4">
        {status.isPending ? (
          <CodeIndexRowsSkeleton />
        ) : status.isError ? (
          <p className="text-danger text-sm">{status.error instanceof Error ? status.error.message : "Could not load the code index."}</p>
        ) : data && data.projects.length === 0 ? (
          <p className="text-muted-foreground text-sm">No projects yet.</p>
        ) : data ? (
          <ul className="divide-border border-border divide-y rounded-md border" aria-label="Indexed projects">
            {data.projects.map((project) => (
              <ProjectRow
                key={project.projectId}
                project={project}
                canReindex={canWrite && data.available && data.enabled && !busy}
                onReindex={() => reindex(project.projectId)}
              />
            ))}
          </ul>
        ) : null}
      </div>
      {data && data.available && data.enabled && canWrite && data.projects.length > 1 && (
        <Button className="mt-3" variant="outline" size="sm" disabled={busy} onClick={() => reindex()}>
          <RefreshCwIcon />
          Reindex all
        </Button>
      )}
      {data?.linkable && data.linkProjects && (
        <p className="text-muted-foreground mt-3 text-xs">
          Linking projects: {data.cross.state === "never" ? "not run yet" : data.cross.state}
          {data.cross.ranAt ? ` · last run ${when(data.cross.ranAt)}` : ""}
          {data.cross.edges != null ? ` · ${data.cross.edges} link${data.cross.edges === 1 ? "" : "s"}` : ""}
        </p>
      )}
      <Outcome error={error} done={done} />
    </SettingsSection>
  )
}

function ProjectRow({ project, canReindex, onReindex }: { project: CodeIndexProjectStatus; canReindex: boolean; onReindex: () => void }) {
  const failure = errorText(project.lastError)
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm" data-testid="code-index-project">
      <span className="min-w-0 flex-1 truncate font-medium">{project.name}</span>
      <CodeIndexStateBadge state={project.state} progress={project.progress} />
      <span className="text-muted-foreground text-xs tabular-nums">
        {project.nodes != null ? `${project.nodes.toLocaleString()} symbols · ${(project.edges ?? 0).toLocaleString()} edges · ` : ""}
        {project.indexedSha ? `${project.indexedSha.slice(0, 7)} · ` : ""}
        {when(project.indexedAt)}
      </span>
      <Button variant="ghost" size="sm" disabled={!canReindex || busyState(project.state)} onClick={onReindex} aria-label={`Reindex ${project.name}`}>
        <RefreshCwIcon />
        Reindex
      </Button>
      {failure && (project.state === "error" || project.state === "stale") && (
        <p className="text-muted-foreground w-full text-xs">
          Last index failed: {failure}
          {project.state === "stale" ? " The previous index is still answering." : ""}
        </p>
      )}
    </li>
  )
}

function CodeIndexRowsSkeleton() {
  return (
    <div className="border-border divide-border divide-y rounded-md border" aria-hidden>
      {[0, 1].map((i) => (
        <div key={i} className="flex items-center gap-3 px-3 py-2">
          <Skeleton className="h-4 w-32" />
          <Skeleton className="h-5 w-14" />
          <Skeleton className="ml-auto h-3 w-40" />
        </div>
      ))}
    </div>
  )
}

/**
 * The links the code index found between the workspace's projects, by
 * contract: what a caller in one project asks and which handler in another
 * answers. Each end opens the file. This is how a person checks that the
 * linking is real.
 */
export function ProjectLinksSection({ workspaceId, workspaceHash }: { workspaceId: string; workspaceHash: string }) {
  const status = useCodeIndexStatus(workspaceId)
  const show = Boolean(status.data?.available && status.data.enabled && status.data.linkable && status.data.linkProjects)
  const links = useQuery({
    queryKey: [...codeLinksKey(workspaceId), status.data?.cross.ranAt ?? null],
    queryFn: () => fetchCodeLinks(workspaceId),
    enabled: show,
  })
  if (!show) return null

  const groups = new Map<string, CodeLink[]>()
  for (const link of links.data?.links ?? []) groups.set(link.contract, [...(groups.get(link.contract) ?? []), link])

  return (
    <SettingsSection
      icon={NetworkIcon}
      title="Project links"
      description="Where one project of this workspace calls another, as the code index sees it. Agents read the same links with code_links."
      bare
    >
      <div className="mt-4">
        {links.isPending ? (
          <CodeIndexRowsSkeleton />
        ) : links.isError ? (
          <p className="text-danger text-sm">{links.error instanceof Error ? links.error.message : "Could not load the links."}</p>
        ) : groups.size === 0 ? (
          <p className="text-muted-foreground text-sm">
            No links found yet. They appear once two projects are indexed and one calls the other over HTTP, gRPC, GraphQL, tRPC, a
            queue or a channel.
          </p>
        ) : (
          <ul className="flex flex-col gap-3" aria-label="Project links">
            {[...groups].map(([contract, list]) => (
              <li key={contract}>
                <p className="font-mono text-sm font-medium">{contract}</p>
                <ul className="mt-1 flex flex-col gap-1">
                  {list.map((link, i) => (
                    <li key={i} className="text-muted-foreground flex flex-wrap items-center gap-x-2 text-xs">
                      <LinkEnd workspaceHash={workspaceHash} end={link.from} />
                      <span aria-hidden>→</span>
                      <LinkEnd workspaceHash={workspaceHash} end={link.to} />
                    </li>
                  ))}
                </ul>
              </li>
            ))}
            {links.data?.truncated && <li className="text-muted-foreground text-xs">More links than shown; agents can narrow with code_links.</li>}
          </ul>
        )}
      </div>
    </SettingsSection>
  )
}

/** One end of a link: opens its project, and the file in the files column. */
function LinkEnd({ workspaceHash, end }: { workspaceHash: string; end: CodeLinkEnd }) {
  const router = useTransitionRouter()
  const { projects } = useShell()
  const { openFiles, openFile } = useFilesPanel()
  const project = projects.find((p) => p.id === end.projectId)
  const label = `${end.file}${end.line ? `:${end.line}` : ""}`
  return (
    <button
      type="button"
      className="hover:text-foreground focus-visible:ring-ring rounded-sm font-mono underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:outline-none disabled:no-underline"
      disabled={!project}
      title={`${end.symbol} in ${end.projectName}`}
      onClick={() => {
        if (!project) return
        router.push(projectHref(workspaceHash, "project", project.hash))
        openFiles(project)
        openFile(end.file)
      }}
    >
      <span className="text-foreground">{end.projectName}</span> {label}
    </button>
  )
}

/**
 * The session header's quiet note of the project's code index: whether the
 * session's agent has the `code_*` tools to lean on.
 */
export function CodeIndexIndicator({ workspaceId, projectId }: { workspaceId: string; projectId: string }) {
  const status = useCodeIndexStatus(workspaceId)
  if (status.isPending) return <Skeleton className="size-3 shrink-0 rounded-full" aria-hidden />
  const data = status.data
  if (!data) return null
  const project = data.projects.find((p) => p.projectId === projectId)
  const off = !data.available || !data.enabled || !project || project.state === "disabled" || project.state === "none" || project.state === "error"
  const label = off ? "off" : project.state === "ready" || project.state === "stale" ? "ready" : project.indexedAt ? "ready, updating" : "building"
  return (
    <span className="text-text-subtle flex shrink-0 items-center" title={`Code index: ${label}`} data-testid="code-index-indicator" data-state={label}>
      {off ? <ScanIcon className="size-3" aria-hidden /> : <ScanSearchIcon className="size-3" aria-hidden />}
      <span className="sr-only">Code index: {label}</span>
    </span>
  )
}
