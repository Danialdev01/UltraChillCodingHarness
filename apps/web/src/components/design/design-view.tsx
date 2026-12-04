"use client"

import * as React from "react"
import dynamic from "next/dynamic"
import { PaletteIcon, PlusIcon } from "lucide-react"

import {
  DESIGN_DIR,
  DESIGN_PRESETS,
  designPath,
  emptyDesign,
  isDesignPath,
  parseDesign,
  serializeDesign,
  type DesignDoc,
} from "@ucch/protocol/plain"
import type { DesignAssets } from "@/components/design/design-shapes"
import { DesignCanvasSkeleton, ListRowsSkeleton } from "@/components/page-skeletons"
import { useTheme } from "@/components/theme-provider"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { prepareDesignHtml } from "@/lib/design-html"
import {
  FileConflictError,
  fetchFileVersion,
  fetchTree,
  rawFileUrl,
  saveFile,
  uploadIntoProject,
  type FileNode,
} from "@/lib/files-api"
import { targetOf } from "@/lib/project-target"
import { isOwnChange, useProjectEvents, useToast } from "@/lib/realtime"
import type { Project } from "@/lib/session"
import { cn } from "@/lib/utils"

/** The board brings tldraw and its stylesheet: loaded when a design opens, never warmed. */
const DesignCanvas = dynamic(() => import("@/components/design/design-canvas").then((m) => m.DesignCanvas), {
  ssr: false,
  loading: () => <DesignCanvasSkeleton />,
})

/** Every design file in the tree: `designs/` and one folder down. */
export function designFiles(tree: readonly FileNode[]): string[] {
  const root = tree.find((node) => node.name === DESIGN_DIR && node.children)
  if (!root) return []
  const found: string[] = []
  for (const node of root.children ?? []) {
    if (!node.children && isDesignPath(node.name)) found.push(`${DESIGN_DIR}/${node.name}`)
    for (const child of node.children ?? []) {
      if (!child.children && isDesignPath(child.name)) found.push(`${DESIGN_DIR}/${node.name}/${child.name}`)
    }
  }
  return found.sort()
}

/** A little past the file watcher's echo window (`ECHO_MS` on the server). */
const RECHECK_AFTER_SAVE_MS = 2_500

/** "designs/spring-sale.design.json" → "spring-sale". */
function shortName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1).replace(/\.design\.json$/, "")
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
}

interface Open {
  path: string
  doc: DesignDoc
  /** The text on disk as last read or written: a change event that matches it is our own. */
  text: string
  version: string | null
  /** Bumped when the doc was replaced from elsewhere, so the board reloads it. */
  revision: number
}

/**
 * The session's Design view: its designs down the left, the open one on the
 * board. A design is a file the AI writes in Designer mode and the person
 * edits here; both sides save to the same file, and each picks up the
 * other's changes as they land.
 */
export function DesignView({ project }: { project: Project }) {
  const target = targetOf(project)
  const toast = useToast()
  const dark = useTheme().resolvedMode === "dark"

  const [files, setFiles] = React.useState<string[] | null>(null)
  const [listError, setListError] = React.useState<string | null>(null)
  const [open, setOpen] = React.useState<Open | null>(null)
  const [openError, setOpenError] = React.useState<string | null>(null)
  const [selected, setSelected] = React.useState<string | null>(null)
  const [creating, setCreating] = React.useState(false)
  // Each HTML part's revision, so a frame rereads the file when it changes.
  const [htmlRevisions, setHtmlRevisions] = React.useState<Record<string, number>>({})

  const targetKey = typeof target === "string" ? target : `${target.hash}:${target.session ?? ""}`

  const refreshList = React.useCallback(() => {
    fetchTree(target)
      .then(({ tree }) => {
        setFiles(designFiles(tree))
        setListError(null)
      })
      .catch((error: unknown) => setListError(error instanceof Error ? error.message : "Could not list the designs."))
    // The target is a value; its key says when it changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetKey])
  React.useEffect(refreshList, [refreshList])

  // The newest-named design opens first, until one is picked.
  const current = selected ?? files?.[0] ?? null

  const openRef = React.useRef(open)
  openRef.current = open
  const load = React.useCallback(
    (path: string, fromElsewhere: boolean) => {
      fetchFileVersion(target, path)
        .then(({ content, version }) => {
          const now = openRef.current
          if (fromElsewhere && now?.path === path && now.text === content) return
          let doc: DesignDoc
          try {
            doc = parseDesign(content, shortName(path))
          } catch {
            setOpenError(`${path} is not valid JSON. Fix it in the editor, or ask the AI to.`)
            return
          }
          setOpenError(null)
          setOpen((prev) => ({
            path,
            doc,
            text: content,
            version,
            revision: prev?.path === path ? prev.revision + 1 : 0,
          }))
        })
        .catch((error: unknown) => setOpenError(error instanceof Error ? error.message : "Could not open the design."))
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [targetKey],
  )
  React.useEffect(() => {
    if (current && openRef.current?.path !== current) {
      setOpen(null)
      load(current, false)
    }
  }, [current, load])

  // The AI, another tab or a terminal changed something.
  const sessionHash = project.sessionHash ?? null
  useProjectEvents(
    project.id,
    (event) => {
      if (event.type !== "file.changed" || isOwnChange(event.origin)) return
      if ((event.worktreeId ?? null) !== sessionHash) return
      if (!event.path.startsWith(`${DESIGN_DIR}/`)) return
      if (isDesignPath(event.path)) {
        refreshList()
        if (event.path === openRef.current?.path && event.change !== "deleted") load(event.path, true)
        return
      }
      setHtmlRevisions((current) => ({ ...current, [event.path]: (current[event.path] ?? 0) + 1 }))
    },
    { files: true, tree: sessionHash },
  )

  // Saves run one at a time, each on the version the last one left.
  const saving = React.useRef<Promise<void>>(Promise.resolve())
  const savesInFlight = React.useRef(0)
  const save = React.useCallback(
    (doc: DesignDoc) => {
      const path = openRef.current?.path
      if (!path) return
      const text = serializeDesign(doc)
      savesInFlight.current++
      saving.current = saving.current.then(async () => {
        const now = openRef.current
        if (!now || now.path !== path || now.text === text) {
          savesInFlight.current--
          return
        }
        try {
          const version = await saveFile(target, path, text, now.version)
          setOpen((prev) => (prev && prev.path === path ? { ...prev, doc, text, version } : prev))
          // The server's watcher takes any change to a path it has just
          // written for its own echo, for a couple of seconds -- an agent
          // writing the design in that window would go unannounced. Look
          // once it has passed, unless more of this board's saves are coming.
          window.setTimeout(() => {
            if (savesInFlight.current === 0 && openRef.current?.path === path) load(path, true)
          }, RECHECK_AFTER_SAVE_MS)
        } catch (error) {
          if (error instanceof FileConflictError && error.content !== null) {
            // The AI (or another window) wrote first: theirs is shown, this edit goes.
            try {
              const theirs = parseDesign(error.content, shortName(path))
              setOpen((prev) =>
                prev && prev.path === path
                  ? { ...prev, doc: theirs, text: error.content!, version: error.version, revision: prev.revision + 1 }
                  : prev,
              )
            } catch {
              // Theirs is not readable yet; the change event will bring it.
            }
            toast({ tone: "error", title: "This design was changed elsewhere", description: "Your last edit was replaced by the newer version." })
            return
          }
          toast({ tone: "error", title: "Could not save the design", description: error instanceof Error ? error.message : undefined })
        } finally {
          savesInFlight.current--
        }
      })
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [targetKey, toast, load],
  )

  const create = async (title: string, presetId: string) => {
    const preset = DESIGN_PRESETS.find((p) => p.id === presetId) ?? DESIGN_PRESETS[0]
    const taken = new Set(files ?? [])
    let path = designPath(title)
    for (let n = 2; taken.has(path); n++) path = path.replace(/(-\d+)?\.design\.json$/, `-${n}.design.json`)
    try {
      await saveFile(target, path, serializeDesign(emptyDesign(title, preset)))
      setCreating(false)
      setFiles((current) => [...(current ?? []), path].sort())
      setSelected(path)
    } catch (error) {
      toast({ tone: "error", title: "Could not create the design", description: error instanceof Error ? error.message : undefined })
    }
  }

  const htmlRevisionsRef = React.useRef(htmlRevisions)
  htmlRevisionsRef.current = htmlRevisions
  const assets = React.useMemo<DesignAssets>(
    () => ({
      imageUrl: (src) => (/^(https?:|data:)/i.test(src) ? src : rawFileUrl(target, src.replace(/^\.?\//, ""))),
      // A hook, called from each HTML shape's body.
      // eslint-disable-next-line react-hooks/rules-of-hooks
      useHtml: (src) => useDesignHtml(target, src, htmlRevisionsRef.current[src] ?? 0),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [targetKey, htmlRevisions],
  )

  const pickImage = React.useCallback(
    () =>
      new Promise<string | null>((resolve) => {
        const input = document.createElement("input")
        input.type = "file"
        input.accept = "image/*"
        input.onchange = () => {
          const file = input.files?.[0]
          if (!file) return resolve(null)
          uploadIntoProject(target, `${DESIGN_DIR}/assets`, file)
            .then(({ path }) => resolve(path))
            .catch((error: unknown) => {
              toast({ tone: "error", title: "Could not add the image", description: error instanceof Error ? error.message : undefined })
              resolve(null)
            })
        }
        input.click()
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [targetKey, toast],
  )

  return (
    <div className="flex min-h-0 flex-1" data-testid="design-view">
      <nav className="border-border flex w-56 shrink-0 flex-col gap-1 overflow-y-auto border-r p-2">
        <div className="flex items-center justify-between px-1 py-1">
          <h2 className="text-sm font-medium">Designs</h2>
          <Button variant="ghost" size="icon" className="size-7" title="New design" aria-label="New design" onClick={() => setCreating(true)}>
            <PlusIcon className="size-4" />
          </Button>
        </div>
        {creating && <NewDesignForm onCreate={create} onCancel={() => setCreating(false)} />}
        {files === null ? (
          listError ? (
            <p className="text-destructive px-1 text-xs">{listError}</p>
          ) : (
            <ListRowsSkeleton rows={3} className="flex flex-col gap-3 px-2 py-1" />
          )
        ) : (
          files.map((path) => (
            <button
              key={path}
              type="button"
              onClick={() => setSelected(path)}
              title={path}
              className={cn(
                "hover:bg-muted truncate rounded-md px-2 py-1.5 text-left text-sm transition-colors",
                path === current && "bg-ucch-active-bg text-foreground",
              )}
            >
              {shortName(path)}
            </button>
          ))
        )}
      </nav>

      {files !== null && files.length === 0 && !creating ? (
        <EmptyState onCreate={() => setCreating(true)} />
      ) : openError ? (
        <div className="text-muted-foreground flex flex-1 items-center justify-center p-8 text-center text-sm">{openError}</div>
      ) : open ? (
        <DesignCanvas
          key={open.path}
          doc={open.doc}
          revision={open.revision}
          dark={dark}
          assets={assets}
          onChange={save}
          pickImage={pickImage}
        />
      ) : files === null || current ? (
        <DesignCanvasSkeleton />
      ) : null}
    </div>
  )
}

/** One HTML part's document, refetched when its file changes. */
function useDesignHtml(target: ReturnType<typeof targetOf>, src: string, revision: number) {
  const [state, setState] = React.useState<{ key: string; html: string | null; error: string | null }>({ key: "", html: null, error: null })
  const key = `${src}#${revision}`
  React.useEffect(() => {
    let cancelled = false
    const path = src.replace(/^\.?\//, "")
    fetchFileVersion(target, path)
      .then(({ content }) =>
        prepareDesignHtml(content, path, async (asset) => {
          const response = await fetch(rawFileUrl(target, asset), { credentials: "include" })
          return response.ok ? blobToDataUrl(await response.blob()) : null
        }),
      )
      .then((html) => !cancelled && setState({ key, html, error: null }))
      .catch((error: unknown) => !cancelled && setState({ key, html: null, error: error instanceof Error ? error.message : `Could not load ${src}` }))
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  // Keep the last good document on screen while a newer one loads.
  return { html: state.html, error: state.key === key || state.html === null ? state.error : null }
}

function NewDesignForm({ onCreate, onCancel }: { onCreate(title: string, preset: string): Promise<void>; onCancel(): void }) {
  const [title, setTitle] = React.useState("")
  const [preset, setPreset] = React.useState<string>(DESIGN_PRESETS[0].id)
  const [busy, setBusy] = React.useState(false)
  return (
    <form
      className="border-border flex flex-col gap-1.5 rounded-lg border p-2"
      onSubmit={(event) => {
        event.preventDefault()
        if (!title.trim() || busy) return
        setBusy(true)
        void onCreate(title.trim(), preset).finally(() => setBusy(false))
      }}
    >
      <Input
        autoFocus
        value={title}
        onChange={(event) => setTitle(event.target.value)}
        onKeyDown={(event) => event.key === "Escape" && onCancel()}
        placeholder="Name"
        aria-label="Design name"
        className="h-7 text-xs md:text-xs"
      />
      <NativeSelect id="new-design-size" value={preset} onChange={setPreset}>
        {DESIGN_PRESETS.map((p) => (
          <option key={p.id} value={p.id}>
            {p.label} · {p.w}×{p.h}
          </option>
        ))}
      </NativeSelect>
      <div className="flex justify-end gap-1">
        <Button type="button" variant="ghost" size="sm" className="h-7 text-xs" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" size="sm" className="h-7 text-xs" disabled={!title.trim() || busy}>
          Create
        </Button>
      </div>
    </form>
  )
}

function EmptyState({ onCreate }: { onCreate(): void }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
      <PaletteIcon className="text-muted-foreground size-8" />
      <h2 className="text-base font-medium">No designs yet</h2>
      <p className="text-muted-foreground max-w-sm text-sm">
        Turn on Designer mode with <span className="font-mono">/design</span> and ask for a poster or a page, or start a blank
        design and draw it yourself.
      </p>
      <Button size="sm" onClick={onCreate}>
        <PlusIcon className="size-4" />
        New design
      </Button>
    </div>
  )
}
