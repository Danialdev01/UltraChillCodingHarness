"use client"

import { readSync } from "@/lib/connect-api"
import { useProjectHref, useShell } from "@/lib/workspace-context"
import { TransitionLink } from "@/lib/view-transitions"
import * as React from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { ArrowRightLeftIcon, CopyIcon, FolderXIcon, Loader2Icon, RefreshCwIcon, ServerIcon, TrashIcon, TruckIcon } from "lucide-react"

import { ListRowsSkeleton } from "@/components/page-skeletons"
import { Outcome, useOutcome } from "@/components/settings-outcome"
import { SettingsRow, SettingsSection } from "@/components/layout/settings-section"
import { Button } from "@/components/ui/button"
import { NativeSelect } from "@/components/ui/native-select"
import {
  REPLICA_STATE_LABELS,
  discardConflicts,
  getPlacement,
  moveWorkspace,
  resync,
  setSecondary,
  switchOver,
  type PlacementView,
} from "@/lib/placement-api"
import { qk } from "@/lib/query-keys"
import { formatBytes } from "@/lib/servers-api"
import type { Workspace } from "@/lib/session"

/**
 * Workspace settings → Placement (plan10 D3, G2, G5): the server the
 * workspace lives on, its second copy and how fresh that is, moving it,
 * switching over, and the conflict folders a returning server left.
 */
export function WorkspacePlacementSettings({ workspace }: { workspace: Workspace }) {
  const manages = workspace.permissions.includes("workspace.manage")
  const query = useQuery({
    queryKey: qk.placement.one(workspace.id),
    queryFn: () => getPlacement(workspace.id),
    enabled: manages,
    // A move reports as it goes; between them, a slow poll keeps the lag fresh.
    refetchInterval: (q) => (q.state.data && q.state.data.placementState !== "ok" && q.state.data.placementState !== "degraded" ? 2_000 : 15_000),
  })
  if (!manages) return <SettingsSection icon={ServerIcon} title="Placement" description="Only an owner or admin can move this workspace." />
  if (query.error) return <p className="text-destructive text-sm">{query.error.message}</p>
  if (!query.data) return <ListRowsSkeleton rows={4} className="flex flex-col gap-2" />
  return <Placement workspace={workspace} view={query.data} />
}

function Placement({ workspace, view }: { workspace: Workspace; view: PlacementView }) {
  const qc = useQueryClient()
  const refresh = () => qc.invalidateQueries({ queryKey: qk.placement.one(workspace.id) })
  const busy = view.placementState === "moving" || view.placementState === "failing_over"
  const shell = useShell()
  const synced = shell.workspace?.id === workspace.id ? shell.projects.filter((p) => p.mode === "sync") : []
  const secondaryReplica = view.replicas.find((r) => r.nodeId === view.secondary?.nodeId)
  return (
    <div className="flex flex-col gap-8">
      <SettingsSection icon={ServerIcon} title="Where it lives">
        <SettingsRow
          label="Server"
          description={view.primary.online ? "Its files, terminals and agents run here." : "This server is offline: the workspace cannot be used until it is back."}
        >
          <span className="text-sm font-medium">{view.primary.name}</span>
          {!view.primary.online && <span className="text-destructive text-xs">offline</span>}
        </SettingsRow>
        {view.progress && view.progress.phase !== "done" && (
          <SettingsRow label={view.progress.phase === "failed" ? "Last move failed" : "In progress"}>
            <span className={`flex items-center gap-1.5 text-sm ${view.progress.phase === "failed" ? "text-destructive" : "text-muted-foreground"}`}>
              {view.progress.phase !== "failed" && <Loader2Icon className="size-3.5 animate-spin" />}
              {view.progress.message}
            </span>
          </SettingsRow>
        )}
        {view.progress?.phase === "done" && (
          <SettingsRow label="Last change">
            <span className="text-muted-foreground text-sm">{view.progress.message}</span>
          </SettingsRow>
        )}
        <Move workspace={workspace} view={view} disabled={busy} onStarted={refresh} />
      </SettingsSection>

      <SettingsSection
        icon={CopyIcon}
        title="Second copy"
        description="A second server keeps a copy, a minute behind at most. If the first goes offline for 30 seconds, the workspace switches to the copy on its own."
      >
        <Secondary workspace={workspace} view={view} disabled={busy} onChanged={refresh} />
        {view.secondary && secondaryReplica && (
          <SettingsRow
            label={REPLICA_STATE_LABELS[secondaryReplica.state]}
            description={
              <>
                {secondaryReplica.lastSyncedAt ? `Last copied ${new Date(secondaryReplica.lastSyncedAt).toLocaleString()}` : "Not copied yet"}
                {secondaryReplica.lagBytes > 0 ? ` · ${formatBytes(secondaryReplica.lagBytes)} waiting` : ""}
                {secondaryReplica.error ? ` · ${secondaryReplica.error}` : ""}
              </>
            }
          >
            <SecondaryActions workspace={workspace} disabled={busy || !view.secondary.online} onDone={refresh} />
          </SettingsRow>
        )}
      </SettingsSection>

      {synced.length > 0 && (
        <SettingsSection icon={CopyIcon} title="Synced projects" description="Open a project to review conflicting files and choose which changes to keep.">
          {synced.map((project) => <SyncedProject key={project.hash} hash={project.hash} name={project.name} />)}
        </SettingsSection>
      )}
      {view.conflicts.length > 0 && <Conflicts workspace={workspace} view={view} onChanged={refresh} />}
    </div>
  )
}

function Move({ workspace, view, disabled, onStarted }: { workspace: Workspace; view: PlacementView; disabled: boolean; onStarted: () => void }) {
  const choices = view.servers.filter((s) => s.nodeId !== view.primary.nodeId)
  const [target, setTarget] = React.useState("")
  const { busy, error, done, run } = useOutcome()
  const chosen = choices.find((c) => c.nodeId === target)
  return (
    <SettingsRow
      label="Move to another server"
      htmlFor="placement-move"
      description={
        chosen?.primaryRefusal ??
        "Takes a backup, copies everything, waits for running agents to finish, copies the last changes and switches. The old copy is removed a day later."
      }
    >
      <NativeSelect id="placement-move" value={target} onChange={setTarget} disabled={disabled}>
        <option value="">Choose a server</option>
        {choices.map((c) => (
          <option key={c.nodeId} value={c.nodeId} disabled={Boolean(c.primaryRefusal)}>
            {c.name}
            {c.online ? "" : " (offline)"}
          </option>
        ))}
      </NativeSelect>
      <Button
        disabled={disabled || busy || !chosen || Boolean(chosen.primaryRefusal)}
        onClick={() =>
          void run(async () => {
            await moveWorkspace(workspace.id, target)
            onStarted()
            return "Moving: follow it above."
          })
        }
      >
        <TruckIcon className="size-4" />
        Move
      </Button>
      <Outcome error={error} done={done} />
    </SettingsRow>
  )
}

function Secondary({ workspace, view, disabled, onChanged }: { workspace: Workspace; view: PlacementView; disabled: boolean; onChanged: () => void }) {
  const choices = view.servers.filter((s) => s.nodeId !== view.primary.nodeId)
  const [value, setValue] = React.useState(view.secondary?.nodeId ?? "")
  const { busy, error, done, run } = useOutcome()
  const chosen = choices.find((c) => c.nodeId === value)
  const changed = value !== (view.secondary?.nodeId ?? "")
  return (
    <SettingsRow
      label="Second server"
      htmlFor="placement-secondary"
      description={chosen?.secondaryRefusal ?? "A desktop that sleeps cannot be the second server."}
    >
      <NativeSelect id="placement-secondary" value={value} onChange={setValue} disabled={disabled}>
        <option value="">None</option>
        {choices.map((c) => (
          <option key={c.nodeId} value={c.nodeId} disabled={Boolean(c.secondaryRefusal)}>
            {c.name}
            {c.online ? "" : " (offline)"}
          </option>
        ))}
      </NativeSelect>
      <Button
        variant="outline"
        disabled={disabled || busy || !changed || Boolean(chosen?.secondaryRefusal)}
        onClick={() =>
          void run(async () => {
            await setSecondary(workspace.id, value || null)
            onChanged()
            return value ? "Copying now." : "No second copy."
          })
        }
      >
        Save
      </Button>
      <Outcome error={error} done={done} />
    </SettingsRow>
  )
}

function SecondaryActions({ workspace, disabled, onDone }: { workspace: Workspace; disabled: boolean; onDone: () => void }) {
  const { busy, error, run } = useOutcome()
  return (
    <>
      <Button
        variant="outline"
        disabled={disabled || busy}
        onClick={() =>
          void run(async () => {
            await switchOver(workspace.id)
            onDone()
            return "Switching over."
          })
        }
      >
        <ArrowRightLeftIcon className="size-4" />
        Switch over
      </Button>
      <Button
        variant="ghost"
        disabled={disabled || busy}
        onClick={() =>
          void run(async () => {
            await resync(workspace.id)
            onDone()
            return "Copying again."
          })
        }
      >
        <RefreshCwIcon className="size-4" />
        Resync
      </Button>
      {error && <span className="text-destructive text-xs">{error}</span>}
    </>
  )
}

function Conflicts({ workspace, view, onChanged }: { workspace: Workspace; view: PlacementView; onChanged: () => void }) {
  const { error, run } = useOutcome()
  return (
    <SettingsSection
      icon={FolderXIcon}
      title="Kept after an outage"
      description="Files a server changed while it was cut off, saved beside the workspace's own instead of overwriting them. Open them from the file tree, keep what you need, then discard the folder."
    >
      {view.conflicts.map((c) => (
        <SettingsRow key={`${c.root}/${c.folder}`} label={<code className="text-xs">{`${c.root}/.ucch-conflicts/${c.folder}`}</code>} description={`${c.files} files`}>
          <Button
            variant="ghost"
            onClick={() =>
              void run(async () => {
                await discardConflicts(workspace.id, c.root, c.folder)
                onChanged()
                return "Discarded."
              })
            }
          >
            <TrashIcon className="size-4" />
            Discard
          </Button>
        </SettingsRow>
      ))}
      {error && <p className="text-destructive px-4 pb-3 text-sm">{error}</p>}
    </SettingsSection>
  )
}

function SyncedProject({ hash, name }: { hash: string; name: string }) {
  const hrefOf = useProjectHref()
  const { data, error } = useQuery({
    queryKey: ["project-sync", hash, undefined],
    queryFn: () => readSync(hash),
    refetchInterval: 15_000,
    retry: false,
  })
  return (
    <SettingsRow label={name} description={error ? error.message : data?.conflicts.length
      ? data.conflicts.map(({ path }) => path).join(", ")
      : data ? "No conflicts" : "Checking sync…"}>
      <TransitionLink href={hrefOf(hash)} className="text-sm underline underline-offset-4">
        {data?.conflicts.length ? `Review conflicts (${data.conflicts.length})` : "Open project"}
      </TransitionLink>
    </SettingsRow>
  )
}
