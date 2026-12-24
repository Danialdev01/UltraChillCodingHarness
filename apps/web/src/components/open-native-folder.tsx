"use client"

import { useState } from "react"
import { FolderOpenIcon } from "lucide-react"
import { SyncScope, SyncDestination } from "./native-sync"
import { Input } from "@/components/ui/input"
import { Button } from "@/components/ui/button"
import { desktopBridge, peerBridge, shellError, useDesktop, useDesktopSide } from "@/lib/native-client"

export function OpenNativeFolder({ workspaceId, disabled, onOpened, onOpenedElsewhere }: {
  workspaceId: string
  disabled: boolean
  onOpened: (hash: string) => void
  /** It opened on this computer's page of the app, not on this one. */
  onOpenedElsewhere?: () => void
}) {
  const { data } = useDesktop()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [gitInit, setGitInit] = useState(false)
  const [sync, setSync] = useState(false)
  const [workspace, setWorkspace] = useState("")
  const [created, setCreated] = useState("")
  const [source, setSource] = useState("Existing folder")
  const [name, setName] = useState("")
  const [repository, setRepository] = useState("")
  const existing = source === "Existing folder"
  const github = source === "GitHub"
  const cloning = github || source === "Git URL"
  const remote = github ? "https://github.com/" + repository.trim() : repository.trim()
  const suggested = cloning ? remote.split(/[/:]/).pop()?.replace(/\.git$/, "") : ""
  const folder = name.trim() || suggested
  const side = useDesktopSide()
  const onCloud = side === "cloud"
  if (!onCloud && (!data || !desktopBridge()?.openFolder)) return null
  async function open() {
    if (onCloud) {
      // The shell picks the folder and shows it on this computer's page.
      setBusy(true)
      setError("")
      await peerBridge()?.openLocalFolder({ gitInit }).then((opened) => opened && onOpenedElsewhere?.(), (cause: unknown) => setError(shellError(cause)))
      setBusy(false)
      return
    }
    const shell = desktopBridge()
    if (!shell) return
    setBusy(true)
    setError("")
    try {
      if (!existing && !folder) throw new Error("Enter a folder name.")
      if (cloning && !repository.trim()) throw new Error("Enter a repository.")
      if (github && !/^[\w.-]+\/[\w.-]+$/.test(repository.trim())) throw new Error("Enter a GitHub repository as owner/repository.")
      const path = await shell.pickFolder()
      if (!path) return
      const result = await shell.openFolder({
        workspaceId, path, gitInit: !cloning && gitInit,
        create: !existing && folder ? { name: folder, remote: cloning ? remote : undefined } : undefined,
      })
      if (!result.hash) throw new Error("The folder could not be opened.")
      if (sync && shell.nativeSync) {
        setCreated(result.hash)
        await shell.nativeSync(result.hash, "enable", workspace)
      }
      onOpened(result.hash)
    } catch (cause) {
      setError(shellError(cause))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="space-y-3 text-xs">
      {!onCloud && desktopBridge()?.canCreateFolder && (
        <div className="grid grid-cols-2 gap-2">
          {["Existing folder", "Empty project", "GitHub", "Git URL"].map((option) => (
            <Button key={option} type="button" disabled={disabled || busy} aria-pressed={source === option}
              variant={source === option ? "default" : "outline"}
              onClick={() => { setSource(option); setRepository(""); setError("") }}>
              {option}
            </Button>
          ))}
        </div>
      )}
      {cloning && (
        <label className="grid gap-1.5">
          {github ? "GitHub repository" : "HTTPS or SSH repository URL"}
          <Input value={repository} disabled={disabled || busy} placeholder={github ? "owner/repository" : "git@example.com:team/project.git"}
            onChange={(event) => setRepository(event.target.value)} />
        </label>
      )}
      {!existing && (
        <label className="grid gap-1.5">
          New folder name
          <Input value={name} disabled={disabled || busy} placeholder={suggested || "my-project"}
            onChange={(event) => setName(event.target.value)} />
        </label>
      )}
      <p className="text-muted-foreground">
        {existing ? "Work directly in a folder on this computer." : "Choose a parent folder. A new directory will be created inside it."}
        {cloning && " Private repositories use your local Git credentials."}
      </p>
      {!cloning && (
        <label className="flex items-center gap-2">
          <input type="checkbox" disabled={disabled || busy} checked={gitInit} onChange={(event) => setGitInit(event.target.checked)} />
          Initialize Git if the folder has no repository
        </label>
      )}
      {!onCloud && data?.device && desktopBridge()?.nativeSync && !created && (
        <>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={sync} disabled={busy || data.online === false} onChange={(event) => setSync(event.target.checked)} />
            Enable cloud file sync
          </label>
          {sync && <><SyncScope /><SyncDestination value={workspace} onChange={setWorkspace} /></>}
        </>
      )}
      {created ? <Button type="button" disabled={busy} onClick={() => onOpened(created)}>Open local project</Button> :
      <Button type="button" className="w-full" disabled={disabled || busy || (sync && !workspace)} onClick={() => void open()}>
        <FolderOpenIcon /> {busy ? "Working…" : existing ? "Open folder" : cloning ? "Choose destination and clone" : "Choose destination and create"}
      </Button>}
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </div>
  )
}
