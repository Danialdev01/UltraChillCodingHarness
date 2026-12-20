"use client"

import { useState } from "react"
import { useMutation, useQuery } from "@tanstack/react-query"
import { CloudIcon, LaptopIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { changeSync, readSync, remoteControl, type SyncState, type SyncAction } from "@/lib/connect-api"
import { connectionNotice, desktopBridge, useDesktop } from "@/lib/native-client"
import type { Project, Workspace } from "@/lib/session"

export function runnerName(state: SyncState) {
  if (!state.runnerNodeId) return "Server"
  return state.devices.find((device) => device.nodeId === state.runnerNodeId)?.name ?? "Remote device"
}

function RemoteToggle({ hash }: { hash: string }) {
  const status = useQuery({ queryKey: ["remote-control", hash], queryFn: () => remoteControl(hash), networkMode: "always", retry: false })
  const update = useMutation({
    networkMode: "always",
    mutationFn: (enabled: boolean) => remoteControl(hash, enabled),
    onSuccess: async () => { await status.refetch() },
  })
  const error = update.error ?? status.error
  return (
    <div>
      <label className="flex items-center gap-2 font-medium">
        <input type="checkbox" checked={status.data?.enabled ?? false} disabled={!status.data || update.isPending}
          onChange={(event) => update.mutate(event.target.checked)} />
        Allow control from the web
      </label>
      <p className="text-muted-foreground mt-1">Your account can access files, sessions, Git and the terminal while this device is online.</p>
      {error && <p role="alert" className="text-destructive">{error.message}</p>}
    </div>
  )
}

export function ProjectDevices({ project, threadId, running, openFile, workspaces }: {
  project: Pick<Project, "hash" | "mode" | "workspaceId">
  threadId?: string
  running: boolean
  openFile: (path: string) => void
  workspaces: Pick<Workspace, "id" | "name">[]
}) {
  const shell = useDesktop()
  const info = shell.data
  const nodeId = info?.device?.nodeId
  const [workspace, setWorkspace] = useState(project.workspaceId ?? "")
  const [confirm, setConfirm] = useState<SyncAction | null>(null)
  const state = useQuery({
    queryKey: ["project-sync", project.hash, threadId],
    queryFn: () => readSync(project.hash, threadId),
    enabled: !!info || project.mode === "sync",
    refetchInterval: (query) => query.state.data?.mode === "sync" ? 10_000 : false,
    retry: false,
    networkMode: "always",
  })
  const update = useMutation({
    networkMode: "always",
    mutationFn: async (action: SyncAction | "sign-in" | "pick") => {
      if (action === "sign-in") {
        const result = await desktopBridge()?.signIn()
        if (!result?.ok) throw new Error(result?.error ?? "Sign-in cancelled.")
        await shell.refetch()
      } else if (action === "pick") {
        const localPath = await desktopBridge()?.pickFolder()
        if (localPath && nodeId) await changeSync(project.hash, { action: "clone", nodeId, localPath })
      } else {
        await changeSync(project.hash, action)
      }
    },
    onSuccess: async () => { setConfirm(null); await state.refetch() },
  })
  const sync = state.data
  const mode = sync?.mode ?? project.mode ?? "cloud"
  if (!info && mode === "cloud") return null
  const local = sync?.devices.find((device) => device.nodeId === nodeId && device.state !== "detached")
  const conflicts = sync?.conflicts ?? []
  const notice = info && connectionNotice(info)
  const error = update.error ?? state.error
  const offline = info?.online === false
  const Icon = mode === "native" ? LaptopIcon : CloudIcon
  return (
    <div className="@container bg-background mx-auto w-full max-w-3xl shrink-0 border-b px-3 py-1.5 text-xs">
      <details>
        <summary className="cursor-pointer py-1">
          <Icon className="mx-1 inline size-3.5" />
          <span className="font-medium capitalize">{mode}</span>
          {mode === "native" && info?.device && <span> on {info.device.name}</span>}
          {mode === "sync" && sync && <span> · {runnerName(sync)}{local && ` · ${local.state.replaceAll("_", " ")}`}</span>}
          {conflicts.length > 0 && <span className="text-destructive whitespace-nowrap"> · Conflicts ({conflicts.length})</span>}
        </summary>
        <div className="max-h-[40dvh] space-y-3 overflow-auto py-2">
          {mode === "native" && info && <RemoteToggle hash={project.hash} />}
          {info && (!nodeId || info.loginExpired) && <Button size="sm" disabled={offline || update.isPending} onClick={() => update.mutate("sign-in")}>Sign in</Button>}
          {mode === "sync" && sync?.devices.map((device) => (
            <p key={device.nodeId} className="break-words">{device.name} · <span className="capitalize">{device.state.replaceAll("_", " ")}</span>
              {device.behind != null && ` (${device.behind} files)`}</p>
          ))}
          <fieldset disabled={update.isPending || offline} className="grid min-w-0 grid-cols-2 items-stretch gap-2 @md:flex @md:flex-wrap disabled:cursor-not-allowed">
            {mode === "native" && nodeId && <>
              <label className="grid min-w-0 gap-1">Cloud workspace
                <select className="bg-background max-w-full rounded-md border p-1.5" value={workspace} onChange={(event) => setWorkspace(event.target.value)}>
                  <option value="">Choose workspace</option>
                  {workspaces.map((w) => <option value={w.id} key={w.id}>{w.name}</option>)}
                </select>
              </label>
              <Button size="sm" className="h-auto min-h-7 whitespace-normal" disabled={!workspaces.some((w) => w.id === workspace)} onClick={() => setConfirm({ action: "enable", nodeId, workspaceId: workspace })}>Turn on cloud sync</Button>
            </>}
            {mode !== "native" && nodeId && !local && sync && <Button size="sm" onClick={() => update.mutate("pick")}>Clone to this device</Button>}
            {mode === "sync" && threadId && sync && <>
              {local && nodeId && <Button size="sm" disabled={running || sync.runnerNodeId === nodeId} onClick={() => update.mutate({ action: "runner", nodeId, threadId })}>Run here</Button>}
              <Button size="sm" disabled={running || (!sync.runnerNodeId && !sync.interrupted)} onClick={() => update.mutate({ action: "runner", nodeId: null, threadId })}>Run on server</Button>
              {running && <span>Switch after this turn finishes.</span>}
            </>}
            {nodeId && local && mode === "sync" && <>
              <Button size="sm" variant="outline" disabled={running} onClick={() => setConfirm({ action: "detach", nodeId })} className="h-auto min-h-7">Detach</Button>
              <Button size="sm" className="h-auto min-h-7 whitespace-normal" variant="outline" disabled={running} onClick={() => setConfirm({ action: "remove", nodeId })}>Remove from this device</Button>
            </>}
          </fieldset>
          {conflicts.map(({ path, conflictPath }) => (
            <div key={conflictPath} className="space-y-2 border-t pt-2">
              <p className="break-all font-mono">{path}</p>
              <div className="grid grid-cols-2 gap-2 @md:flex">
                <Button size="sm" variant="outline" onClick={() => openFile(conflictPath)}>Open</Button>
                {(["mine", "theirs", "discard"] as const).map((action) => (
                  <Button key={action} size="sm" variant="outline" disabled={update.isPending || offline}
                    onClick={() => setConfirm({ action, conflictPath })}>{action === "discard" ? "Discard" : "Keep " + action}</Button>
                ))}
              </div>
            </div>
          ))}
          {confirm && <div className="space-y-2 rounded-md border p-3">
            <p className="break-all">{confirm.action === "enable" ? "Upload files, Git history and sessions to the selected workspace?" :
              confirm.action === "detach" ? "Keep the local copy and archive the cloud copy for 30 days?" :
              confirm.action === "remove" ? "Remove this device’s clone and keep the cloud copy?" :
              "conflictPath" in confirm && `${confirm.action === "discard" ? "Discard" : "Keep " + confirm.action} for ${confirm.conflictPath}?`}</p>
            <Button size="sm" disabled={update.isPending || offline} onClick={() => update.mutate(confirm)}>Confirm</Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirm(null)}>Cancel</Button>
          </div>}
          {error && <p role="alert" className="text-destructive">{error.message}</p>}
        </div>
      </details>
      <div role="status" className="text-muted-foreground">
        {notice && <p>{notice}</p>}
        {info?.outboxFull && <p>Offline storage is full. Only the newest changes are kept.</p>}
        {sync?.interrupted && <p>Interrupted on {runnerName(sync)}. Wait for the device or choose Run on server.</p>}
      </div>
    </div>
  )
}
