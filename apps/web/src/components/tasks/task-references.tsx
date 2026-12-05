"use client"

import * as React from "react"
import { FileIcon, GlobeIcon, LinkIcon, Loader2Icon, PaperclipIcon, PlusIcon, XIcon } from "lucide-react"
import { TASK_REFERENCES_MAX } from "@ucch/protocol/plain"
import type { TaskReference } from "@ucch/protocol"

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
import { fetchTree, type FileNode } from "@/lib/files-api"
import { parseReferenceUrl } from "@/lib/task-edit"
import { stageUpload } from "@/lib/uploads-api"
import { cn } from "@/lib/utils"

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
 * then the list. Files can be dropped on it once the task has a project.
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
          <ul className="grid gap-0.5 border-t pt-2">
            {references.map((ref) => (
              <li key={referenceKey(ref)} className="group hover:bg-muted flex h-8 items-center gap-2 rounded-md px-1.5 text-sm">
                <ReferenceIcon reference={ref} />
                {ref.kind === "url" ? (
                  <a href={ref.url} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate hover:underline">
                    {referenceTitle(ref)}
                  </a>
                ) : (
                  <span className="min-w-0 flex-1 truncate">{referenceTitle(ref)}</span>
                )}
                <span className="text-muted-foreground shrink-0 truncate text-xs">{referenceMeta(ref)}</span>
                <button
                  type="button"
                  aria-label={`Remove ${referenceLabel(ref)}`}
                  disabled={disabled}
                  className="text-muted-foreground hover:bg-background hover:text-foreground focus-visible:ring-ring grid size-6 shrink-0 place-items-center rounded-md opacity-0 outline-none group-hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 pointer-coarse:opacity-100"
                  onClick={() => {
                    onChange(references.filter((r) => referenceKey(r) !== referenceKey(ref)))
                    setError(null)
                  }}
                >
                  <XIcon className="size-3.5" />
                </button>
              </li>
            ))}
          </ul>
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

/** References as small removable pills: the New task dialog's attachments and links. */
export function ReferencePills({
  references,
  onRemove,
}: {
  references: readonly TaskReference[]
  onRemove: (ref: TaskReference) => void
}) {
  if (references.length === 0) return null
  return (
    <ul aria-label="Attachments and links" className="flex flex-wrap gap-1.5">
      {references.map((ref) => (
        <li key={referenceKey(ref)} className="bg-muted/40 inline-flex h-7 max-w-64 items-center gap-1.5 rounded-md border pr-0.5 pl-2 text-xs">
          <ReferenceIcon reference={ref} className="size-3.5" />
          <span className="min-w-0 truncate">{referenceTitle(ref)}</span>
          <button
            type="button"
            aria-label={`Remove ${referenceLabel(ref)}`}
            onClick={() => onRemove(ref)}
            className="text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-ring grid size-6 shrink-0 place-items-center rounded-md outline-none focus-visible:ring-2"
          >
            <XIcon className="size-3" />
          </button>
        </li>
      ))}
    </ul>
  )
}

/** What a reference is called in its row: the page's path, or the file's name. */
function referenceTitle(ref: TaskReference): string {
  if (ref.kind === "url") {
    try {
      const u = new URL(ref.url)
      const path = decodeURIComponent(u.pathname.replace(/\/$/, ""))
      return path ? `${u.hostname}${path}` : u.hostname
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

export function ReferenceIcon({ reference, className }: { reference: TaskReference; className?: string }) {
  const Icon = reference.kind === "url" ? GlobeIcon : reference.kind === "file" ? FileIcon : PaperclipIcon
  return <Icon className={cn("text-muted-foreground size-4 shrink-0", className)} />
}
