"use client"

import * as React from "react"
import { CheckIcon, FileDownIcon, Loader2Icon, SparklesIcon, Undo2Icon } from "lucide-react"

import { DrawioFile, type MermaidImport } from "@/components/drawio-file"
import { PresenceBadge } from "@/components/presence-badge"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import {
  DIAGRAM_FILES,
  awaitDiagram,
  type BuiltDiagramKind,
  diagramJob,
  drawingFile,
  fetchDiagramFile,
  generateDiagram,
  saveDrawing,
} from "@/lib/diagrams-api"
import { drawioServer } from "@/lib/drawio-protocol"
import { useDrawioServer } from "@/lib/drawio-server"
import { FileConflictError } from "@/lib/files-api"
import {
  isOwnChange,
  othersAt,
  useLiveResource,
  usePresence,
  usePresenceLocation,
  useProjectEvents,
  useToast,
} from "@/lib/realtime"
import type { Project } from "@/lib/session"
import { cn } from "@/lib/utils"

/** What "Update with AI" redraws, per diagram. */
const REDRAWS: Record<BuiltDiagramKind, string> = {
  database: "the schema",
  architecture: "the services and how they talk",
  "system-flow": "the main request's path through the system",
  "user-flow": "the paths a person takes through the product",
}

type SaveState = "saved" | "saving" | "unsaved" | { error: string }

/**
 * One diagram, drawn in draw.io: the admin's server, or the public editor
 * when none is set (Settings → Admin → Integrations).
 *
 * The drawing is the kind's `.drawio` file in `.agent/diagrams/`, saved a
 * moment after it stops changing. Agents write Mermaid instead, in the `.mmd`
 * file beside it: draw.io turns that into shapes, on "Update with AI", on
 * "Import Mermaid", and when there is no drawing yet. That last one is only
 * shown: opening a diagram writes nothing until someone changes it. The
 * drawing an import replaced is kept for one undo, until the next edit.
 *
 * Mount one per kind (keyed on it): the refs below belong to one file.
 */
export function DiagramEditor({ project, kind }: { project: Project; kind: BuiltDiagramKind }) {
  const PATH = drawingFile(kind)
  const SOURCE = DIAGRAM_FILES[kind]
  const drawio = useDrawioServer()
  const toast = useToast()
  /** The drawing as last read or saved; null until read, empty when there is none. */
  const [text, setText] = React.useState<string | null>(null)
  const [hasMermaid, setHasMermaid] = React.useState(false)
  const [mermaid, setMermaid] = React.useState<MermaidImport | null>(null)
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [save, setSave] = React.useState<SaveState>("saved")
  const [generating, setGenerating] = React.useState(false)
  const [importError, setImportError] = React.useState<string | null>(null)
  const [beforeImport, setBeforeImport] = React.useState<string | null>(null)

  /** The version on disk as this tab knows it, so a save cannot overwrite one made since. Null before there is a file. */
  const version = React.useRef<string | null>(null)
  /** Reads and writes one at a time: a save must know the version the one before it made. */
  const queue = React.useRef<Promise<void>>(Promise.resolve())
  /** Raised when a save is refused: those queued behind it were drawn on what is gone. */
  const epoch = React.useRef(0)
  /** An edit not yet on disk: a change from elsewhere does not replace it. */
  const dirty = React.useRef(false)
  /** The Mermaid on screen for want of a drawing, so coming back does not draw it again. */
  const previewed = React.useRef<string | null>(null)
  /** What to do with the import on its way: save it, or only show it. */
  const keepImport = React.useRef(false)

  const load = React.useCallback(() => {
    queue.current = queue.current.then(async () => {
      try {
        const [drawing, source] = await Promise.all([
          fetchDiagramFile(project.hash, PATH),
          fetchDiagramFile(project.hash, SOURCE),
        ])
        if (dirty.current) return
        setHasMermaid(source !== null)
        version.current = drawing?.version ?? null
        setText(drawing?.text ?? "")
        setLoadError(null)
        if (!drawing && source && previewed.current !== source.text) {
          previewed.current = source.text
          keepImport.current = false
          setMermaid({ source: source.text })
        }
      } catch (error) {
        setLoadError(error instanceof Error ? error.message : "Could not open the diagram.")
      }
    })
  }, [project.hash, PATH, SOURCE])

  React.useEffect(() => load(), [load])

  const write = React.useCallback(
    (xml: string): Promise<void> => {
      // At once, so the editor is not handed an older drawing than it holds.
      setText(xml)
      setSave("saving")
      const mine = epoch.current
      queue.current = queue.current.then(async () => {
        if (mine !== epoch.current) return
        try {
          version.current = await saveDrawing(project.hash, kind, xml, version.current)
          dirty.current = false
          setSave("saved")
        } catch (error) {
          if (!(error instanceof FileConflictError)) {
            setSave({ error: error instanceof Error ? error.message : "Could not save." })
            return
          }
          // Someone else's write won: show it, and say this edit is gone.
          epoch.current++
          dirty.current = false
          version.current = error.version
          setText(error.content ?? "")
          setBeforeImport(null)
          setSave("saved")
          toast({
            tone: "error",
            title: "The diagram was changed elsewhere",
            description: "Your edit was reverted to the latest version.",
          })
        }
      })
      return queue.current
    },
    [project.hash, kind, toast],
  )

  /** Draws Mermaid in place of the drawing, and saves the result. */
  const replaceWith = React.useCallback((source: string) => {
    setImportError(null)
    keepImport.current = true
    setMermaid({ source })
  }, [])

  const onImport = (result: { xml: string; previous: string } | { error: string }) => {
    if ("error" in result) {
      setImportError(`draw.io could not draw ${SOURCE}: ${result.error}`)
      return
    }
    if (!keepImport.current) return
    keepImport.current = false
    setBeforeImport(result.previous)
    void write(result.xml)
  }

  // Someone else wrote one of the files -- another tab, the agent in the
  // chat, a pull. An edit under way here is not thrown away: its save will be
  // refused and reverted with a notice instead, so nothing is lost silently.
  useProjectEvents(
    project.id,
    (event) => {
      if (event.type !== "file.changed" || isOwnChange(event.origin)) return
      if (event.path === SOURCE) setHasMermaid(event.change !== "deleted")
      if (event.path === PATH && !dirty.current) load()
    },
    { files: true },
  )

  usePresenceLocation(project.id, `file:${PATH}`, save === "unsaved")
  const others = othersAt(usePresence(project.id), `file:${PATH}`)

  // Cancels the wait (not the job) when the tab goes away.
  const waiting = React.useRef<AbortController | null>(null)
  React.useEffect(() => () => waiting.current?.abort(), [])

  /**
   * Follows a redraw to its end. Only the tab that asked for it (`keep`)
   * draws and saves the result; the others get the drawing as a changed file.
   */
  const follow = React.useCallback(
    async (job: (signal: AbortSignal) => Promise<{ source: string }>, keep: boolean) => {
      const controller = new AbortController()
      waiting.current = controller
      setGenerating(true)
      setImportError(null)
      try {
        const { source } = await job(controller.signal)
        setHasMermaid(true)
        if (keep) replaceWith(source)
      } catch (error) {
        if (controller.signal.aborted) return
        setImportError(error instanceof Error ? error.message : "Could not generate the diagram.")
      } finally {
        if (waiting.current === controller) {
          waiting.current = null
          setGenerating(false)
        }
      }
    },
    [replaceWith],
  )

  // A redraw started before a reload is still running on the server: pick it
  // back up rather than offer to start a second one.
  const pickUp = React.useCallback(
    (keep: boolean) => {
      diagramJob(project.hash, kind).then(
        (job) => {
          if (job.state !== "running" || waiting.current) return
          void follow((signal) => awaitDiagram(project.hash, kind, signal), keep)
        },
        () => {},
      )
    },
    [project.hash, kind, follow],
  )
  React.useEffect(() => pickUp(true), [pickUp])

  // Started from another tab or by someone else: show that it is under way.
  useLiveResource(
    "diagrams",
    (event) => {
      if (event.id === kind && !waiting.current) pickUp(false)
    },
    project.id,
  )

  const importMermaid = async () => {
    try {
      const source = await fetchDiagramFile(project.hash, SOURCE)
      if (source) replaceWith(source.text)
      else setHasMermaid(false)
    } catch (error) {
      setImportError(error instanceof Error ? error.message : "Could not read the Mermaid file.")
    }
  }

  const undoImport = () => {
    if (beforeImport === null) return
    void write(beforeImport)
    setBeforeImport(null)
  }

  if (loadError) return <p className="text-muted-foreground p-8 text-sm">{loadError}</p>

  const ready = text !== null && drawio.loaded
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b px-4">
        <code className="text-muted-foreground truncate text-xs">{PATH}</code>
        <SaveStatus state={save} />
        <PresenceBadge others={others} />
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {beforeImport !== null && !generating && (
            <Button variant="ghost" size="xs" onClick={undoImport}>
              <Undo2Icon />
              Undo import
            </Button>
          )}
          {hasMermaid && !generating && (
            <Button
              variant="ghost"
              size="xs"
              disabled={!ready}
              onClick={() => void importMermaid()}
              title={`Replace the drawing with ${SOURCE}, which agents write`}
            >
              <FileDownIcon />
              <span className="max-sm:sr-only">Import Mermaid</span>
            </Button>
          )}
          <Button
            variant="outline"
            size="xs"
            disabled={generating || !ready}
            onClick={() => void follow((signal) => generateDiagram(project.hash, kind, signal), true)}
            title={`Read the codebase with your default model and redraw ${REDRAWS[kind]}`}
          >
            {generating ? <Loader2Icon className="animate-spin" /> : <SparklesIcon />}
            {generating ? "Analysing codebase…" : "Update with AI"}
          </Button>
        </div>
      </div>
      {importError && (
        <p role="alert" className="text-destructive border-b px-4 py-2 text-xs">
          {importError}
        </p>
      )}
      {ready ? (
        // Not to be drawn on while it is being redrawn.
        <div inert={generating} className={cn("flex min-h-0 flex-1 flex-col", generating ? "opacity-50" : undefined)}>
          <DrawioFile
            server={drawioServer(drawio.server)}
            text={text}
            onDirty={() => {
              dirty.current = true
              setSave("unsaved")
              setBeforeImport(null)
            }}
            onSave={write}
            mermaid={mermaid}
            onImport={onImport}
          />
        </div>
      ) : (
        <Skeleton className="min-h-40 flex-1 rounded-none" />
      )}
    </div>
  )
}

function SaveStatus({ state }: { state: SaveState }) {
  if (typeof state === "object") return <span className="text-destructive text-xs">{state.error}</span>
  if (state === "saved") {
    return (
      <span className="text-muted-foreground flex items-center gap-1 text-xs">
        <CheckIcon className="size-3" /> Saved
      </span>
    )
  }
  return <span className="text-muted-foreground text-xs">{state === "saving" ? "Saving…" : "Edited"}</span>
}
