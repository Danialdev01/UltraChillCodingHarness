"use client"

import { useState } from "react"
import { FolderOpenIcon } from "lucide-react"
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
      const path = await shell.pickFolder()
      if (!path) return
      const result = await shell.openFolder({ workspaceId, path, gitInit })
      if (!result.hash) throw new Error("The folder could not be opened.")
      onOpened(result.hash)
    } catch (cause) {
      setError(shellError(cause))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="mb-4 space-y-2 border-b pb-4 text-xs">
      <Button type="button" variant="outline" disabled={disabled || busy} onClick={() => void open()}>
        <FolderOpenIcon /> Open folder
      </Button>
      <p className="text-muted-foreground">Work directly in a folder on this computer. Files stay here until you import it to the cloud.</p>
      <label className="flex items-center gap-2">
        <input type="checkbox" disabled={disabled || busy} checked={gitInit} onChange={(event) => setGitInit(event.target.checked)} />
        Initialize Git if the folder has no repository
      </label>
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </div>
  )
}
