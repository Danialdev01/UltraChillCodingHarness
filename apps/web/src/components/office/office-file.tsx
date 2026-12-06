"use client"

import * as React from "react"
import dynamic from "next/dynamic"
import { Loader2Icon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { fetchOfficeFile, saveOfficeFile, type OfficeKind } from "@/lib/office"
import type { ProjectTarget } from "@/lib/project-target"

export interface OfficeEditorProps {
  bytes: ArrayBuffer
  onSave: (serialize: () => Promise<ArrayBuffer | Uint8Array>) => Promise<boolean>
  saving: boolean
}

const WordEditor = dynamic(() => import("./word-editor"), { ssr: false, loading: OfficeLoading })
const ExcelEditor = dynamic(() => import("./excel-editor"), { ssr: false, loading: OfficeLoading })

export function OfficeLoading() {
  return (
    <div role="status" className="text-muted-foreground flex min-h-0 flex-1 items-center justify-center gap-2 p-8 text-sm">
      <Loader2Icon className="size-4 animate-spin" /> Opening file…
    </div>
  )
}

export default function OfficeFile({ target, path, kind }: { target: ProjectTarget; path: string; kind: OfficeKind }) {
  const [bytes, setBytes] = React.useState<ArrayBuffer | null>(null)
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [saveError, setSaveError] = React.useState<string | null>(null)
  const [attempt, setAttempt] = React.useState(0)
  const [saving, setSaving] = React.useState(false)
  const inFlight = React.useRef(false)
  const version = React.useRef<string | null>(null)

  React.useEffect(() => {
    const controller = new AbortController()
    void fetchOfficeFile(target, path, controller.signal).then(
      (file) => {
        if (controller.signal.aborted) return
        version.current = file.version
        setBytes(file.bytes)
      },
      (error) => {
        if (!controller.signal.aborted) setLoadError(error instanceof Error ? error.message : String(error))
      },
    )
    return () => controller.abort()
  }, [target, path, attempt])

  const onSave: OfficeEditorProps["onSave"] = async (serialize) => {
    if (inFlight.current) return false
    inFlight.current = true
    setSaving(true)
    setSaveError(null)
    try {
      if (!version.current) throw new Error("Saving Office files requires a secure browser connection.")
      version.current = await saveOfficeFile(target, path, await serialize(), version.current)
      return true
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error))
      return false
    } finally {
      inFlight.current = false
      setSaving(false)
    }
  }

  if (loadError) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-sm">
        <p role="alert">{loadError}</p>
        <Button variant="outline" size="sm" onClick={() => {
          setLoadError(null)
          setAttempt((current) => current + 1)
        }}>Retry</Button>
      </div>
    )
  }
  if (!bytes) return <OfficeLoading />

  const Editor = kind === "word" ? WordEditor : ExcelEditor
  return (
    <>
      {saveError && <p role="alert" className="text-destructive shrink-0 border-b px-4 py-2 text-sm">{saveError}</p>}
      <Editor bytes={bytes} onSave={onSave} saving={saving} />
    </>
  )
}
