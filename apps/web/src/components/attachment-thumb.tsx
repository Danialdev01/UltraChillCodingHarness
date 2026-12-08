"use client"

import * as React from "react"
import { AlertCircleIcon, FileTextIcon, Loader2Icon, PencilIcon, XIcon } from "lucide-react"
import { extensionOf, previewKindFor } from "@ucch/protocol/plain"

import { uploadContentUrl, uploadThumbnailUrl } from "@/lib/uploads-api"
import { cn } from "@/lib/utils"

/** What a preview tile shows: the picture itself, or a document's first page drawn by the server. */
export type ThumbKind = "image" | "pdf" | "word"

const WORD = new Set(["doc", "docx", "odt", "rtf"])

/** Which tile a file gets by its name, or null for one that keeps the plain chip. */
export function thumbKindOf(name: string): ThumbKind | null {
  const ext = extensionOf(name)
  if (ext === "pdf") return "pdf"
  if (WORD.has(ext)) return "word"
  return previewKindFor(name) === "image" ? "image" : null
}

/**
 * A small preview of an attachment in the chat: an image as itself, a PDF or
 * Word file as its first page (`/thumbnail`, drawn by the server), with the
 * file's type in a badge at the bottom left. Clicking it opens the full
 * preview. While it uploads it shows a spinner; when the picture cannot be
 * had it falls back to the file's icon and name, so a tile is never blank.
 */
export function AttachmentThumb({
  hash,
  name,
  uploadId,
  status = "ready",
  error,
  onOpen,
  onRemove,
  onEdit,
  size = "md",
}: {
  hash: string
  name: string
  /** Null until the upload lands (or when it failed): nothing to fetch yet. */
  uploadId: string | null
  status?: "uploading" | "ready" | "failed"
  error?: string
  onOpen?: () => void
  onRemove?: () => void
  onEdit?: () => void
  /** `md` in the composer; `sm` under a sent message. */
  size?: "sm" | "md"
}) {
  const kind = thumbKindOf(name)
  const [broken, setBroken] = React.useState(false)
  const src =
    uploadId && status === "ready" && kind && !broken
      ? kind === "image"
        ? uploadContentUrl(hash, uploadId)
        : uploadThumbnailUrl(hash, uploadId)
      : null
  const badge = (extensionOf(name) || "file").toUpperCase()
  const label =
    status === "failed" ? `Upload failed: ${error ?? "unknown error"}` : status === "uploading" ? `Uploading ${name}…` : name

  const face = (
    <>
      {src ? (
        // Documents are pages: anchored at the top, so the title shows.
        <img
          src={src}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          onError={() => setBroken(true)}
          className={cn("size-full", kind === "image" ? "object-cover" : "bg-white object-cover object-top")}
        />
      ) : (
        <span className="text-muted-foreground flex size-full flex-col items-center justify-center gap-1 px-1.5 text-center">
          {status === "uploading" ? (
            <Loader2Icon aria-hidden className="size-4 animate-spin" />
          ) : status === "failed" ? (
            <AlertCircleIcon aria-hidden className="text-destructive size-4" />
          ) : (
            <FileTextIcon aria-hidden className="size-4" />
          )}
          <span className="line-clamp-2 text-[10px] leading-tight break-all">{name}</span>
        </span>
      )}
      <span className="pointer-events-none absolute bottom-1 left-1 rounded-[5px] bg-black/70 px-1.5 py-0.5 font-mono text-[9.5px] leading-none font-medium tracking-wide text-white">
        {badge}
      </span>
      {src && status === "uploading" && (
        <span className="absolute inset-0 flex items-center justify-center bg-black/30">
          <Loader2Icon aria-hidden className="size-4 animate-spin text-white" />
        </span>
      )}
    </>
  )

  return (
    <span
      className={cn(
        "group/thumb bg-card relative inline-flex shrink-0 overflow-hidden rounded-xl border shadow-xs",
        size === "md" ? "size-20" : "size-16",
        status === "failed" && "border-destructive/50",
      )}
      title={label}
    >
      {onOpen && status === "ready" ? (
        <button
          type="button"
          onClick={onOpen}
          aria-label={`Open ${name}`}
          className="focus-visible:ring-ring size-full rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-inset"
        >
          {face}
        </button>
      ) : (
        <span role="img" aria-label={label} className="size-full">
          {face}
        </span>
      )}
      {(onRemove || onEdit) && (
        // Shown on hover or focus; always on a touch screen, which has no hover.
        <span className="absolute top-1 right-1 flex gap-0.5 opacity-0 transition-opacity group-focus-within/thumb:opacity-100 group-hover/thumb:opacity-100 pointer-coarse:opacity-100">
          {onEdit && (
            <button
              type="button"
              onClick={onEdit}
              title={`Draw on or crop ${name}`}
              className="rounded-full bg-black/70 p-1 text-white hover:bg-black/85"
            >
              <PencilIcon aria-hidden className="size-3" />
              <span className="sr-only">Edit {name}</span>
            </button>
          )}
          {onRemove && (
            <button
              type="button"
              onClick={onRemove}
              title={`Remove ${name}`}
              className="rounded-full bg-black/70 p-1 text-white hover:bg-black/85"
            >
              <XIcon aria-hidden className="size-3" />
              <span className="sr-only">Remove {name}</span>
            </button>
          )}
        </span>
      )}
    </span>
  )
}
