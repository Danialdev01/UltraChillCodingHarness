"use client"

import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { AlertCircleIcon, DownloadIcon, ExternalLinkIcon, XIcon } from "lucide-react"
import { previewKindFor } from "@ucch/protocol/plain"
import type { TaskReference } from "@ucch/protocol"

import { FilePreview } from "@/components/file-preview"
import { CodeLinesSkeleton } from "@/components/page-skeletons"
import { Button } from "@/components/ui/button"
import { Sheet, SheetClose, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet"
import { Skeleton } from "@/components/ui/skeleton"
import { basename, downloadUrl, fetchFileVersion, rawFileUrl } from "@/lib/files-api"
import { qk } from "@/lib/query-keys"
import { fetchUploadText, uploadContentUrl } from "@/lib/uploads-api"
import { cn } from "@/lib/utils"
import { videoPreview, videoTitle, type VideoPreview } from "@/lib/video-preview"

/** Whether a reference opens in the sidebar; any other link opens in a new tab. */
export function hasPreview(ref: TaskReference, projectHash: string | null): boolean {
  return ref.kind === "url" ? videoPreview(ref.url) !== null : projectHash !== null
}

/**
 * A task's reference, looked at beside the task: a picture, a document, a
 * file's text, or a video from another site in that site's own player.
 */
export function ReferencePreviewSheet({
  projectHash,
  reference,
  open,
  onClose,
}: {
  projectHash: string | null
  /** Kept while the sheet slides away, so it does not empty first. */
  reference: TaskReference | null
  open: boolean
  onClose: () => void
}) {
  return (
    <Sheet open={open} onOpenChange={(next) => !next && onClose()}>
      <SheetContent
        side="right"
        showCloseButton={false}
        className="gap-0 p-0 data-[side=right]:w-full data-[side=right]:max-w-none data-[side=right]:sm:w-[min(640px,100vw)] data-[side=right]:sm:max-w-none data-[side=right]:sm:rounded-l-xl"
      >
        {reference && <PreviewContent projectHash={projectHash} reference={reference} />}
      </SheetContent>
    </Sheet>
  )
}

function PreviewContent({ projectHash, reference }: { projectHash: string | null; reference: TaskReference }) {
  const video = reference.kind === "url" ? videoPreview(reference.url) : null
  const name = reference.kind === "file" ? basename(reference.path) : reference.kind === "upload" ? reference.name : reference.url
  const detail = reference.kind === "file" ? reference.path : reference.kind === "upload" ? "Attached file" : reference.url
  const download =
    !projectHash || reference.kind === "url"
      ? null
      : reference.kind === "file"
        ? downloadUrl(projectHash, reference.path)
        : uploadContentUrl(projectHash, reference.uploadId, { download: true })

  return (
    <>
      <header className="flex h-14 shrink-0 items-center gap-1 border-b pr-2 pl-4">
        <div className="min-w-0 flex-1">
          <SheetTitle className="truncate text-sm">{video ? videoTitle(video) : name}</SheetTitle>
          <SheetDescription className="truncate text-xs">{detail}</SheetDescription>
        </div>
        {reference.kind === "url" && (
          <Button
            variant="ghost"
            size="sm"
            nativeButton={false}
            className="pointer-coarse:h-11"
            render={<a href={reference.url} target="_blank" rel="noreferrer" />}
          >
            <ExternalLinkIcon /> Open
          </Button>
        )}
        {download && (
          <Button
            variant="ghost"
            size="sm"
            nativeButton={false}
            className="pointer-coarse:h-11"
            render={<a href={download} download={name} />}
          >
            <DownloadIcon /> Download
          </Button>
        )}
        <SheetClose render={<Button variant="ghost" size="icon-sm" aria-label="Close preview" className="pointer-coarse:size-11" />}>
          <XIcon />
        </SheetClose>
      </header>
      {video ? (
        <VideoPlayer video={video} url={(reference as { url: string }).url} />
      ) : (
        projectHash && reference.kind !== "url" && <FileContent projectHash={projectHash} reference={reference} />
      )}
    </>
  )
}

function VideoPlayer({ video, url }: { video: VideoPreview; url: string }) {
  const [loaded, setLoaded] = React.useState(false)
  if (!video.src) {
    return (
      <Message>
        <p className="text-foreground">This {video.site} share link can only be opened on {video.site}.</p>
        <p className="text-xs">To watch it here, open it and add the address of the video&apos;s own page instead.</p>
        <Button
          variant="outline"
          size="sm"
          nativeButton={false}
          className="mt-2"
          render={<a href={url} target="_blank" rel="noreferrer" />}
        >
          <ExternalLinkIcon /> Open on {video.site}
        </Button>
      </Message>
    )
  }
  return (
    <div className="bg-muted/30 flex min-h-0 flex-1 items-center justify-center p-4">
      <div
        className={cn(
          "relative overflow-hidden rounded-lg",
          video.shape === "wide" && "aspect-video w-full",
          video.shape === "tall" && "aspect-9/16 h-full max-h-[46rem] max-w-full",
          video.shape === "post" && "h-full max-h-[54rem] w-full max-w-[25rem]",
        )}
      >
        {!loaded && <Skeleton className="absolute inset-0 rounded-none" />}
        <iframe
          src={video.src}
          title={videoTitle(video)}
          onLoad={() => setLoaded(true)}
          sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-presentation allow-forms"
          allow="fullscreen; picture-in-picture; encrypted-media"
          referrerPolicy="strict-origin-when-cross-origin"
          className="absolute inset-0 size-full border-0"
        />
      </div>
    </div>
  )
}

type FileReference = Exclude<TaskReference, { kind: "url" }>

function FileContent({ projectHash, reference }: { projectHash: string; reference: FileReference }) {
  const name = reference.kind === "file" ? reference.path : reference.name
  if (!previewKindFor(name)) return <TextContent projectHash={projectHash} reference={reference} />
  const src =
    reference.kind === "file" ? rawFileUrl(projectHash, reference.path) : uploadContentUrl(projectHash, reference.uploadId)
  return <FilePreview hash={projectHash} path={name} src={src} />
}

/** A file as text: what it says, or for a Word file or a spreadsheet what the server read out of it. */
function TextContent({ projectHash, reference }: { projectHash: string; reference: FileReference }) {
  const id = reference.kind === "file" ? reference.path : reference.uploadId
  const { data, error } = useQuery({
    queryKey: qk.tasks.referenceText(projectHash, reference.kind, id),
    queryFn: async () => {
      if (reference.kind === "upload") return fetchUploadText(projectHash, reference.uploadId)
      return { text: (await fetchFileVersion(projectHash, reference.path)).content, truncated: false }
    },
    retry: false,
  })
  if (error) {
    return (
      <Message>
        <AlertCircleIcon className="size-5" />
        <p className="text-foreground">There is no preview of this file.</p>
        <p className="text-xs">{error.message}</p>
      </Message>
    )
  }
  if (!data) return <CodeLinesSkeleton rows={12} />
  return (
    <>
      <pre className="min-h-0 flex-1 overflow-auto p-4 font-mono text-xs leading-relaxed">{data.text}</pre>
      {data.truncated && (
        <p className="text-muted-foreground border-t px-4 py-2 text-xs">
          Showing the first part of this file. Download it to read the rest.
        </p>
      )}
    </>
  )
}

function Message({ children }: { children: React.ReactNode }) {
  return (
    <div className="text-muted-foreground flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center text-sm">
      {children}
    </div>
  )
}
