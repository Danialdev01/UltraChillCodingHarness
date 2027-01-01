"use client"

import * as React from "react"

import { Skeleton } from "@/components/ui/skeleton"
import { useTheme } from "@/components/theme-provider"
import {
  drawioEmbedUrl,
  drawioLoadMermaidMessage,
  drawioLoadMessage,
  drawioOrigin,
  drawioSavedMessage,
  parseDrawioMessage,
} from "@/lib/drawio-protocol"

/** How long the diagram must sit still before an autosave is written to disk. */
const AUTOSAVE_MS = 1200

/** How long the editor may take to start before the page says it is not answering. */
const START_MS = 20_000

/** How long it may take to draw Mermaid, and how long after the drawing has appeared its answer may still come. */
const IMPORT_MS = 30_000
const IMPORT_ANSWER_MS = 3_000

/** Mermaid to draw in place of what the editor holds; each new object is drawn once. */
export interface MermaidImport {
  source: string
}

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
 *
 * `mermaid` is turned into shapes by the editor itself and replaces the
 * drawing; the result is handed to `onImport`, not saved here.
 */
export function DrawioFile({
  server,
  text,
  onSave,
  onDirty,
  mermaid = null,
  onImport,
}: {
  /** The draw.io server's base URL. */
  server: string
  /** The file as the buffer holds it. */
  text: string
  onSave: (xml: string) => Promise<void> | void
  /** The drawing changed, and is not saved yet. */
  onDirty?: () => void
  mermaid?: MermaidImport | null
  /** What became of `mermaid`: the new drawing and the one it replaced, or why it could not be drawn. */
  onImport?: (result: { xml: string; previous: string } | { error: string }) => void
}) {
  const frame = React.useRef<HTMLIFrameElement>(null)
  const dark = useTheme().resolvedMode === "dark"
  const origin = React.useMemo(() => drawioOrigin(server), [server])
  // The theme is read once: changing the frame's URL would reload the editor
  // and throw away its undo history.
  const [src] = React.useState(() => drawioEmbedUrl(dark, server, "file"))
  const [ready, setReady] = React.useState(false)
  const [late, setLate] = React.useState(false)
  React.useEffect(() => {
    if (ready) return
    const handle = setTimeout(() => setLate(true), START_MS)
    return () => clearTimeout(handle)
  }, [ready])

  /** The XML the editor holds, as far as this side knows. */
  const shown = React.useRef(text)
  const pending = React.useRef<string | null>(null)
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const onSaveRef = React.useRef(onSave)
  onSaveRef.current = onSave
  const onDirtyRef = React.useRef(onDirty)
  onDirtyRef.current = onDirty
  const onImportRef = React.useRef(onImport)
  onImportRef.current = onImport
  /** The Mermaid last sent. */
  const sent = React.useRef<MermaidImport | null>(null)
  /** Set while its drawing is still to come: the timer that gives up on the answer. */
  const importing = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const settleImport = React.useCallback((xml: string | null, error?: string | null) => {
    if (importing.current) clearTimeout(importing.current)
    importing.current = null
    if (!xml) {
      onImportRef.current?.({ error: error ?? "the editor did not answer." })
      return
    }
    const previous = shown.current
    shown.current = xml
    onImportRef.current?.({ xml, previous })
  }, [])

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
          // An import reports its own drawing as a change, before it answers.
          // It is not an edit: wait for the answer, or do without a late one.
          if (importing.current) {
            clearTimeout(importing.current)
            importing.current = setTimeout(() => settleImport(message.xml), IMPORT_ANSWER_MS)
            break
          }
          if (message.xml === shown.current) break
          shown.current = message.xml
          pending.current = message.xml
          if (timer.current) clearTimeout(timer.current)
          timer.current = setTimeout(() => void flush(), AUTOSAVE_MS)
          onDirtyRef.current?.()
          break
        case "load":
          // Every load is answered; only Mermaid's brings something new.
          if (message.mermaid && importing.current) settleImport(message.xml || null, message.error)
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
  }, [origin, post, flush, settleImport])

  // Leaving the file, or the page, with a change not yet written: write it.
  React.useEffect(() => () => void flush(), [flush])

  // A text that did not come from the editor: show it there. Only a new one:
  // coming back to a hidden view runs this again, over an import not saved.
  const taken = React.useRef(text)
  React.useEffect(() => {
    if (!ready || text === taken.current) return
    taken.current = text
    if (text === shown.current) return
    shown.current = text
    pending.current = null
    if (timer.current) clearTimeout(timer.current)
    post(drawioLoadMessage(text))
  }, [text, ready, post])

  React.useEffect(() => {
    if (!ready || !mermaid || mermaid === sent.current) return
    sent.current = mermaid
    // An edit still waiting is written first: it is what an undo, or a failed import, goes back to.
    void flush()
    if (importing.current) clearTimeout(importing.current)
    importing.current = setTimeout(() => settleImport(null), IMPORT_MS)
    post(drawioLoadMermaidMessage(mermaid.source))
  }, [mermaid, ready, post, flush, settleImport])

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {!ready && <Skeleton className="absolute inset-0 rounded-none" />}
      {!ready && late && (
        <p role="status" className="text-muted-foreground absolute inset-x-0 top-1/3 z-10 px-6 text-center text-sm">
          The draw.io server at {origin} is not answering. An admin can set another under Settings → Admin → Integrations.
        </p>
      )}
      <iframe
        ref={frame}
        title="draw.io"
        src={src}
        className="min-h-0 w-full flex-1 border-0"
      />
    </div>
  )
}
