"use client"

import * as React from "react"

import { Skeleton } from "@/components/ui/skeleton"
import { useTheme } from "@/components/theme-provider"
import {
  drawioEmbedUrl,
  drawioLoadMessage,
  drawioOrigin,
  drawioSavedMessage,
  parseDrawioMessage,
} from "@/lib/drawio-protocol"

/** How long the diagram must sit still before an autosave is written to disk. */
const AUTOSAVE_MS = 1200

/**
 * A `.drawio` file open in the file view, in the draw.io editor of the
 * server an admin set (Settings → Admin → Integrations).
 *
 * The editor runs in an `<iframe>` on that server and speaks the embed
 * protocol: it says `init`, we `load` the file's XML; it says `autosave` as
 * the diagram changes, and once it has been still a moment the XML is
 * written back; it says `save` (ctrl-S, or its Save button) and it is written
 * at once. A different text arriving from outside -- a save refused because
 * the agent changed the file, which reverts the buffer to what is on disk --
 * is loaded into the editor again.
 */
export function DrawioFile({
  server,
  text,
  onSave,
}: {
  /** The draw.io server's base URL. */
  server: string
  /** The file as the buffer holds it. */
  text: string
  onSave: (xml: string) => Promise<void> | void
}) {
  const frame = React.useRef<HTMLIFrameElement>(null)
  const dark = useTheme().resolvedMode === "dark"
  const origin = React.useMemo(() => drawioOrigin(server), [server])
  // The theme is read once: changing the frame's URL would reload the editor
  // and throw away its undo history.
  const [src] = React.useState(() => drawioEmbedUrl(dark, server, "file"))
  const [ready, setReady] = React.useState(false)

  /** The XML the editor holds, as far as this side knows. */
  const shown = React.useRef(text)
  const pending = React.useRef<string | null>(null)
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const onSaveRef = React.useRef(onSave)
  onSaveRef.current = onSave

  const post = React.useCallback(
    (message: string) => frame.current?.contentWindow?.postMessage(message, origin),
    [origin],
  )

  const flush = React.useCallback(async () => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
    const xml = pending.current
    pending.current = null
    if (xml === null) return
    await onSaveRef.current(xml)
    post(drawioSavedMessage())
  }, [post])

  React.useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow) return
      const message = parseDrawioMessage(event.data, event.origin, origin)
      if (!message) return
      switch (message.event) {
        case "init":
          setReady(true)
          post(drawioLoadMessage(shown.current))
          break
        case "autosave":
          if (message.xml === shown.current) break
          shown.current = message.xml
          pending.current = message.xml
          if (timer.current) clearTimeout(timer.current)
          timer.current = setTimeout(() => void flush(), AUTOSAVE_MS)
          break
        case "save":
          shown.current = message.xml
          pending.current = message.xml
          void flush()
          break
      }
    }
    window.addEventListener("message", onMessage)
    return () => window.removeEventListener("message", onMessage)
  }, [origin, post, flush])

  // Leaving the file, or the page, with a change not yet written: write it.
  React.useEffect(() => () => void flush(), [flush])

  // A text that did not come from the editor: show it there.
  React.useEffect(() => {
    if (!ready || text === shown.current) return
    shown.current = text
    pending.current = null
    if (timer.current) clearTimeout(timer.current)
    post(drawioLoadMessage(text))
  }, [text, ready, post])

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {!ready && <Skeleton className="absolute inset-0 rounded-none" />}
      <iframe
        ref={frame}
        title="draw.io"
        src={src}
        className="min-h-0 w-full flex-1 border-0"
      />
    </div>
  )
}
