"use client"

import { useMutation, useQuery } from "@tanstack/react-query"
import { useState } from "react"
import { Button } from "@/components/ui/button"
import { desktopBridge, shellError } from "@/lib/native-client"

export function SyncDestination({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  const query = useQuery({
    queryKey: ["native-sync-workspaces"],
    queryFn: async () => (await desktopBridge()?.cloudImport?.options())?.workspaces ?? [],
    retry: false,
  })
  return (
    <div className="space-y-2">
      <label className="grid gap-1">
        Cloud workspace
        <select className="bg-background min-w-0 rounded-md border p-2" value={value} onChange={(e) => onChange(e.target.value)}>
          <option value="">{query.isFetching ? "Checking workspaces…" : "Select workspace"}</option>
          {query.data?.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
        </select>
      </label>
      {query.error && <p role="alert">{shellError(query.error)}</p>}
    </div>
  )
}

export function SyncScope() {
  return <p className="text-muted-foreground">Two-way file sync shares working files with members of the selected workspace. Git history, Git-ignored files, .env files, .agent and local chats stay here. List additional private files in the root .ucchignore before enabling.</p>
}

export function NativeSync({ hash, offline }: { hash: string; offline: boolean }) {
  const [review, setReview] = useState(false)
  const [workspace, setWorkspace] = useState("")
  const status = useQuery({
    queryKey: ["native-sync", hash],
    queryFn: async () => desktopBridge()!.nativeSync!(hash, "status"),
    networkMode: "always",
    enabled: !offline,
    retry: false,
    refetchInterval: 15_000,
  })
  const update = useMutation({
    mutationFn: async (enable: boolean) => desktopBridge()!.nativeSync!(hash, enable ? "enable" : "disable", workspace),
    onSuccess: async () => { setReview(false); await status.refetch() },
  })
  const data = status.data
  const error = update.error ?? status.error
  return (
    <div className="space-y-2">
      <p>Cloud file sync · {offline ? "Offline" : data?.state.replaceAll("_", " ") ?? "Checking status"}</p>
      {!!data?.conflicts && <p>Review {data.conflicts} conflicting files in the cloud project. Both versions are saved.</p>}
      {error && <p role="alert" className="text-destructive">{shellError(error)}</p>}
      {status.error && <Button size="sm" onClick={() => void status.refetch()}>Retry</Button>}
      {data && !offline && (review ? <>
        {data.enabled ? <p>Both copies will remain. Future changes will stay separate.</p> : <>
          <SyncScope />
          {data.workspaceId ? <p>Resume sync with the previously linked cloud project.</p> : <SyncDestination value={workspace} onChange={setWorkspace} />}
        </>}
        <div className="flex gap-2">
          <Button size="sm" disabled={update.isPending || (!data.enabled && !data.workspaceId && !workspace)} onClick={() => update.mutate(!data.enabled)}>{data.enabled ? "Stop sync" : "Enable file sync"}</Button>
          <Button size="sm" variant="outline" disabled={update.isPending} onClick={() => setReview(false)}>Cancel</Button>
        </div>
      </> : <Button size="sm" variant="outline" onClick={() => setReview(true)}>{data.enabled ? "Disable file sync" : "Set up file sync"}</Button>)}
    </div>
  )
}
