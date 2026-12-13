"use client"

import * as React from "react"

import { Button } from "@/components/ui/button"
import { fetchCollaboraEditor, type CollaboraEditor } from "@/lib/collabora"
import type { ProjectTarget } from "@/lib/project-target"

import { OfficeLoading } from "./office-file"

/**
 * A document open in Collabora Online. The access token is posted to the
 * editor's page as a form field rather than put in its URL, as WOPI asks, so
 * it stays out of Collabora's logs and the browser's history. Collabora
 * saves through the server as the document is edited.
 */
export default function CollaboraFrame({ target, path }: { target: ProjectTarget; path: string }) {
  const [editor, setEditor] = React.useState<CollaboraEditor | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [attempt, setAttempt] = React.useState(0)
  const form = React.useRef<HTMLFormElement>(null)
  const frameName = `collabora-${React.useId().replace(/[^a-zA-Z0-9_-]/g, "")}`

  React.useEffect(() => {
    const controller = new AbortController()
    setEditor(null)
    void fetchCollaboraEditor(target, path, controller.signal).then(
      (next) => {
        if (!controller.signal.aborted) setEditor(next)
      },
      (reason) => {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason))
      },
    )
    return () => controller.abort()
  }, [target, path, attempt])

  // Posted once the form for this token is in the page.
  React.useEffect(() => {
    if (editor) form.current?.submit()
  }, [editor])

  if (error) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-sm">
        <p role="alert">{error}</p>
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            setError(null)
            setAttempt((current) => current + 1)
          }}
        >
          Retry
        </Button>
      </div>
    )
  }
  if (!editor) return <OfficeLoading />

  return (
    <>
      <form ref={form} action={editor.url} method="post" target={frameName} className="hidden">
        <input type="hidden" name="access_token" value={editor.accessToken} />
        <input type="hidden" name="access_token_ttl" value={String(editor.accessTokenTtl)} />
      </form>
      <iframe
        name={frameName}
        title={`${path.split("/").pop()} in Collabora`}
        className="min-h-0 w-full flex-1 border-0 bg-white"
        allow="clipboard-read; clipboard-write; fullscreen"
        allowFullScreen
      />
    </>
  )
}
