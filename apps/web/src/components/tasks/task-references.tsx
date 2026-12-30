"use client"

import * as React from "react"
import { FileIcon, FileTextIcon, GlobeIcon, LinkIcon, Loader2Icon, PaperclipIcon, PlayIcon, PlusIcon, XIcon } from "lucide-react"
import { TASK_REFERENCES_MAX, previewKindFor } from "@ucch/protocol/plain"
import type { TaskReference } from "@ucch/protocol"

import { thumbKindOf } from "@/components/attachment-thumb"
import { ListRowsSkeleton } from "@/components/page-skeletons"
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { fetchTree, rawFileUrl, type FileNode } from "@/lib/files-api"
import { parseReferenceUrl } from "@/lib/task-edit"
import { stageUpload, uploadContentUrl, uploadThumbnailUrl } from "@/lib/uploads-api"
import { cn } from "@/lib/utils"
import { videoPreview, videoTitle } from "@/lib/video-preview"
import { ReferencePreviewSheet, hasPreview } from "./reference-preview"

/** Adds the files in `files` to the project's uploads, as task references. */
export async function uploadReferences(projectHash: string, files: FileList | File[]): Promise<TaskReference[]> {
  const added: TaskReference[] = []
  for (const file of Array.from(files)) {
    const { upload: staged } = await stageUpload(projectHash, file)
    added.push({ kind: "upload", uploadId: staged.id, name: staged.name })
  }
  return added
}

/** `extra` after `references`, without repeats, and never past the limit. */
export function withReferences(references: readonly TaskReference[], extra: readonly TaskReference[]): TaskReference[] {
  const keys = new Set(references.map(referenceKey))
  const out = [...references]
  for (const ref of extra) {
    if (keys.has(referenceKey(ref))) continue
    keys.add(referenceKey(ref))
    out.push(ref)
  }
  return out.slice(0, TASK_REFERENCES_MAX)
}

/**
 * What a task points at -- links, files of its project, files attached from
 * this computer -- in one dashed drop zone: a link row, the attach buttons,
 * then the cards. Files can be dropped on it once the task has a project.
 */
export function ReferencesEditor({
  projectHash,
  references,
  onChange,
  disabled,
}: {
  projectHash: string | null
  references: TaskReference[]
  onChange: (references: TaskReference[]) => void
  disabled?: boolean
}) {
  const [url, setUrl] = React.useState("")
  const [uploading, setUploading] = React.useState(false)
  const [dragging, setDragging] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const fileInput = React.useRef<HTMLInputElement>(null)
  const full = references.length >= TASK_REFERENCES_MAX
  const fullReason = `A task holds at most ${TASK_REFERENCES_MAX} references. Remove one to add another.`
  const noProject = "Select a project to attach its files"
  const hintId = React.useId()

  function add(extra: TaskReference[]) {
    if (references.length + extra.length > TASK_REFERENCES_MAX) setError(fullReason)
    const next = withReferences(references, extra)
    if (next.length !== references.length) onChange(next)
  }

  function addUrl() {
    if (full) return setError(fullReason)
    const parsed = parseReferenceUrl(url)
    if (!parsed) return setError("That does not look like a web address.")
    add([{ kind: "url", url: parsed }])
    setUrl("")
    setError(null)
  }

  async function attach(files: FileList | File[] | null) {
    if (!files || files.length === 0 || !projectHash || disabled) return
    if (full) return setError(fullReason)
    setUploading(true)
    setError(null)
    try {
      const room = TASK_REFERENCES_MAX - references.length
      const list = Array.from(files)
      if (list.length > room) setError(fullReason)
      add(await uploadReferences(projectHash, list.slice(0, room)))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setUploading(false)
      if (fileInput.current) fileInput.current.value = ""
    }
  }

  const canDrop = !!projectHash && !disabled && !full
  return (
    <section aria-labelledby="refs-heading" className="grid gap-2">
      <div className="flex items-baseline justify-between">
        <h3 id="refs-heading" className="text-muted-foreground text-xs font-medium">
          References
        </h3>
        <span className="text-muted-foreground text-xs tabular-nums">
          {references.length} / {TASK_REFERENCES_MAX}
        </span>
      </div>
      <div
        onDragOver={(e) => {
          if (!canDrop || !e.dataTransfer.types.includes("Files")) return
          e.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          setDragging(false)
          if (!canDrop || e.dataTransfer.files.length === 0) return
          e.preventDefault()
          void attach(e.dataTransfer.files)
        }}
        className={cn(
          "grid gap-2 rounded-lg border border-dashed p-2 transition-colors",
          dragging ? "border-ucch-active bg-ucch-active-bg" : "border-border-strong",
        )}
      >
        <div className="flex items-center gap-2">
          <LinkIcon className="text-muted-foreground ml-1 size-4 shrink-0" />
          <input
            aria-label="Reference link"
            value={url}
            disabled={disabled}
            onChange={(e) => {
              setUrl(e.target.value)
              if (error) setError(null)
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault()
                addUrl()
              }
            }}
            placeholder="Paste a link to a doc, PR, issue…"
            autoComplete="off"
            spellCheck={false}
            className="placeholder:text-text-subtle focus-visible:ring-ring h-8 min-w-0 flex-1 rounded-md bg-transparent px-1.5 text-sm outline-none focus-visible:ring-2"
          />
          <Button type="button" size="sm" variant="outline" disabled={disabled || !url.trim()} onClick={addUrl}>
            Add
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {projectHash && (
            <ProjectFilePicker
              key={projectHash}
              projectHash={projectHash}
              disabled={full || !!disabled}
              onPick={(path) => add([{ kind: "file", path }])}
            />
          )}
          {projectHash ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={full || uploading || disabled}
              onClick={() => fileInput.current?.click()}
            >
              {uploading ? <Loader2Icon className="animate-spin" /> : <PaperclipIcon />}
              Attach file
            </Button>
          ) : (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-disabled
                    aria-describedby={hintId}
                    className="cursor-not-allowed aria-disabled:opacity-50"
                    onClick={(e) => e.preventDefault()}
                  />
                }
              >
                <PaperclipIcon /> Attach file
              </TooltipTrigger>
              <TooltipContent>{noProject}</TooltipContent>
            </Tooltip>
          )}
          <input ref={fileInput} type="file" multiple hidden onChange={(e) => void attach(e.target.files)} />
          <span id={hintId} className="text-muted-foreground text-xs">
            {projectHash ? (full ? fullReason : "or drop files here") : noProject}
          </span>
        </div>
        {references.length > 0 && (
          <ReferenceCards
            projectHash={projectHash}
            references={references}
            disabled={disabled}
            className="border-t pt-2"
            onRemove={(ref) => {
              onChange(references.filter((r) => referenceKey(r) !== referenceKey(ref)))
              setError(null)
            }}
          />
        )}
      </div>
      {error && (
        <p role="alert" className="text-danger text-xs">
          {error}
        </p>
      )}
    </section>
  )
}

/**
 * References as cards: a picture as itself, a document as its first page, a
 * link by its site. A file or a video opens in a sidebar beside the task;
 * any other link opens in a new tab.
 */
export function ReferenceCards({
  projectHash,
  references,
  onRemove,
  disabled,
  className,
}: {
  projectHash: string | null
  references: readonly TaskReference[]
  onRemove: (ref: TaskReference) => void
  disabled?: boolean
  className?: string
}) {
  const [shown, setShown] = React.useState<TaskReference | null>(null)
  const [open, setOpen] = React.useState(false)
  if (references.length === 0) return null
  const show = (ref: TaskReference) => {
    setShown(ref)
    setOpen(true)
  }
  return (
    <>
      <ul aria-label="References" className={cn("grid grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))] gap-2", className)}>
        {references.map((ref) => (
          <ReferenceCard
            key={referenceKey(ref)}
            projectHash={projectHash}
            reference={ref}
            disabled={disabled}
            onOpen={hasPreview(ref, projectHash) ? () => show(ref) : undefined}
            onRemove={() => onRemove(ref)}
          />
        ))}
      </ul>
      <ReferencePreviewSheet projectHash={projectHash} reference={shown} open={open} onClose={() => setOpen(false)} />
    </>
  )
}

function ReferenceCard({
  projectHash,
  reference,
  disabled,
  onOpen,
  onRemove,
}: {
  projectHash: string | null
  reference: TaskReference
  disabled?: boolean
  onOpen?: () => void
  onRemove: () => void
}) {
  const title = referenceTitle(reference)
  const face = (
    <>
      <ReferenceCover projectHash={projectHash} reference={reference} />
      <span className="grid gap-0.5 border-t px-2.5 py-2">
        <span className="truncate text-xs font-medium">{title}</span>
        <span className="text-muted-foreground truncate text-xs">{referenceMeta(reference)}</span>
      </span>
    </>
  )
  const surface =
    "bg-card focus-visible:ring-ring block w-full overflow-hidden rounded-lg border text-left outline-none focus-visible:ring-2 focus-visible:ring-inset"
  const clickable = "hover:border-border-strong hover:bg-muted transition-colors"
  return (
    <li className="group relative min-w-0" title={referenceLabel(reference)}>
      {reference.kind === "url" ? (
        <a
          href={reference.url}
          target="_blank"
          rel="noreferrer"
          className={cn(surface, clickable)}
          onClick={(e) => {
            // Ctrl, ⌘ or Shift and a click still opens the page itself.
            if (!onOpen || e.metaKey || e.ctrlKey || e.shiftKey) return
            e.preventDefault()
            onOpen()
          }}
        >
          {face}
        </a>
      ) : onOpen ? (
        <button type="button" aria-label={`Preview ${title}`} onClick={onOpen} className={cn(surface, clickable)}>
          {face}
        </button>
      ) : (
        <div className={surface}>{face}</div>
      )}
      <button
        type="button"
        aria-label={`Remove ${referenceLabel(reference)}`}
        disabled={disabled}
        onClick={onRemove}
        className="bg-background/90 text-muted-foreground hover:text-foreground focus-visible:ring-ring absolute top-1.5 right-1.5 grid size-6 place-items-center rounded-md border opacity-0 outline-none group-hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 pointer-coarse:size-8 pointer-coarse:opacity-100"
      >
        <XIcon className="size-3.5" />
      </button>
    </li>
  )
}

/** The top of a card: the picture there is of the reference, or its icon. */
function ReferenceCover({ projectHash, reference }: { projectHash: string | null; reference: TaskReference }) {
  const cover = coverOf(reference, projectHash)
  const [broken, setBroken] = React.useState<string | null>(null)
  const video =
    reference.kind === "url" ? videoPreview(reference.url) !== null : previewKindFor(referenceLabel(reference)) === "video"
  const picture = cover && broken !== cover.src
  return (
    <span className="bg-muted/40 relative grid aspect-video w-full place-items-center overflow-hidden">
      {picture ? (
        <img
          src={cover.src}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          referrerPolicy="no-referrer"
          onError={() => setBroken(cover.src)}
          className={cn("absolute inset-0 size-full object-cover", cover.page && "object-top")}
        />
      ) : (
        !video && <ReferenceIcon reference={reference} className="size-6" />
      )}
      {video && (
        <span className="relative grid size-9 place-items-center rounded-full bg-background/90 text-foreground shadow-xs">
          <PlayIcon aria-hidden className="size-4 fill-current" />
        </span>
      )}
    </span>
  )
}

/** Where a card's picture is; `page` for a document, shown from its top. */
function coverOf(ref: TaskReference, projectHash: string | null): { src: string; page: boolean } | null {
  if (ref.kind === "url") {
    const poster = videoPreview(ref.url)?.poster
    return poster ? { src: poster, page: false } : null
  }
  if (!projectHash) return null
  const kind = thumbKindOf(referenceLabel(ref))
  if (ref.kind === "file") return kind === "image" ? { src: rawFileUrl(projectHash, ref.path), page: false } : null
  if (!kind) return null
  return kind === "image"
    ? { src: uploadContentUrl(projectHash, ref.uploadId), page: false }
    : { src: uploadThumbnailUrl(projectHash, ref.uploadId), page: true }
}

/** What a reference is called on its card: the page's path, or the file's name. */
function referenceTitle(ref: TaskReference): string {
  if (ref.kind === "url") {
    try {
      const u = new URL(ref.url)
      const video = videoPreview(ref.url)
      if (video) return videoTitle(video)
      return decodeURIComponent(u.pathname.replace(/\/$/, "")).slice(1) || u.hostname.replace(/^www\./, "")
    } catch {
      return ref.url
    }
  }
  return ref.kind === "file" ? ref.path.split("/").pop() || ref.path : ref.name
}

/** Its quiet second part: the site, the folder, or that it was attached. */
function referenceMeta(ref: TaskReference): string {
  if (ref.kind === "url") {
    try {
      return new URL(ref.url).hostname.replace(/^www\./, "")
    } catch {
      return "link"
    }
  }
  if (ref.kind === "file") return ref.path.includes("/") ? ref.path.slice(0, ref.path.lastIndexOf("/")) : "project file"
  const ext = ref.name.includes(".") ? ref.name.slice(ref.name.lastIndexOf(".") + 1).toUpperCase() : ""
  return ext ? `${ext} attachment` : "attachment"
}

/** A searchable list of the project's files, loaded when first opened. */
function ProjectFilePicker({
  projectHash,
  disabled,
  onPick,
}: {
  projectHash: string
  disabled: boolean
  onPick: (path: string) => void
}) {
  const [open, setOpen] = React.useState(false)
  const [paths, setPaths] = React.useState<string[] | null>(null)
  const [error, setError] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (!open || paths) return
    fetchTree(projectHash).then(
      ({ tree }) => setPaths(flatten(tree)),
      (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
    )
  }, [open, paths, projectHash])

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={<Button type="button" size="sm" variant="ghost" disabled={disabled} />}>
        <PlusIcon /> Project file
      </PopoverTrigger>
      <PopoverContent className="w-80 p-0" align="start">
        <Command>
          <CommandInput placeholder="Search files…" />
          <CommandList>
            {paths || error ? (
              <CommandEmpty>{error ?? "No file matches."}</CommandEmpty>
            ) : (
              <ListRowsSkeleton rows={6} />
            )}
            {paths && paths.length > 0 && (
              <CommandGroup>
                {paths.slice(0, 2000).map((path) => (
                  <CommandItem
                    key={path}
                    value={path}
                    onSelect={() => {
                      onPick(path)
                      setOpen(false)
                    }}
                  >
                    <FileIcon />
                    <span className="truncate">{path}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}

/** Every file in the tree as a path from the project root; folders are left out. */
function flatten(nodes: readonly FileNode[], prefix = ""): string[] {
  return nodes.flatMap((node) => {
    const path = prefix ? `${prefix}/${node.name}` : node.name
    return node.children ? flatten(node.children, path) : [path]
  })
}

export function referenceKey(ref: TaskReference): string {
  switch (ref.kind) {
    case "url":
      return `url:${ref.url}`
    case "file":
      return `file:${ref.path}`
    case "upload":
      return `upload:${ref.uploadId}`
  }
}

export function referenceLabel(ref: TaskReference): string {
  switch (ref.kind) {
    case "url":
      return ref.url
    case "file":
      return ref.path
    case "upload":
      return ref.name
  }
}

function ReferenceIcon({ reference, className }: { reference: TaskReference; className?: string }) {
  const Icon = reference.kind === "url" ? GlobeIcon : FileTextIcon
  return <Icon className={cn("text-muted-foreground size-4 shrink-0", className)} />
}
