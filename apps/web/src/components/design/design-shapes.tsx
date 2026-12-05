"use client"

import * as React from "react"
import {
  BaseBoxShapeUtil,
  BaseFrameLikeShapeUtil,
  Ellipse2d,
  HTMLContainer,
  Rectangle2d,
  T,
  resizeBox,
  useEditor,
  useValue,
  type Geometry2d,
  type Editor,
  type RecordProps,
  type TLResizeInfo,
  type TLShape,
} from "tldraw"

import {
  DEFAULTS,
  estimateTextBox,
  type FrameProps,
  type LineProps,
  type MediaProps,
  type RectProps,
  type TextProps,
} from "@/lib/design-doc"

declare module "tldraw" {
  interface TLGlobalShapePropsMap {
    "design-frame": FrameProps
    "design-rect": RectProps
    "design-text": TextProps
    "design-image": MediaProps
    "design-html": MediaProps
    "design-line": LineProps
  }
}

type FrameShape = TLShape<"design-frame">
type RectShape = TLShape<"design-rect">
type TextShape = TLShape<"design-text">
type ImageShape = TLShape<"design-image">
type HtmlShape = TLShape<"design-html">
type LineShape = TLShape<"design-line">

/**
 * What the shapes need from the page around the board: a design's images
 * and HTML parts are files in the session's worktree, fetched with the
 * person's own credentials, which the shapes cannot do themselves.
 */
export interface DesignAssets {
  /** A URL an `<img>` can load for a worktree path or an https URL. */
  imageUrl(src: string): string
  /** The HTML part, ready for a sandboxed frame; null while it loads or when it cannot. */
  useHtml(src: string): { html: string | null; error: string | null }
  /** An image as a data URL, for an export to embed. */
  imageDataUrl(src: string): Promise<string>
  /** The HTML part drawn at `w`×`h` (by the server's browser), as a data URL. */
  htmlSnapshot(src: string, w: number, h: number, pixelRatio: number): Promise<string>
}

export const DesignAssetsContext = React.createContext<DesignAssets | null>(null)

/**
 * An export in progress on an editor: what the shapes' `toSvg`, which runs
 * outside React, reaches the worktree with, and where it notes what it
 * could not draw.
 */
export interface DesignExportRun {
  assets: DesignAssets
  pixelRatio: number
  problems: Set<string>
}
export const DESIGN_EXPORTS = new WeakMap<Editor, DesignExportRun>()

function useAssets(): DesignAssets {
  const assets = React.useContext(DesignAssetsContext)
  if (!assets) throw new Error("design shapes need a DesignAssetsContext")
  return assets
}

const FONT_FAMILY: Record<TextProps["font"], string> = {
  sans: "Inter, ui-sans-serif, system-ui, sans-serif",
  serif: "ui-serif, Georgia, 'Times New Roman', serif",
  mono: "ui-monospace, SFMono-Regular, Menlo, monospace",
  draw: "'Comic Sans MS', 'Marker Felt', cursive",
}
const TEXT_ALIGN: Record<TextProps["align"], "left" | "center" | "right"> = {
  start: "left",
  middle: "center",
  end: "right",
}

function rectPath(w: number, h: number): Path2D {
  const path = new Path2D()
  path.rect(0, 0, w, h)
  return path
}

const box = { w: T.number, h: T.number, name: T.string }

// --- Frame -----------------------------------------------------------------

/** An artboard: clips and holds what is put in it, and is what gets exported. */
export class DesignFrameUtil extends BaseFrameLikeShapeUtil<FrameShape> {
  static override type = "design-frame" as const
  static override props: RecordProps<FrameShape> = {
    ...box,
    fill: T.string,
    layout: T.literalEnum("none", "row", "column", "grid"),
    gap: T.number,
    padding: T.number,
    columns: T.number,
  }

  override getDefaultProps(): FrameProps {
    return { w: 1080, h: 1350, name: "", fill: DEFAULTS.frameFill, layout: "none", gap: 24, padding: 32, columns: 2 }
  }

  override canEdit(): boolean {
    return false
  }

  override component(shape: FrameShape) {
    return <FrameBody shape={shape} />
  }

  override getIndicatorPath(shape: FrameShape) {
    return rectPath(shape.props.w, shape.props.h)
  }

  override toSvg(shape: FrameShape) {
    return <rect width={shape.props.w} height={shape.props.h} fill={shape.props.fill || "none"} />
  }
}

function FrameBody({ shape }: { shape: FrameShape }) {
  const editor = useEditor()
  // The label is drawn at a constant size on screen, like any design tool's.
  const zoom = useValue("zoom", () => editor.getZoomLevel(), [editor])
  return (
    <HTMLContainer style={{ width: shape.props.w, height: shape.props.h, background: shape.props.fill, pointerEvents: "all" }}>
      <div
        className="text-muted-foreground pointer-events-none absolute left-0 truncate whitespace-nowrap"
        style={{ top: -22 / zoom, fontSize: 12 / zoom, lineHeight: `${16 / zoom}px`, maxWidth: shape.props.w }}
      >
        {shape.props.name || "Frame"}
        {shape.props.layout !== "none" ? ` · ${shape.props.layout}` : ""}
      </div>
    </HTMLContainer>
  )
}

// --- Rectangle and ellipse -------------------------------------------------

export class DesignRectUtil extends BaseBoxShapeUtil<RectShape> {
  static override type = "design-rect" as const
  static override props: RecordProps<RectShape> = {
    ...box,
    kind: T.literalEnum("rect", "ellipse"),
    fill: T.string,
    stroke: T.string,
    strokeWidth: T.number,
    radius: T.number,
  }

  override getDefaultProps(): RectProps {
    return { w: 240, h: 160, kind: "rect", name: "", fill: DEFAULTS.rectFill, stroke: "", strokeWidth: 0, radius: 0 }
  }

  override getGeometry(shape: RectShape): Geometry2d {
    const { w, h } = shape.props
    return shape.props.kind === "ellipse"
      ? new Ellipse2d({ width: w, height: h, isFilled: true })
      : new Rectangle2d({ width: w, height: h, isFilled: true })
  }

  override component(shape: RectShape) {
    const p = shape.props
    return (
      <HTMLContainer
        style={{
          width: p.w,
          height: p.h,
          background: p.fill || "transparent",
          border: p.stroke && p.strokeWidth > 0 ? `${p.strokeWidth}px solid ${p.stroke}` : undefined,
          borderRadius: p.kind === "ellipse" ? "50%" : p.radius,
          boxSizing: "border-box",
        }}
      />
    )
  }

  override getIndicatorPath(shape: RectShape) {
    const { w, h, kind, radius } = shape.props
    const path = new Path2D()
    if (kind === "ellipse") path.ellipse(w / 2, h / 2, w / 2, h / 2, 0, 0, Math.PI * 2)
    else path.roundRect(0, 0, w, h, Math.min(radius, w / 2, h / 2))
    return path
  }

  override toSvg(shape: RectShape) {
    const p = shape.props
    const stroke = p.stroke && p.strokeWidth > 0 ? { stroke: p.stroke, strokeWidth: p.strokeWidth } : {}
    return p.kind === "ellipse" ? (
      <ellipse cx={p.w / 2} cy={p.h / 2} rx={p.w / 2} ry={p.h / 2} fill={p.fill || "none"} {...stroke} />
    ) : (
      <rect width={p.w} height={p.h} rx={p.radius} fill={p.fill || "none"} {...stroke} />
    )
  }
}

// --- Text --------------------------------------------------------------------

export class DesignTextUtil extends BaseBoxShapeUtil<TextShape> {
  static override type = "design-text" as const
  static override props: RecordProps<TextShape> = {
    ...box,
    autoWidth: T.boolean,
    text: T.string,
    size: T.number,
    font: T.literalEnum("sans", "serif", "mono", "draw"),
    weight: T.number,
    color: T.string,
    align: T.literalEnum("start", "middle", "end"),
  }

  override getDefaultProps(): TextProps {
    const text = "Text"
    return {
      ...estimateTextBox(text, DEFAULTS.textSize),
      autoWidth: true,
      name: "",
      text,
      size: DEFAULTS.textSize,
      font: "sans",
      weight: 400,
      color: DEFAULTS.textColor,
      align: "start",
    }
  }

  override canEdit(): boolean {
    return true
  }

  override onResize(shape: TextShape, info: TLResizeInfo<TextShape>) {
    // A width set by hand is a wrapping width from then on.
    const resized = resizeBox(shape, info)
    return { ...resized, props: { ...resized.props, autoWidth: false } }
  }

  override component(shape: TextShape) {
    return <TextBody shape={shape} />
  }

  override getIndicatorPath(shape: TextShape) {
    return rectPath(shape.props.w, shape.props.h)
  }

  override toSvg(shape: TextShape) {
    const p = shape.props
    const x = p.align === "start" ? 0 : p.align === "middle" ? p.w / 2 : p.w
    return (
      <text
        fontFamily={FONT_FAMILY[p.font]}
        fontSize={p.size}
        fontWeight={p.weight}
        fill={p.color}
        textAnchor={p.align}
      >
        {p.text.split("\n").map((line, i) => (
          <tspan key={i} x={x} y={p.size * (1 + i * 1.25)}>
            {line}
          </tspan>
        ))}
      </text>
    )
  }
}

function TextBody({ shape }: { shape: TextShape }) {
  const editor = useEditor()
  const editing = useValue("editing", () => editor.getEditingShapeId() === shape.id, [editor, shape.id])
  const p = shape.props
  const style: React.CSSProperties = {
    fontFamily: FONT_FAMILY[p.font],
    fontSize: p.size,
    fontWeight: p.weight,
    color: p.color,
    textAlign: TEXT_ALIGN[p.align],
    lineHeight: 1.25,
    whiteSpace: p.autoWidth ? "pre" : "pre-wrap",
    overflowWrap: "break-word",
    width: p.w,
    minHeight: p.h,
  }
  if (!editing) {
    return (
      <HTMLContainer style={{ width: p.w, height: p.h, overflow: "visible" }}>
        <div style={style}>{p.text || " "}</div>
      </HTMLContainer>
    )
  }
  return (
    <HTMLContainer style={{ width: p.w, height: p.h, overflow: "visible", pointerEvents: "all" }}>
      <textarea
        autoFocus
        aria-label="Text"
        defaultValue={p.text}
        onPointerDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          event.stopPropagation()
          if (event.key === "Escape") editor.setEditingShape(null)
        }}
        onChange={(event) => {
          const text = event.target.value
          const fit = estimateTextBox(text, p.size, p.autoWidth ? undefined : p.w)
          editor.updateShape({ id: shape.id, type: "design-text", props: { text, w: fit.w, h: fit.h } })
        }}
        className="resize-none border-0 bg-transparent p-0"
        // The text itself is what is being edited, caret and all, as on the
        // canvas of any design tool: a focus ring would sit on the artwork.
        style={{ ...style, height: p.h, overflow: "hidden", outline: "none" }}
      />
    </HTMLContainer>
  )
}

// --- Image -----------------------------------------------------------------

export class DesignImageUtil extends BaseBoxShapeUtil<ImageShape> {
  static override type = "design-image" as const
  static override props: RecordProps<ImageShape> = { ...box, src: T.string }

  override getDefaultProps(): MediaProps {
    return { w: 400, h: 300, name: "", src: "" }
  }

  override component(shape: ImageShape) {
    return <ImageBody shape={shape} />
  }

  override getIndicatorPath(shape: ImageShape) {
    return rectPath(shape.props.w, shape.props.h)
  }

  override async toSvg(shape: ImageShape) {
    const { w, h, src } = shape.props
    const run = DESIGN_EXPORTS.get(this.editor)
    if (!src) return <rect width={w} height={h} fill={DEFAULTS.rectFill} />
    try {
      const href = run ? await run.assets.imageDataUrl(src) : src
      // `slice` covers the box and is clipped to it, as `object-fit: cover` is on the board.
      return <image href={href} width={w} height={h} preserveAspectRatio="xMidYMid slice" />
    } catch (error) {
      run?.problems.add(error instanceof Error ? error.message : `Could not load ${src}`)
      return <rect width={w} height={h} fill={DEFAULTS.rectFill} />
    }
  }
}

function ImageBody({ shape }: { shape: ImageShape }) {
  const assets = useAssets()
  const [failed, setFailed] = React.useState(false)
  const { w, h, src } = shape.props
  return (
    <HTMLContainer style={{ width: w, height: h, overflow: "hidden" }}>
      {failed || !src ? (
        <div className="bg-muted text-muted-foreground flex size-full items-center justify-center p-2 text-center text-xs">
          {src ? `Could not load ${src}` : "No image"}
        </div>
      ) : (
        // eslint-disable-next-line @next/next/no-img-element -- a worktree file, not a static asset
        <img
          src={assets.imageUrl(src)}
          alt={shape.props.name || src}
          draggable={false}
          onError={() => setFailed(true)}
          style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }}
        />
      )}
    </HTMLContainer>
  )
}

// --- HTML part -------------------------------------------------------------

/**
 * A layout the AI coded: a standalone HTML file shown in a sandboxed frame
 * at the node's exact size. Moved and resized like any shape; double-click
 * to interact with what is inside (scroll it, try its hover states).
 */
export class DesignHtmlUtil extends BaseBoxShapeUtil<HtmlShape> {
  static override type = "design-html" as const
  static override props: RecordProps<HtmlShape> = { ...box, src: T.string }

  override getDefaultProps(): MediaProps {
    return { w: 1080, h: 1350, name: "", src: "" }
  }

  override canEdit(): boolean {
    return true
  }

  override component(shape: HtmlShape) {
    return <HtmlBody shape={shape} />
  }

  override getIndicatorPath(shape: HtmlShape) {
    return rectPath(shape.props.w, shape.props.h)
  }

  override async toSvg(shape: HtmlShape) {
    // A sandboxed frame cannot be painted into an export: the server's
    // browser draws the part, and the box stands in when it cannot.
    const { w, h, src } = shape.props
    const run = DESIGN_EXPORTS.get(this.editor)
    if (run && src) {
      try {
        const href = await run.assets.htmlSnapshot(src, w, h, run.pixelRatio)
        return <image href={href} width={w} height={h} preserveAspectRatio="none" />
      } catch (error) {
        run.problems.add(error instanceof Error ? error.message : `Could not draw ${src}`)
      }
    }
    return (
      <g>
        <rect width={shape.props.w} height={shape.props.h} fill={DEFAULTS.rectFill} />
        <text x={16} y={32} fontSize={20} fill={DEFAULTS.textColor} fontFamily={FONT_FAMILY.sans}>
          {shape.props.src}
        </text>
      </g>
    )
  }
}

function HtmlBody({ shape }: { shape: HtmlShape }) {
  const editor = useEditor()
  const assets = useAssets()
  const { html, error } = assets.useHtml(shape.props.src)
  const editing = useValue("editing", () => editor.getEditingShapeId() === shape.id, [editor, shape.id])
  const { w, h } = shape.props
  return (
    <HTMLContainer style={{ width: w, height: h, overflow: "hidden", pointerEvents: editing ? "all" : "none" }}>
      {html !== null ? (
        <iframe
          title={shape.props.name || shape.props.src}
          srcDoc={html}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          style={{ width: w, height: h, border: 0, display: "block", background: "transparent" }}
        />
      ) : (
        <div className="bg-muted text-muted-foreground flex size-full items-center justify-center p-4 text-center text-sm">
          {error ?? `Loading ${shape.props.src}`}
        </div>
      )}
    </HTMLContainer>
  )
}

// --- Line --------------------------------------------------------------------

export class DesignLineUtil extends BaseBoxShapeUtil<LineShape> {
  static override type = "design-line" as const
  static override props: RecordProps<LineShape> = {
    ...box,
    down: T.boolean,
    stroke: T.string,
    strokeWidth: T.number,
  }

  override getDefaultProps(): LineProps {
    return { w: 240, h: 0, name: "", down: true, stroke: DEFAULTS.stroke, strokeWidth: DEFAULTS.strokeWidth }
  }

  override getGeometry(shape: LineShape): Geometry2d {
    // A flat line still needs something to click.
    return new Rectangle2d({ width: Math.max(shape.props.w, 1), height: Math.max(shape.props.h, 1), isFilled: true })
  }

  override component(shape: LineShape) {
    const p = shape.props
    return (
      <HTMLContainer style={{ width: Math.max(p.w, 1), height: Math.max(p.h, 1), overflow: "visible" }}>
        <svg width={Math.max(p.w, 1)} height={Math.max(p.h, 1)} style={{ overflow: "visible", display: "block" }}>
          {this.toSvg(shape)}
        </svg>
      </HTMLContainer>
    )
  }

  override getIndicatorPath(shape: LineShape) {
    const { w, h, down } = shape.props
    const path = new Path2D()
    path.moveTo(0, down ? 0 : h)
    path.lineTo(w, down ? h : 0)
    return path
  }

  override toSvg(shape: LineShape) {
    const { w, h, down, stroke, strokeWidth } = shape.props
    return <line x1={0} y1={down ? 0 : h} x2={w} y2={down ? h : 0} stroke={stroke} strokeWidth={strokeWidth} strokeLinecap="round" />
  }
}

export const DESIGN_SHAPE_UTILS = [
  DesignFrameUtil,
  DesignRectUtil,
  DesignTextUtil,
  DesignImageUtil,
  DesignHtmlUtil,
  DesignLineUtil,
]
