"use client"

import * as React from "react"
import { AlertCircleIcon, CheckIcon, DownloadIcon, ExternalLinkIcon, FileTextIcon, ImageIcon, SparklesIcon } from "lucide-react"
import { ChatImage, useChatMediaTarget } from "@/components/chat-image"
import type { ToolPart } from "@/lib/chat-messages"
import { rawFileUrl } from "@/lib/files-api"
import {
  estimateProgress,
  generatedImagePath,
  generationKind,
  imageRequest,
  pendingDocument,
  renderedDocument,
  type GenerationKind,
} from "@/lib/generation"
import { cn } from "@/lib/utils"

/**
 * A picture or a document the agent is making, on the page where it will
 * land: a placeholder with the percentage while the call runs, then the
 * picture (with copy, download and regenerate) or the file (open, download).
 *
 * `turnOpen` is whether the turn is still running: a call left without a
 * result by a turn that ended -- stopped, failed -- says so instead of
 * spinning for ever.
 */
export function GenerationCard({ call, turnOpen }: { call: ToolPart; turnOpen: boolean }) {
  const kind = generationKind(call.name)
  if (kind === "image") return <ImageGeneration call={call} turnOpen={turnOpen} />
  if (kind === "document") return <DocumentGeneration call={call} turnOpen={turnOpen} />
  return null
}

/**
 * Ticks while the call runs. Never goes back: the estimate grows with time
 * and the reported reading only rises (the reducer keeps the highest).
 */
function useGenerationProgress(kind: GenerationKind, call: ToolPart, running: boolean): number {
  const [mounted] = React.useState(() => Date.now())
  const [now, setNow] = React.useState(mounted)
  React.useEffect(() => {
    if (!running) return
    const timer = window.setInterval(() => setNow(Date.now()), 250)
    return () => window.clearInterval(timer)
  }, [running])
  if (call.result !== null) return 100
  return Math.round(estimateProgress(kind, now - (call.startedAt ?? mounted), call.progress ?? 0) * 100)
}

function ProgressBar({ percent, label }: { percent: number; label: string }) {
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      className="bg-muted h-1 w-full overflow-hidden rounded-full"
    >
      <div className="bg-primary h-full rounded-full transition-[width] duration-300 ease-out" style={{ width: `${percent}%` }} />
    </div>
  )
}

function ImageGeneration({ call, turnOpen }: { call: ToolPart; turnOpen: boolean }) {
  const running = call.result === null && turnOpen
  const percent = useGenerationProgress("image", call, running)
  const { prompt, aspect } = imageRequest(call.input)
  const path = generatedImagePath(call.result, call.isError)

  if (path) {
    return (
      <div className="ucch-generated-in" data-testid="image-generation" data-state="done">
        <ChatImage src={path} alt={prompt} />
      </div>
    )
  }

  if (call.isError) {
    return (
      <div role="alert" data-testid="image-generation" data-state="error" className="border-danger/40 bg-danger-soft flex w-full max-w-md items-start gap-2 rounded-xl border px-3 py-2.5 text-sm">
        <AlertCircleIcon className="text-danger mt-0.5 size-4 shrink-0" />
        <span className="min-w-0">
          <span className="block font-medium">Couldn&apos;t create the image</span>
          <span className="text-muted-foreground block text-xs break-words">{(call.result ?? "").slice(0, 400)}</span>
        </span>
      </div>
    )
  }

  if (call.result !== null) {
    // Codex: the picture is appended to the reply when its turn ends.
    return (
      <p data-testid="image-generation" data-state="done" className="text-muted-foreground flex items-center gap-1.5 text-xs">
        <CheckIcon className="text-success size-3.5" />
        Image created
      </p>
    )
  }

  if (!running) {
    return (
      <p data-testid="image-generation" data-state="stopped" className="text-muted-foreground flex items-center gap-1.5 text-xs">
        <ImageIcon className="size-3.5" />
        Image generation stopped
      </p>
    )
  }

  return (
    <figure data-testid="image-generation" data-state="running" aria-busy="true" className="flex w-full max-w-md flex-col gap-2">
      <figcaption className="flex items-center justify-between gap-3 text-sm">
        <span className="flex min-w-0 items-center gap-1.5 font-medium">
          <SparklesIcon className="text-primary size-4 shrink-0" />
          <span className="truncate">Creating image</span>
        </span>
        <span className="text-muted-foreground shrink-0 text-xs tabular-nums" aria-hidden="true">
          {percent}%
        </span>
      </figcaption>
      <div className="ucch-generating w-full rounded-xl border" style={{ aspectRatio: aspect }}>
        <div className="flex h-full flex-col justify-end gap-2 p-3">
          <span className="text-muted-foreground text-xs">{call.stage ?? "Generating"}…</span>
          <ProgressBar percent={percent} label="Creating image" />
        </div>
      </div>
      {prompt && <p className="text-muted-foreground line-clamp-2 text-xs">{prompt}</p>}
    </figure>
  )
}

const FORMAT_LABEL: Record<string, string> = { pdf: "PDF", docx: "Word document", html: "Web page" }

function DocumentGeneration({ call, turnOpen }: { call: ToolPart; turnOpen: boolean }) {
  const running = call.result === null && turnOpen
  const percent = useGenerationProgress("document", call, running)
  const target = useChatMediaTarget()
  const pending = pendingDocument(call.input)
  const done = renderedDocument(call.result, call.isError)
  const name = done?.path.split("/").at(-1) ?? pending?.name ?? "Document"
  const format = FORMAT_LABEL[done?.format ?? pending?.format ?? ""] ?? "Document"
  const linkClass = "hover:bg-muted inline-flex items-center gap-1 rounded px-2 py-1 text-xs"

  if (call.isError || (!running && !done)) {
    // A failed render is usually repaired and run again by the agent; the
    // detail is in the work above, so this stays one quiet line.
    return (
      <p data-testid="document-generation" data-state={call.isError ? "error" : "stopped"} className="text-muted-foreground flex items-center gap-1.5 text-xs">
        <AlertCircleIcon className="size-3.5" />
        {call.isError ? `Couldn't render ${name}` : `Rendering ${name} stopped`}
      </p>
    )
  }

  const href = done && target ? rawFileUrl(target, done.path) : null
  return (
    <div
      data-testid="document-generation"
      data-state={done ? "done" : "running"}
      aria-busy={running || undefined}
      className={cn("flex w-full max-w-md items-center gap-3 rounded-xl border p-3", done && "ucch-generated-in")}
    >
      <div className={cn("grid h-14 w-11 shrink-0 place-items-center rounded-md border", running ? "ucch-generating" : "bg-muted")}>
        <FileTextIcon className={cn("size-5", running ? "text-primary" : "text-muted-foreground")} />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div className="flex items-baseline justify-between gap-3">
          <span className="truncate text-sm font-medium" title={done?.path ?? name}>{name}</span>
          {running && <span className="text-muted-foreground shrink-0 text-xs tabular-nums" aria-hidden="true">{percent}%</span>}
        </div>
        {running ? (
          <>
            <span className="text-muted-foreground text-xs">Creating {format}{call.stage ? ` · ${call.stage}` : ""}…</span>
            <ProgressBar percent={percent} label={`Creating ${name}`} />
          </>
        ) : (
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-muted-foreground text-xs">
              {format}
              {done?.pages ? ` · ${done.pages} page${done.pages === 1 ? "" : "s"}` : ""}
            </span>
            {href && (
              <>
                <a href={href} target="_blank" rel="noreferrer noopener" className={linkClass}><ExternalLinkIcon className="size-3.5" />Open</a>
                <a href={href} download={name} className={linkClass}><DownloadIcon className="size-3.5" />Download</a>
              </>
            )}
          </span>
        )}
      </div>
    </div>
  )
}
