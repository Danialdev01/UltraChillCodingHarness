"use client"

import * as React from "react"
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FolderIcon,
  LayoutGridIcon,
  ListIcon,
  Loader2Icon,
  SaveIcon,
  SearchIcon,
  XIcon,
} from "lucide-react"
import { previewKindFor } from "@ucch/protocol/plain"

import { FileTypeIcon } from "@/components/file-type-icon"
import { Markdown } from "@/components/markdown"
import { CodeLinesSkeleton } from "@/components/page-skeletons"
import { Button, buttonVariants } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { Segmented } from "@/components/ui/segmented"
import {
  readSharedFile,
  saveSharedFile,
  sharedRawUrl,
  sharedSiteUrl,
  type SharedView,
} from "@/lib/shares-api"
import { cn } from "@/lib/utils"

/** What a shared file is shown as: its card's thumbnail and its preview. */
export type SharedKind = "website" | "image" | "pdf" | "video" | "audio" | "markdown" | "table" | "text"

const KIND_LABEL: Record<SharedKind, string> = {
  website: "Web page",
  image: "Image",
  pdf: "PDF",
  video: "Video",
  audio: "Audio",
  markdown: "Markdown",
  table: "Table",
  text: "File",
}

export function sharedKindOf(path: string): SharedKind {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase()
  if (ext === "html" || ext === "htm") return "website"
  if (ext === "md" || ext === "markdown") return "markdown"
  if (ext === "csv" || ext === "tsv") return "table"
  if (["mp3", "wav", "ogg", "m4a"].includes(ext)) return "audio"
  return previewKindFor(path) ?? "text"
}

const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1)

/** The folder every shared path sits in, so the drive opens where the files are. */
function commonFolder(paths: readonly string[]): string {
  const dirs = paths.map((p) => p.split("/").slice(0, -1))
  if (dirs.length === 0) return ""
  const first = dirs[0]!
  let depth = 0
  while (depth < first.length && dirs.every((d) => d[depth] === first[depth])) depth++
  return first.slice(0, depth).join("/")
}

/** The folders and files directly inside `folder`. */
function listFolder(paths: readonly string[], folder: string) {
  const prefix = folder ? `${folder}/` : ""
  const folders = new Map<string, number>()
  const files: string[] = []
  for (const path of paths) {
    if (!path.startsWith(prefix)) continue
    const rest = path.slice(prefix.length)
    const slash = rest.indexOf("/")
    if (slash === -1) files.push(path)
    else {
      const name = rest.slice(0, slash)
      folders.set(name, (folders.get(name) ?? 0) + 1)
    }
  }
  return {
    folders: [...folders].sort(([a], [b]) => a.localeCompare(b)),
    files: files.sort((a, b) => basename(a).localeCompare(basename(b))),
  }
}

/**
 * A share's files the way a drive shows them: folders to step into, a card
 * for each file with a look at what is in it -- a web page rendered, a
 * picture, a video's first frame -- and a large preview of the one opened,
 * with the website live, the Markdown rendered and the table laid out.
 *
 * `fill` makes it the whole page (the `/s/{token}` link); without it, it sits
 * inside the app's own page.
 */
export function SharedDrive({
  token,
  view,
  fill = false,
  toolbar,
}: {
  token: string
  view: SharedView
  fill?: boolean
  /** Put before the title, e.g. a way back to the list of shares. */
  toolbar?: React.ReactNode
}) {
  const root = React.useMemo(() => commonFolder(view.paths), [view.paths])
  const [folder, setFolder] = React.useState(root)
  const [layout, setLayout] = React.useState<"grid" | "list">("grid")
  const [query, setQuery] = React.useState("")
  const [open, setOpen] = React.useState<string | null>(null)

  const needle = query.trim().toLowerCase()
  const listing = React.useMemo(() => listFolder(view.paths, folder), [view.paths, folder])
  const files = needle ? view.paths.filter((p) => p.toLowerCase().includes(needle)) : listing.files
  const folders = needle ? [] : listing.folders

  const crumbs = folder === root ? [] : folder.slice(root ? root.length + 1 : 0).split("/")

  return (
    <div className={cn("bg-background flex min-h-0 flex-col", fill ? "h-svh" : "flex-1")}>
      <header className="flex min-h-12 shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b px-4 py-2">
        {toolbar}
        <div className="grid min-w-0 leading-tight">
          <span className="truncate text-sm font-medium">{view.projectName}</span>
          <span className="text-muted-foreground truncate text-xs">
            {view.paths.length === 1 ? "1 shared file" : `${view.paths.length} shared files`} ·{" "}
            {view.access === "edit" ? "you can edit" : "view only"}
            {view.signedInAs ? ` · ${view.signedInAs}` : ""}
          </span>
        </div>
        <label className="bg-muted/50 focus-within:ring-ring ml-auto flex h-8 w-full max-w-64 items-center gap-1.5 rounded-md border px-2 focus-within:ring-2 sm:w-64">
          <SearchIcon className="text-muted-foreground size-3.5 shrink-0" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search shared files"
            aria-label="Search shared files"
            className="placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-xs outline-none"
          />
        </label>
        <Segmented
          aria-label="Layout"
          size="sm"
          value={layout}
          onChange={setLayout}
          options={[
            { value: "grid", label: "", ariaLabel: "Grid", icon: LayoutGridIcon },
            { value: "list", label: "", ariaLabel: "List", icon: ListIcon },
          ]}
        />
      </header>

      <nav aria-label="Folder" className="flex h-10 shrink-0 items-center gap-1 overflow-x-auto px-4 text-sm">
        {needle ? (
          <span className="text-muted-foreground text-xs">
            {files.length === 1 ? "1 match" : `${files.length} matches`} for “{query.trim()}”
          </span>
        ) : (
          <>
            <button
              type="button"
              onClick={() => setFolder(root)}
              className={cn("hover:bg-muted rounded-md px-1.5 py-0.5", crumbs.length === 0 && "font-medium")}
              aria-current={crumbs.length === 0 ? "page" : undefined}
            >
              {root ? basename(root) : "Shared"}
            </button>
            {crumbs.map((name, i) => {
              const path = [root, ...crumbs.slice(0, i + 1)].filter(Boolean).join("/")
              const last = i === crumbs.length - 1
              return (
                <React.Fragment key={path}>
                  <ChevronRightIcon className="text-muted-foreground size-3.5 shrink-0" />
                  <button
                    type="button"
                    onClick={() => setFolder(path)}
                    className={cn("hover:bg-muted shrink-0 rounded-md px-1.5 py-0.5", last && "font-medium")}
                    aria-current={last ? "page" : undefined}
                  >
                    {name}
                  </button>
                </React.Fragment>
              )
            })}
          </>
        )}
      </nav>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-6">
        {folders.length > 0 && (
          <section aria-label="Folders" className="mb-5">
            <h2 className="text-muted-foreground mb-2 text-xs font-medium">Folders</h2>
            <ul className="grid grid-cols-[repeat(auto-fill,minmax(12rem,1fr))] gap-2">
              {folders.map(([name, count]) => (
                <li key={name}>
                  <button
                    type="button"
                    onClick={() => setFolder(folder ? `${folder}/${name}` : name)}
                    className="bg-card hover:bg-muted focus-visible:ring-ring flex h-12 w-full items-center gap-3 rounded-lg border px-3 text-left outline-none focus-visible:ring-2"
                  >
                    <FolderIcon className="text-muted-foreground size-4 shrink-0" />
                    <span className="min-w-0 flex-1 truncate text-sm">{name}</span>
                    <span className="text-muted-foreground text-2xs tabular-nums">{count}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        {files.length > 0 ? (
          <section aria-label="Files">
            {folders.length > 0 && <h2 className="text-muted-foreground mb-2 text-xs font-medium">Files</h2>}
            {layout === "grid" ? (
              <ul className="grid grid-cols-[repeat(auto-fill,minmax(12rem,1fr))] gap-3">
                {files.map((path) => (
                  <li key={path}>
                    <FileCard token={token} grant={view.siteGrant} path={path} onOpen={() => setOpen(path)} />
                  </li>
                ))}
              </ul>
            ) : (
              <ul className="divide-y rounded-lg border">
                {files.map((path) => (
                  <li key={path}>
                    <button
                      type="button"
                      onClick={() => setOpen(path)}
                      className="hover:bg-muted focus-visible:ring-ring flex h-10 w-full min-w-0 items-center gap-3 px-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset"
                    >
                      <FileTypeIcon name={path} className="size-4 shrink-0" />
                      <span className="min-w-0 flex-1 truncate text-sm">{basename(path)}</span>
                      <span className="text-muted-foreground hidden min-w-0 max-w-[40%] truncate text-xs sm:block" title={path}>
                        {path.split("/").slice(0, -1).join("/")}
                      </span>
                      <span className="text-muted-foreground w-20 shrink-0 text-right text-xs">
                        {KIND_LABEL[sharedKindOf(path)]}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        ) : (
          folders.length === 0 && (
            <p className="text-muted-foreground py-10 text-center text-sm">
              {needle ? "No shared file matches." : "This folder is empty."}
            </p>
          )
        )}
      </div>

      {open && (
        <PreviewDialog
          token={token}
          view={view}
          path={open}
          siblings={files}
          onNavigate={setOpen}
          onClose={() => setOpen(null)}
        />
      )}
    </div>
  )
}

/** One file as a card: a look at it, its name, and what kind of file it is. */
function FileCard({
  token,
  grant,
  path,
  onOpen,
}: {
  token: string
  grant: string
  path: string
  onOpen: () => void
}) {
  const kind = sharedKindOf(path)
  return (
    <button
      type="button"
      onClick={onOpen}
      title={path}
      className="bg-card hover:bg-muted/60 focus-visible:ring-ring group flex w-full flex-col overflow-hidden rounded-lg border text-left outline-none focus-visible:ring-2"
    >
      <div className="bg-muted/50 relative aspect-[4/3] w-full overflow-hidden border-b">
        <Thumbnail token={token} grant={grant} path={path} kind={kind} />
      </div>
      <div className="flex min-w-0 items-center gap-2 px-3 py-2">
        <FileTypeIcon name={path} className="size-4 shrink-0" />
        <span className="grid min-w-0 leading-tight">
          <span className="truncate text-sm">{basename(path)}</span>
          <span className="text-muted-foreground truncate text-2xs">{KIND_LABEL[kind]}</span>
        </span>
      </div>
    </button>
  )
}

function Thumbnail({ token, grant, path, kind }: { token: string; grant: string; path: string; kind: SharedKind }) {
  if (kind === "image") {
    // eslint-disable-next-line @next/next/no-img-element -- a same-origin API stream, not a static asset
    return <img src={sharedRawUrl(token, path)} alt="" loading="lazy" className="size-full object-cover" />
  }
  if (kind === "video") {
    return <video src={`${sharedRawUrl(token, path)}#t=0.1`} preload="metadata" muted className="size-full object-cover" />
  }
  if (kind === "website") {
    // The page itself at a desktop width, scaled down to the card: inert, and
    // loaded only as it scrolls into view.
    return (
      <iframe
        src={sharedSiteUrl(token, grant, path)}
        title=""
        aria-hidden
        tabIndex={-1}
        loading="lazy"
        sandbox="allow-scripts"
        className="pointer-events-none absolute top-0 left-0 h-[400%] w-[400%] origin-top-left scale-25 border-0 bg-white"
      />
    )
  }
  return (
    <div className="grid size-full place-items-center">
      <FileTypeIcon name={path} className="size-10" />
    </div>
  )
}

/** The file opened large, with the files beside it a step away. */
function PreviewDialog({
  token,
  view,
  path,
  siblings,
  onNavigate,
  onClose,
}: {
  token: string
  view: SharedView
  path: string
  siblings: readonly string[]
  onNavigate: (path: string) => void
  onClose: () => void
}) {
  const kind = sharedKindOf(path)
  const index = siblings.indexOf(path)
  const prev = index > 0 ? siblings[index - 1] : undefined
  const next = index >= 0 && index < siblings.length - 1 ? siblings[index + 1] : undefined
  const [mode, setMode] = React.useState<"view" | "source">("view")
  React.useEffect(() => setMode("view"), [path])
  const hasSource = kind === "website" || kind === "markdown" || kind === "table"
  const siteUrl = sharedSiteUrl(token, view.siteGrant, path)

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        showCloseButton={false}
        className="flex h-[calc(100svh-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-6xl"
        onKeyDown={(e) => {
          const target = e.target as HTMLElement
          if (e.defaultPrevented || target.closest("textarea, input, [role=radiogroup]")) return
          if (e.key === "ArrowLeft" && prev) onNavigate(prev)
          if (e.key === "ArrowRight" && next) onNavigate(next)
        }}
      >
        <div className="flex min-h-12 shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2">
          <FileTypeIcon name={path} className="size-4 shrink-0" />
          <DialogTitle className="min-w-0 flex-1 truncate font-mono text-xs font-normal" title={path}>
            {path}
          </DialogTitle>
          {hasSource && (
            <Segmented
              aria-label="Show"
              size="sm"
              value={mode}
              onChange={setMode}
              options={[
                { value: "view", label: kind === "website" ? "Website" : kind === "table" ? "Table" : "Rendered" },
                { value: "source", label: kind === "website" ? "Code" : "Source" },
              ]}
            />
          )}
          {kind === "website" && (
            <a href={siteUrl} target="_blank" rel="noreferrer" className={buttonVariants({ variant: "outline", size: "sm" })}>
              <ExternalLinkIcon />
              Open
            </a>
          )}
          <a
            href={sharedRawUrl(token, path, true)}
            download={basename(path)}
            className={buttonVariants({ variant: "outline", size: "sm" })}
          >
            <DownloadIcon />
            <span className="sr-only sm:not-sr-only">Download</span>
          </a>
          <Button variant="ghost" size="icon-sm" disabled={!prev} onClick={() => prev && onNavigate(prev)} aria-label="Previous file">
            <ChevronLeftIcon />
          </Button>
          <Button variant="ghost" size="icon-sm" disabled={!next} onClick={() => next && onNavigate(next)} aria-label="Next file">
            <ChevronRightIcon />
          </Button>
          <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label="Close preview">
            <XIcon />
          </Button>
        </div>
        <div className="flex min-h-0 flex-1 flex-col">
          {mode === "source" && hasSource ? (
            <TextPane key={`${path}:source`} token={token} path={path} canEdit={view.access === "edit"} />
          ) : (
            <FilePane key={path} token={token} grant={view.siteGrant} path={path} kind={kind} canEdit={view.access === "edit"} />
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}

function FilePane({
  token,
  grant,
  path,
  kind,
  canEdit,
}: {
  token: string
  grant: string
  path: string
  kind: SharedKind
  canEdit: boolean
}) {
  const name = basename(path)
  switch (kind) {
    case "website":
      return (
        <iframe
          src={sharedSiteUrl(token, grant, path)}
          title={name}
          sandbox="allow-scripts allow-forms allow-popups allow-modals allow-downloads"
          className="min-h-0 w-full flex-1 border-0 bg-white"
        />
      )
    case "image":
      return (
        <div className="grid min-h-0 flex-1 place-items-center overflow-auto p-4">
          {/* eslint-disable-next-line @next/next/no-img-element -- a same-origin API stream, not a static asset */}
          <img src={sharedRawUrl(token, path)} alt={name} className="max-h-full max-w-full object-contain" />
        </div>
      )
    case "pdf":
      return <iframe src={sharedRawUrl(token, path)} title={name} className="min-h-0 w-full flex-1 border-0" />
    case "video":
      return (
        <div className="grid min-h-0 flex-1 place-items-center bg-muted p-4">
          <video src={sharedRawUrl(token, path)} controls className="max-h-full max-w-full" />
        </div>
      )
    case "audio":
      return (
        <div className="grid min-h-0 flex-1 place-items-center p-6">
          <audio src={sharedSiteUrl(token, grant, path)} controls className="w-full max-w-lg" />
        </div>
      )
    case "markdown":
      return <Rendered token={token} path={path} render={(text) => <Markdown className="mx-auto max-w-3xl p-6">{text}</Markdown>} />
    case "table":
      return <Rendered token={token} path={path} render={(text) => <CsvTable text={text} tab={path.endsWith(".tsv")} />} />
    default:
      return <TextPane token={token} path={path} canEdit={canEdit} />
  }
}

/** A text file, loaded once, and the error a binary or missing one gets. */
function useSharedText(token: string, path: string) {
  const [state, setState] = React.useState<{ file: { content: string; version: string } | null; error: string | null }>({
    file: null,
    error: null,
  })
  React.useEffect(() => {
    let live = true
    readSharedFile(token, path).then(
      (file) => live && setState({ file, error: null }),
      (err) => live && setState({ file: null, error: err instanceof Error ? err.message : String(err) }),
    )
    return () => {
      live = false
    }
  }, [token, path])
  return state
}

function Rendered({ token, path, render }: { token: string; path: string; render: (text: string) => React.ReactNode }) {
  const { file, error } = useSharedText(token, path)
  if (error) return <Message>{error}</Message>
  if (!file) return <Loading />
  return <div className="min-h-0 flex-1 overflow-auto">{render(file.content)}</div>
}

/** The first rows of a CSV, as a table. Quoted fields are honoured; the rest is in Source. */
function CsvTable({ text, tab }: { text: string; tab: boolean }) {
  const rows = React.useMemo(() => parseDelimited(text, tab ? "\t" : ",", 500), [text, tab])
  if (rows.length === 0) return <Message>This table is empty.</Message>
  const [head, ...body] = rows
  return (
    <table className="w-full border-collapse text-xs">
      <thead className="bg-muted sticky top-0">
        <tr>
          {head!.map((cell, i) => (
            <th key={i} className="border-b px-3 py-2 text-left font-medium whitespace-nowrap">
              {cell}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {body.map((row, r) => (
          <tr key={r} className="even:bg-muted/30">
            {row.map((cell, c) => (
              <td key={c} className="border-b px-3 py-1.5 whitespace-nowrap">
                {cell}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function parseDelimited(text: string, sep: string, limit: number): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ""
  let quoted = false
  for (let i = 0; i < text.length && rows.length < limit; i++) {
    const ch = text[i]!
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"'
        i++
      } else if (ch === '"') quoted = false
      else cell += ch
    } else if (ch === '"' && cell === "") quoted = true
    else if (ch === sep) {
      row.push(cell)
      cell = ""
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++
      row.push(cell)
      rows.push(row)
      row = []
      cell = ""
    } else cell += ch
  }
  if ((cell || row.length) && rows.length < limit) rows.push([...row, cell])
  return rows
}

export function TextPane({ token, path, canEdit }: { token: string; path: string; canEdit: boolean }) {
  const loaded = useSharedText(token, path)
  const [file, setFile] = React.useState<{ content: string; version: string } | null>(null)
  const [draft, setDraft] = React.useState("")
  const [error, setError] = React.useState<string | null>(null)
  const [saving, setSaving] = React.useState(false)
  const [savedAt, setSavedAt] = React.useState<Date | null>(null)

  React.useEffect(() => {
    if (!loaded.file) return
    setFile(loaded.file)
    setDraft(loaded.file.content)
  }, [loaded.file])

  const dirty = file !== null && draft !== file.content

  async function save() {
    if (!file || !dirty || saving) return
    setSaving(true)
    setError(null)
    try {
      const { version } = await saveSharedFile(token, path, draft, file.version)
      setFile({ content: draft, version })
      setSavedAt(new Date())
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  if (loaded.error) {
    return (
      <Message>
        {loaded.error === "this file is not text" ? "This file cannot be shown here. Download it to open it." : loaded.error}
      </Message>
    )
  }
  if (!file) return <Loading />

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <textarea
        value={draft}
        readOnly={!canEdit}
        spellCheck={false}
        aria-label={path}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "s" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault()
            void save()
          }
        }}
        className="focus-visible:ring-ring min-h-0 flex-1 resize-none bg-transparent p-4 font-mono text-[13px] leading-relaxed outline-none focus-visible:ring-2 focus-visible:ring-inset"
      />
      {canEdit && (
        <div className="flex h-12 shrink-0 items-center gap-3 border-t px-4">
          <span className="text-muted-foreground min-w-0 flex-1 truncate text-xs">
            {error ? (
              <span className="text-destructive">{error}</span>
            ) : dirty ? (
              "Unsaved changes"
            ) : savedAt ? (
              `Saved at ${savedAt.toLocaleTimeString()}`
            ) : (
              "Edits are saved into the project."
            )}
          </span>
          <Button size="sm" disabled={!dirty || saving} onClick={() => void save()}>
            {saving ? <Loader2Icon className="animate-spin" /> : <SaveIcon />}
            Save
          </Button>
        </div>
      )}
    </div>
  )
}

function Message({ children }: { children: React.ReactNode }) {
  return (
    <div className="grid min-h-0 flex-1 place-items-center p-6 text-center">
      <p className="text-muted-foreground text-sm">{children}</p>
    </div>
  )
}

function Loading() {
  return (
    <div className="p-4">
      <CodeLinesSkeleton />
    </div>
  )
}
