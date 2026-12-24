"use client"

import * as React from "react"
import { AlertCircleIcon, DownloadIcon } from "lucide-react"
import { extensionOf, previewKindFor } from "@ucch/protocol/plain"

import { ImageViewer } from "@/components/image-viewer"
import { PdfViewer } from "@/components/pdf-viewer"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { basename, downloadUrl, rawFileUrl } from "@/lib/files-api"
import type { ProjectTarget } from "@/lib/project-target"

/**
 * An image, a PDF or a video, where the text editor would otherwise be.
 *
 * The bytes come from `/file/raw`, which serves them under a type derived
 * from the extension and behind a CSP that sandboxes the response. The
 * element each kind lands in is the second half of that:
 *
 * An image goes in an `<img>`, never inline and never in an iframe. That
 * matters most for SVG, which is a document that can carry script: an `<img>`
 * does not run it, whatever the file contains, so the preview is a picture
 * and nothing more.
 *
 * A PDF goes in the browser's own viewer, which is the only sensible way to
 * page through one -- through `PdfViewer`, which says why that cannot be a
 * plain sandboxed `<iframe>` on this URL.
 *
 * A video goes in a `<video>`, which runs nothing and asks for the bytes by
 * range, so one of any size starts and seeks without being loaded whole.
 */
export function FilePreview({ hash, path, src }: { hash: ProjectTarget; path: string; src?: string }) {
  const kind = previewKindFor(path)
  // `src` for a file that is not the project's: a Resources file, served from
  // its store under the same sandboxing.
  const source = src ?? rawFileUrl(hash, path)

  // Reset per file: switching tabs reuses this component, and a spinner or an
  // error left over from the previous file would describe the wrong one.
  const [state, setState] = React.useState<"loading" | "ready" | "failed">("loading")
  React.useEffect(() => setState("loading"), [source])

  if (!kind) return null

  return (
    <div className="bg-muted/30 relative flex min-h-0 flex-1 flex-col">
      {state === "loading" && (
        <Skeleton className="absolute inset-0 rounded-none" />
      )}

      {state === "failed" ? (
        <div className="text-muted-foreground flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-sm">
          <AlertCircleIcon className="text-destructive size-5" />
          <p>{basename(path)} could not be displayed.</p>
          <p className="text-center text-xs">
            {kind === "video"
              ? "This browser may not support its format, or the file is not a valid video."
              : `It may be too large to preview, or not a valid ${kind === "pdf" ? "PDF" : "image"}.`}
          </p>
          {kind === "video" && !src && (
            <Button
              variant="outline"
              size="sm"
              className="mt-2"
              render={<a href={downloadUrl(hash, path)} download={basename(path)} />}
            >
              <DownloadIcon /> Download
            </Button>
          )}
        </div>
      ) : kind === "video" ? (
        <div className="flex min-h-0 flex-1 items-center justify-center p-4">
          <video
            key={source}
            src={source}
            aria-label={basename(path)}
            controls
            playsInline
            preload="metadata"
            onLoadedMetadata={() => setState("ready")}
            onError={() => setState("failed")}
            className="max-h-full max-w-full rounded"
          />
        </div>
      ) : kind === "image" ? (
        <ImageViewer
          src={source}
          alt={basename(path)}
          // SVG is drawn from vectors: it stays sharp at any zoom, and the
          // pixelation the viewer applies to a magnified bitmap would be
          // wrong for it.
          raster={extensionOf(path) !== "svg"}
          onLoad={() => setState("ready")}
          onError={() => setState("failed")}
        />
      ) : (
        <PdfViewer
          src={source}
          title={basename(path)}
          onLoad={() => setState("ready")}
          onError={() => setState("failed")}
          className="min-h-0 w-full flex-1 border-0 bg-white"
        />
      )}
    </div>
  )
}
