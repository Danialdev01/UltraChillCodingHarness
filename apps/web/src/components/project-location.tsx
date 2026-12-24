"use client"

import { useState } from "react"
import { CloudIcon, LaptopIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { peerBridge, shellError, useDesktopSide } from "@/lib/native-client"

export function ProjectLocation({ disabled, onClose }: { disabled: boolean; onClose: () => void }) {
  const side = useDesktopSide()
  const [switching, setSwitching] = useState(false)
  const [error, setError] = useState("")
  if (!side) return null
  const shell = peerBridge()
  if (!shell?.createPeerProject) {
    return <p className="text-muted-foreground text-xs">Update UCCH Native to choose between local and cloud projects.</p>
  }
  async function switchSide() {
    setSwitching(true)
    try {
      await shell?.createPeerProject?.()
      onClose()
    } catch (cause) {
      setError(shellError(cause))
    } finally {
      setSwitching(false)
    }
  }
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium">Project location</legend>
      <div className="grid grid-cols-2 gap-2">
        {(["local", "cloud"] as const).map((location) => (
          <Button type="button" key={location} variant={side === location ? "secondary" : "outline"}
            disabled={disabled || switching} aria-pressed={side === location}
            onClick={() => { if (side !== location) void switchSide() }}>
            {location === "local" ? <><LaptopIcon />This device</> : <><CloudIcon />Cloud</>}
          </Button>
        ))}
      </div>
      {error && <p role="alert" className="text-destructive text-xs">{error}</p>}
    </fieldset>
  )
}
