"use client"

import * as React from "react"
import { FileIcon, LinkIcon, Loader2Icon, PaperclipIcon, PlusIcon, XIcon } from "lucide-react"
import { TASK_REFERENCES_MAX } from "@ucch/protocol/plain"
import type { TaskReference } from "@ucch/protocol"

import { FIELD, SECONDARY_BUTTON } from "@/components/form-dialog"
import { ListRowsSkeleton } from "@/components/page-skeletons"
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { fetchTree, type FileNode } from "@/lib/files-api"
import { stageUpload } from "@/lib/uploads-api"
import { cn } from "@/lib/utils"

/**
 * What a task points at -- links, files of its project, or files attached
 * from this computer -- with the controls to add more. Project files and
 * attachments need the task's project.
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
  const [error, setError] = React.useState<string | null>(null)
  const fileInput = React.useRef<HTMLInputElement>(null)
  const full = references.length >= TASK_REFERENCES_MAX

  function add(ref: TaskReference) {
    const key = referenceKey(ref)
    if (references.some((r) => referenceKey(r) === key)) return
    onChange([...references, ref].slice(0, TASK_REFERENCES_MAX))
  }

  function addUrl() {
    const value = url.trim()
    if (!value) return
    try {
      const parsed = new URL(/^[a-z]+:\/\//i.test(value) ? value : `https://${value}`)
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error()
      add({ kind: "url", url: parsed.toString() })
      setUrl("")
      setError(null)
    } catch {
      setError("That does not look like a web address.")
    }
  }

  async function attach(files: FileList | null) {
    if (!files || files.length === 0 || !projectHash) return
    setUploading(true)
    setError(null)
    try {
      const added: TaskReference[] = []
      for (const file of Array.from(files)) {
        const { upload: staged } = await stageUpload(projectHash, file)
        added.push({ kind: "upload", uploadId: staged.id, name: staged.name })
      }
      onChange([...references, ...added].slice(0, TASK_REFERENCES_MAX))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setUploading(false)
      if (fileInput.current) fileInput.current.value = ""
    }
  }

  return (
    <div className="grid gap-2">
      <div className="flex gap-1.5">
        <input
          aria-label="Add a link"
          value={url}
          disabled={full || disabled}
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault()
              addUrl()
            }
          }}
          placeholder="https://…"
          autoComplete="off"
          spellCheck={false}
          className={cn(FIELD, "fd-mono text-[12px]")}
        />
        <button
          type="button"
          disabled={full || disabled || !url.trim()}
          onClick={addUrl}
          className={cn(SECONDARY_BUTTON, "h-[34px]")}
        >
          <LinkIcon /> Add URL
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {projectHash && (
          <ProjectFilePicker
            key={projectHash}
            projectHash={projectHash}
            disabled={full || !!disabled}
            onPick={(path) => add({ kind: "file", path })}
          />
        )}
        <button
          type="button"
          disabled={full || uploading || disabled || !projectHash}
          onClick={() => fileInput.current?.click()}
          className={SECONDARY_BUTTON}
        >
          {uploading ? <Loader2Icon className="animate-spin" /> : <PaperclipIcon />}
          Attach file
        </button>
        <input ref={fileInput} type="file" multiple hidden onChange={(e) => void attach(e.target.files)} />
        {!projectHash && <span className="text-muted-foreground text-xs">Choose a project to add its files.</span>}
        <span className="text-muted-foreground ml-auto text-[11px]">
          {references.length}/{TASK_REFERENCES_MAX}
        </span>
      </div>
      {references.length > 0 && (
        <ul className="grid gap-1">
          {references.map((ref) => (
            <li key={referenceKey(ref)} className="bg-muted/40 flex items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs">
              <ReferenceIcon reference={ref} />
              {ref.kind === "url" ? (
                <a href={ref.url} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate underline">
                  {ref.url}
                </a>
              ) : (
                <span className="min-w-0 flex-1 truncate">{referenceLabel(ref)}</span>
              )}
              <button
                type="button"
                aria-label={`Remove ${referenceLabel(ref)}`}
                disabled={disabled}
                className="text-muted-foreground hover:bg-muted hover:text-foreground grid size-5 shrink-0 place-items-center rounded-[5px] transition-colors"
                onClick={() => onChange(references.filter((r) => referenceKey(r) !== referenceKey(ref)))}
              >
                <XIcon className="size-3.5" />
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p role="alert" className="text-destructive text-xs">
          {error}
        </p>
      )}
    </div>
  )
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
      <PopoverTrigger render={<button type="button" disabled={disabled} className={SECONDARY_BUTTON} />}>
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

export function ReferenceIcon({ reference }: { reference: TaskReference }) {
  const Icon = reference.kind === "url" ? LinkIcon : reference.kind === "file" ? FileIcon : PaperclipIcon
  return <Icon className="text-muted-foreground size-4 shrink-0" />
}
