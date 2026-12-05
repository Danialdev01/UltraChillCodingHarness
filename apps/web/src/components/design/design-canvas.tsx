"use client"

import * as React from "react"
import {
  CircleIcon,
  DownloadIcon,
  FrameIcon,
  Loader2Icon,
  HandIcon,
  ImageIcon,
  LayoutTemplateIcon,
  MinusIcon,
  MousePointer2Icon,
  Redo2Icon,
  SquareIcon,
  TypeIcon,
  Undo2Icon,
} from "lucide-react"
import {
  Tldraw,
  createShapeId,
  useValue,
  type Editor,
  type TLShape,
  type TLShapeId,
  type TLShapePartial,
} from "tldraw"
import "tldraw/tldraw.css"

import type { DesignDoc } from "@ucch/protocol/plain"
import { DESIGN_EXPORTS, DesignAssetsContext, DESIGN_SHAPE_UTILS, type DesignAssets } from "@/components/design/design-shapes"
import { DesignInspector } from "@/components/design/design-inspector"
import { TldrawLicenseNotice } from "@/components/tldraw-license-notice"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import {
  DEFAULTS,
  DESIGN_SHAPE_TYPES,
  boardToDoc,
  docToBoard,
  estimateTextBox,
  freshId,
  layoutChildren,
  type BoardShape,
  type DesignShapeType,
} from "@/lib/design-doc"
import { downloadBlob, exportFileName } from "@/lib/design-export"
import { jpegsToPdf } from "@/lib/design-pdf"
import { DESIGN_TEMPLATES } from "@/lib/design-templates"
import { useToast } from "@/lib/realtime"
import { cn } from "@/lib/utils"

const DESIGN_TYPES = new Set<string>(DESIGN_SHAPE_TYPES)
const isDesignShape = (shape: TLShape): shape is TLShape<DesignShapeType> => DESIGN_TYPES.has(shape.type)
const nodeId = (id: TLShapeId) => id.slice("shape:".length)

/** The board's shapes as the file sees them: page coordinates, drawing order. */
export function readBoard(editor: Editor): BoardShape[] {
  return editor
    .getCurrentPageShapesSorted()
    .filter(isDesignShape)
    .map((shape) => {
      const transform = editor.getShapePageTransform(shape.id)
      const point = transform.point()
      const parent = editor.getShape(shape.parentId as TLShapeId)
      return {
        id: nodeId(shape.id),
        type: shape.type,
        x: point.x,
        y: point.y,
        rotation: transform.rotation(),
        opacity: shape.opacity,
        parent: parent && parent.type === "design-frame" ? nodeId(parent.id) : null,
        props: shape.props,
      } as BoardShape
    })
}

/** Replaces everything on the board with the design, as a change from elsewhere (no save). */
function loadBoard(editor: Editor, doc: DesignDoc) {
  editor.store.mergeRemoteChanges(() => {
    const existing = [...editor.getCurrentPageShapeIds()]
    if (existing.length) editor.deleteShapes(existing)
    const shapes = docToBoard(doc).map(
      (shape): TLShapePartial => ({
        id: createShapeId(shape.id),
        type: shape.type,
        x: shape.x,
        y: shape.y,
        rotation: shape.rotation,
        opacity: shape.opacity,
        ...(shape.parent ? { parentId: createShapeId(shape.parent) } : {}),
        props: shape.props,
      }) as TLShapePartial,
    )
    editor.createShapes(shapes as never)
  })
}

/** Moves a frame's children to where its auto-layout puts them. */
export function applyLayout(editor: Editor, frameId: TLShapeId) {
  const frame = editor.getShape(frameId)
  if (!frame || frame.type !== "design-frame") return
  const children = editor
    .getSortedChildIdsForParent(frameId)
    .map((id) => editor.getShape(id))
    .filter((shape): shape is TLShape => !!shape && isDesignShape(shape))
  const placed = layoutChildren(
    frame.props,
    children.map((child) => {
      const bounds = editor.getShapeGeometry(child).bounds
      return { id: child.id, w: bounds.w, h: bounds.h }
    }),
  )
  editor.updateShapes(placed.map(({ id, x, y }) => ({ id: id as TLShapeId, type: editor.getShape(id as TLShapeId)!.type, x, y })))
}

type Tool = "select" | "hand"

export interface DesignCanvasProps {
  doc: DesignDoc
  /** Changes when the doc was replaced from elsewhere (the AI, another tab): the board reloads. */
  revision: number
  dark: boolean
  assets: DesignAssets
  onChange(doc: DesignDoc): void
  /** Asks the person for an image's worktree path or URL. */
  pickImage(): Promise<string | null>
}

/**
 * The Design board: a tldraw editor holding only the design's own shapes,
 * with a toolbar for adding shapes and layouts and an inspector for the
 * selection. tldraw's own interface is hidden: its shapes take a fixed
 * palette, and a design needs any colour.
 */
export function DesignCanvas({ doc, revision, dark, assets, onChange, pickImage }: DesignCanvasProps) {
  const [editor, setEditor] = React.useState<Editor | null>(null)
  const onChangeRef = React.useRef(onChange)
  onChangeRef.current = onChange
  const titleRef = React.useRef(doc.title)
  titleRef.current = doc.title
  const docRef = React.useRef(doc)
  docRef.current = doc

  const onMount = React.useCallback((mounted: Editor) => {
    loadBoard(mounted, docRef.current)
    mounted.zoomToFit({ animation: { duration: 0 } })
    let handle: ReturnType<typeof setTimeout> | null = null
    const stop = mounted.store.listen(
      () => {
        if (handle) clearTimeout(handle)
        handle = setTimeout(() => onChangeRef.current(boardToDoc(readBoard(mounted), titleRef.current)), 500)
      },
      { scope: "document", source: "user" },
    )
    setEditor(mounted)
    return () => {
      stop()
      if (handle) clearTimeout(handle)
    }
  }, [])

  // A new version from elsewhere: drawn over what is here (the view only
  // passes one when there is nothing unsaved to lose).
  const loaded = React.useRef(revision)
  React.useEffect(() => {
    if (!editor || loaded.current === revision) return
    loaded.current = revision
    loadBoard(editor, doc)
  }, [editor, revision, doc])

  return (
    <DesignAssetsContext.Provider value={assets}>
      <div className="relative min-h-0 flex-1" data-testid="design-canvas">
        <Tldraw
          hideUi
          shapeUtils={DESIGN_SHAPE_UTILS}
          onMount={onMount}
          colorScheme={dark ? "dark" : "light"}
          licenseKey={process.env.NEXT_PUBLIC_TLDRAW_LICENSE_KEY}
          autoFocus
        />
        {editor && <Toolbar editor={editor} pickImage={pickImage} assets={assets} title={doc.title} />}
        {editor && <DesignInspector editor={editor} onApplyLayout={(id) => applyLayout(editor, id)} />}
        {editor && <Shortcuts editor={editor} />}
        <TldrawLicenseNotice />
      </div>
    </DesignAssetsContext.Provider>
  )
}

/** Where a new shape goes: in the selected frame, or the frame under the middle of the view. */
function insertionPoint(editor: Editor, w: number, h: number): { x: number; y: number; parentId?: TLShapeId } {
  const center = editor.getViewportPageBounds().center
  const selected = editor.getOnlySelectedShape()
  const frame =
    selected?.type === "design-frame"
      ? selected
      : (editor.getShapeAtPoint(center, { hitInside: true, filter: (s) => s.type === "design-frame" }) ?? null)
  if (frame) {
    const local = editor.getPointInShapeSpace(frame, center)
    return { x: local.x - w / 2, y: local.y - h / 2, parentId: frame.id }
  }
  return { x: center.x - w / 2, y: center.y - h / 2 }
}

function takenIds(editor: Editor): Set<string> {
  return new Set([...editor.getCurrentPageShapeIds()].map(nodeId))
}

type ExportFormat = "png" | "jpeg" | "pdf"

/** Exports are drawn at twice their size, sharp on a high-density screen or in print. */
const EXPORT_PIXEL_RATIO = 2

/**
 * The selection, or every frame, as a file: one picture for PNG and JPG;
 * for PDF a page per frame (the selection is one page). HTML parts are drawn
 * by the server's browser (`DesignHtmlUtil.toSvg`).
 */
async function exportDesign(editor: Editor, assets: DesignAssets, title: string, format: ExportFormat): Promise<string[]> {
  const selected = editor.getSelectedShapeIds()
  const frames = editor
    .getCurrentPageShapesSorted()
    .filter((s) => s.type === "design-frame" && s.parentId === editor.getCurrentPageId())
    .map((s) => s.id)
  const ids = selected.length ? selected : frames
  if (!ids.length) throw new Error("There is nothing on the board to export.")
  const onlyFrames = ids.every((id) => editor.getShape(id)?.type === "design-frame")
  const run = { assets, pixelRatio: EXPORT_PIXEL_RATIO, problems: new Set<string>() }
  DESIGN_EXPORTS.set(editor, run)
  try {
    const render = (shapes: TLShapeId[], as: "png" | "jpeg") =>
      editor.toImage(shapes, {
        format: as,
        pixelRatio: EXPORT_PIXEL_RATIO,
        // A frame is the artboard: exactly its edges. Loose shapes get a margin.
        padding: onlyFrames ? 0 : 32,
        // JPEG has no transparency; a PNG keeps it where no frame fills.
        background: as === "jpeg",
        darkMode: false,
        quality: 0.92,
      })
    const name = exportFileName(title)
    if (format === "pdf") {
      const groups = selected.length ? [ids] : ids.map((id) => [id])
      const pages = []
      for (const group of groups) {
        const { blob } = await render(group, "jpeg")
        const bitmap = await createImageBitmap(blob)
        pages.push({
          jpeg: new Uint8Array(await blob.arrayBuffer()),
          width: bitmap.width / EXPORT_PIXEL_RATIO,
          height: bitmap.height / EXPORT_PIXEL_RATIO,
          pixels: { width: bitmap.width, height: bitmap.height },
        })
        bitmap.close()
      }
      downloadBlob(jpegsToPdf(pages), `${name}.pdf`)
    } else {
      const { blob } = await render(ids, format)
      downloadBlob(blob, `${name}.${format === "jpeg" ? "jpg" : "png"}`)
    }
    return [...run.problems]
  } finally {
    DESIGN_EXPORTS.delete(editor)
  }
}

function Toolbar({
  editor,
  pickImage,
  assets,
  title,
}: {
  editor: Editor
  pickImage(): Promise<string | null>
  assets: DesignAssets
  title: string
}) {
  const toast = useToast()
  const [exporting, setExporting] = React.useState(false)
  const tool = useValue("tool", () => editor.getCurrentToolId() as Tool, [editor])
  const canUndo = useValue("undo", () => editor.getCanUndo(), [editor])
  const canRedo = useValue("redo", () => editor.getCanRedo(), [editor])

  const add = (prefix: string, type: DesignShapeType, w: number, h: number, props: Record<string, unknown>) => {
    const at = insertionPoint(editor, w, h)
    const id = createShapeId(freshId(prefix, takenIds(editor)))
    editor.markHistoryStoppingPoint("add shape")
    editor.createShape({ id, type, x: at.x, y: at.y, ...(at.parentId ? { parentId: at.parentId } : {}), props: { w, h, ...props } } as never)
    editor.select(id)
    editor.setCurrentTool("select")
    return id
  }

  const addFrame = () => {
    // Frames go beside what is there, never inside another frame.
    const bounds = editor.getCurrentPageBounds()
    const x = bounds ? bounds.maxX + 100 : 0
    const y = bounds ? bounds.minY : 0
    const id = createShapeId(freshId("frame", takenIds(editor)))
    editor.markHistoryStoppingPoint("add frame")
    editor.createShape({ id, type: "design-frame", x, y, props: { w: 1080, h: 1350, name: "Frame" } } as never)
    editor.select(id)
    editor.zoomToSelection({ animation: { duration: 200 } })
  }

  const addTemplate = (templateId: string) => {
    const template = DESIGN_TEMPLATES.find((t) => t.id === templateId)
    if (!template) return
    const bounds = editor.getCurrentPageBounds()
    const prefix = freshId(template.id, takenIds(editor))
    const nodes = template.build(bounds ? Math.round(bounds.maxX + 100) : 0, bounds ? Math.round(bounds.minY) : 0, prefix)
    const shapes = docToBoard({ version: 1, title: "", nodes })
    editor.markHistoryStoppingPoint("add layout")
    editor.createShapes(
      shapes.map((shape) => ({
        id: createShapeId(shape.id),
        type: shape.type,
        x: shape.x,
        y: shape.y,
        ...(shape.parent ? { parentId: createShapeId(shape.parent) } : {}),
        props: shape.props,
      })) as never,
    )
    editor.select(createShapeId(nodes[0]!.id))
    editor.zoomToSelection({ animation: { duration: 200 } })
  }

  const exportAs = (format: ExportFormat) => {
    if (exporting) return
    setExporting(true)
    exportDesign(editor, assets, title, format)
      .then((problems) => {
        if (problems.length) toast({ tone: "error", title: "Exported, with parts missing", description: problems.join(" · ") })
      })
      .catch((error: unknown) => toast({ tone: "error", title: "Could not export the design", description: error instanceof Error ? error.message : undefined }))
      .finally(() => setExporting(false))
  }

  const button = (label: string, icon: React.ReactNode, onClick: () => void, active = false, disabled = false) => (
    <Button
      key={label}
      variant="ghost"
      size="icon"
      title={label}
      aria-label={label}
      aria-pressed={active || undefined}
      disabled={disabled}
      onClick={onClick}
      className={cn("size-8", active && "bg-ucch-active-bg text-foreground")}
    >
      {icon}
    </Button>
  )

  return (
    <div
      className="bg-popover text-popover-foreground border-border absolute top-3 left-1/2 z-[300] flex -translate-x-1/2 items-center gap-0.5 rounded-xl border p-1 shadow-md"
      data-testid="design-toolbar"
    >
      {button("Select (V)", <MousePointer2Icon className="size-4" />, () => editor.setCurrentTool("select"), tool === "select")}
      {button("Hand (H)", <HandIcon className="size-4" />, () => editor.setCurrentTool("hand"), tool === "hand")}
      <div className="bg-border mx-1 h-5 w-px" />
      {button("Frame", <FrameIcon className="size-4" />, addFrame)}
      {button("Rectangle", <SquareIcon className="size-4" />, () => add("rect", "design-rect", 240, 160, { kind: "rect", fill: DEFAULTS.rectFill }))}
      {button("Ellipse", <CircleIcon className="size-4" />, () => add("ellipse", "design-rect", 160, 160, { kind: "ellipse", fill: DEFAULTS.rectFill }))}
      {button("Text", <TypeIcon className="size-4" />, () => {
        const id = add("text", "design-text", 0, 0, { ...estimateTextBox("Text", DEFAULTS.textSize), text: "Text" })
        editor.setEditingShape(id)
      })}
      {button("Line", <MinusIcon className="size-4" />, () => add("line", "design-line", 240, 0, {}))}
      {button("Image", <ImageIcon className="size-4" />, () => {
        void pickImage().then((src) => {
          if (src) add("image", "design-image", 400, 300, { src })
        })
      })}
      <DropdownMenu>
        <DropdownMenuTrigger
          title="Insert a layout"
          className="hover:bg-muted aria-expanded:bg-muted flex h-8 items-center gap-1.5 rounded-md px-2 text-sm transition-colors"
        >
          <LayoutTemplateIcon className="size-4" />
          Layouts
        </DropdownMenuTrigger>
        <DropdownMenuContent align="center" className="w-64">
          {DESIGN_TEMPLATES.map((template) => (
            <DropdownMenuItem key={template.id} onClick={() => addTemplate(template.id)}>
              <div className="flex flex-col">
                <span>{template.label}</span>
                <span className="text-muted-foreground text-xs">{template.description}</span>
              </div>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <div className="bg-border mx-1 h-5 w-px" />
      {button("Undo", <Undo2Icon className="size-4" />, () => editor.undo(), false, !canUndo)}
      {button("Redo", <Redo2Icon className="size-4" />, () => editor.redo(), false, !canRedo)}
      <DropdownMenu>
        <DropdownMenuTrigger
          title={exporting ? "Exporting…" : "Export the selection, or every frame"}
          disabled={exporting}
          className="hover:bg-muted aria-expanded:bg-muted grid size-8 place-items-center rounded-md transition-colors disabled:opacity-60"
        >
          {exporting ? <Loader2Icon className="size-4 animate-spin" /> : <DownloadIcon className="size-4" />}
          <span className="sr-only">Export</span>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onClick={() => exportAs("png")}>Export PNG</DropdownMenuItem>
          <DropdownMenuItem onClick={() => exportAs("jpeg")}>Export JPG</DropdownMenuItem>
          <DropdownMenuItem onClick={() => exportAs("pdf")}>Export PDF</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

/**
 * The keys tldraw's hidden interface would have handled, and the tool
 * letters of this toolbar. Only while focus is on the board, not in a field.
 */
function Shortcuts({ editor }: { editor: Editor }) {
  React.useEffect(() => {
    const container = editor.getContainer()
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return
      if (editor.getEditingShapeId()) return
      const mod = event.metaKey || event.ctrlKey
      const key = event.key.toLowerCase()
      const handled = (() => {
        if (mod && key === "z") return event.shiftKey ? editor.redo() : editor.undo()
        if (mod && key === "y") return editor.redo()
        if (mod && key === "a") return editor.selectAll()
        if (mod && key === "d") {
          const ids = editor.getSelectedShapeIds()
          if (!ids.length) return false
          editor.markHistoryStoppingPoint("duplicate")
          return editor.duplicateShapes(ids, { x: 24, y: 24 })
        }
        if (mod) return false
        if (key === "delete" || key === "backspace") {
          const ids = editor.getSelectedShapeIds()
          if (!ids.length) return false
          editor.markHistoryStoppingPoint("delete")
          return editor.deleteShapes(ids)
        }
        if (key === "escape") return editor.selectNone()
        if (key === "v") return editor.setCurrentTool("select")
        if (key === "h") return editor.setCurrentTool("hand")
        if (key.startsWith("arrow")) {
          const ids = editor.getSelectedShapeIds()
          if (!ids.length) return false
          const step = event.shiftKey ? 10 : 1
          const dx = key === "arrowleft" ? -step : key === "arrowright" ? step : 0
          const dy = key === "arrowup" ? -step : key === "arrowdown" ? step : 0
          return editor.nudgeShapes(ids, { x: dx, y: dy })
        }
        return false
      })()
      if (handled !== false) event.preventDefault()
    }
    container.addEventListener("keydown", onKey)
    return () => container.removeEventListener("keydown", onKey)
  }, [editor])
  return null
}
