"use client"

import * as React from "react"
import { useValue, type Editor, type TLShape, type TLShapeId } from "tldraw"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { DESIGN_SHAPE_TYPES, estimateTextBox, swatchColor, type DesignShapeType } from "@/lib/design-doc"

const DESIGN_TYPES = new Set<string>(DESIGN_SHAPE_TYPES)

type AnyDesignShape = TLShape<DesignShapeType>

/**
 * The selected shape's properties, at the board's right edge: position and
 * size, and what its kind has -- fill and stroke, type, a frame's
 * auto-layout. Each change is one undo step.
 */
export function DesignInspector({ editor, onApplyLayout }: { editor: Editor; onApplyLayout(id: TLShapeId): void }) {
  const shape = useValue(
    "selected design shape",
    () => {
      const only = editor.getOnlySelectedShape()
      return only && DESIGN_TYPES.has(only.type) ? (only as AnyDesignShape) : null
    },
    [editor],
  )
  const count = useValue("selection size", () => editor.getSelectedShapeIds().length, [editor])
  if (!shape) {
    return count > 1 ? (
      <Panel>
        <p className="text-muted-foreground text-xs">{count} selected</p>
        <AlignRow editor={editor} />
      </Panel>
    ) : null
  }
  return (
    <Panel>
      <ShapeFields key={shape.id} editor={editor} shape={shape} onApplyLayout={onApplyLayout} />
    </Panel>
  )
}

function Panel({ children }: { children: React.ReactNode }) {
  return (
    <aside
      className="bg-popover text-popover-foreground border-border absolute top-3 right-3 bottom-3 z-[300] flex w-60 flex-col gap-3 overflow-y-auto rounded-xl border p-3 text-sm shadow-md"
      data-testid="design-inspector"
      // Typing here is not a board shortcut.
      onKeyDown={(event) => event.stopPropagation()}
    >
      {children}
    </aside>
  )
}

function AlignRow({ editor }: { editor: Editor }) {
  const ids = () => editor.getSelectedShapeIds()
  const align = (how: "left" | "center-horizontal" | "right" | "top" | "center-vertical" | "bottom") => {
    editor.markHistoryStoppingPoint("align")
    editor.alignShapes(ids(), how)
  }
  return (
    <div className="grid grid-cols-3 gap-1">
      {(
        [
          ["left", "Left"],
          ["center-horizontal", "Centre"],
          ["right", "Right"],
          ["top", "Top"],
          ["center-vertical", "Middle"],
          ["bottom", "Bottom"],
        ] as const
      ).map(([how, label]) => (
        <Button key={how} variant="outline" size="sm" className="h-7 px-1 text-xs" onClick={() => align(how)}>
          {label}
        </Button>
      ))}
    </div>
  )
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-1.5">
      <h3 className="text-muted-foreground text-xs font-medium">{title}</h3>
      {children}
    </section>
  )
}

function NumberField({ label, value, onCommit, min }: { label: string; value: number; onCommit(value: number): void; min?: number }) {
  const [text, setText] = React.useState(String(Math.round(value * 100) / 100))
  React.useEffect(() => setText(String(Math.round(value * 100) / 100)), [value])
  const commit = () => {
    const n = Number(text)
    if (Number.isFinite(n) && (min === undefined || n >= min)) onCommit(n)
    else setText(String(Math.round(value * 100) / 100))
  }
  return (
    <label className="flex items-center gap-1.5">
      <span className="text-muted-foreground w-5 shrink-0 text-xs">{label}</span>
      <Input
        inputMode="decimal"
        value={text}
        onChange={(event) => setText(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => event.key === "Enter" && commit()}
        className="h-7 px-1.5 text-xs md:text-xs"
        aria-label={label}
      />
    </label>
  )
}

function ColorField({ label, value, onCommit, allowNone }: { label: string; value: string; onCommit(value: string): void; allowNone?: boolean }) {
  const [text, setText] = React.useState(value)
  React.useEffect(() => setText(value), [value])
  return (
    <div className="flex items-center gap-1.5">
      <input
        type="color"
        aria-label={`${label} colour`}
        value={swatchColor(value)}
        onChange={(event) => onCommit(event.target.value)}
        className="border-input size-7 shrink-0 cursor-pointer rounded-md border bg-transparent p-0.5"
      />
      <Input
        value={text}
        placeholder={allowNone ? "none" : undefined}
        onChange={(event) => setText(event.target.value)}
        onBlur={() => onCommit(text.trim())}
        onKeyDown={(event) => event.key === "Enter" && onCommit(text.trim())}
        className="h-7 px-1.5 font-mono text-xs md:text-xs"
        aria-label={label}
      />
    </div>
  )
}

function ShapeFields({ editor, shape, onApplyLayout }: { editor: Editor; shape: AnyDesignShape; onApplyLayout(id: TLShapeId): void }) {
  const update = (props: Record<string, unknown>, rest: Record<string, unknown> = {}) => {
    editor.markHistoryStoppingPoint("edit shape")
    editor.updateShape({ id: shape.id, type: shape.type, ...rest, props } as never)
  }
  const p = shape.props as unknown as Record<string, unknown> & { w: number; h: number; name: string }
  const page = editor.getShapePageTransform(shape.id).point()
  const moveTo = (x: number, y: number) => {
    // The fields are in page coordinates, as the file is; tldraw keeps a child relative to its frame.
    const parent = editor.getShape(shape.parentId as TLShapeId)
    const origin = parent ? editor.getShapePageTransform(parent.id).point() : { x: 0, y: 0 }
    editor.markHistoryStoppingPoint("move shape")
    editor.updateShape({ id: shape.id, type: shape.type, x: x - origin.x, y: y - origin.y })
  }
  const LABEL: Record<DesignShapeType, string> = {
    "design-frame": "Frame",
    "design-rect": p.kind === "ellipse" ? "Ellipse" : "Rectangle",
    "design-text": "Text",
    "design-image": "Image",
    "design-html": "HTML layout",
    "design-line": "Line",
  }

  return (
    <>
      <Section title={LABEL[shape.type]}>
        <Input
          defaultValue={p.name}
          placeholder="Name"
          onBlur={(event) => event.target.value !== p.name && update({ name: event.target.value })}
          className="h-7 text-xs md:text-xs"
          aria-label="Name"
        />
      </Section>
      <Section title="Position and size">
        <div className="grid grid-cols-2 gap-1.5">
          <NumberField label="X" value={page.x} onCommit={(x) => moveTo(x, page.y)} />
          <NumberField label="Y" value={page.y} onCommit={(y) => moveTo(page.x, y)} />
          <NumberField label="W" value={p.w} min={0} onCommit={(w) => update(shape.type === "design-text" ? { w, autoWidth: false } : { w })} />
          {shape.type !== "design-text" && <NumberField label="H" value={p.h} min={0} onCommit={(h) => update({ h })} />}
          <NumberField
            label="°"
            value={Math.round((shape.rotation * 180) / Math.PI)}
            onCommit={(deg) => update({}, { rotation: (deg * Math.PI) / 180 })}
          />
          <NumberField label="%" value={Math.round(shape.opacity * 100)} min={0} onCommit={(pct) => update({}, { opacity: Math.min(1, pct / 100) })} />
        </div>
      </Section>

      {shape.type === "design-frame" && (
        <>
          <Section title="Fill">
            <ColorField label="Fill" value={p.fill as string} onCommit={(fill) => update({ fill })} />
          </Section>
          <Section title="Auto-layout">
            <NativeSelect
              id={`layout-${shape.id}`}
              value={p.layout as string}
              onChange={(layout) => {
                update({ layout })
                if (layout !== "none") onApplyLayout(shape.id)
              }}
            >
              <option value="none">None</option>
              <option value="row">Row</option>
              <option value="column">Column</option>
              <option value="grid">Grid</option>
            </NativeSelect>
            {p.layout !== "none" && (
              <>
                <div className="grid grid-cols-2 gap-1.5">
                  <NumberField label="Gap" value={p.gap as number} min={0} onCommit={(gap) => (update({ gap }), onApplyLayout(shape.id))} />
                  <NumberField label="Pad" value={p.padding as number} min={0} onCommit={(padding) => (update({ padding }), onApplyLayout(shape.id))} />
                  {p.layout === "grid" && (
                    <NumberField label="Col" value={p.columns as number} min={1} onCommit={(columns) => (update({ columns }), onApplyLayout(shape.id))} />
                  )}
                </div>
                <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => onApplyLayout(shape.id)}>
                  Re-apply layout
                </Button>
              </>
            )}
          </Section>
        </>
      )}

      {shape.type === "design-rect" && (
        <>
          <Section title="Fill">
            <ColorField label="Fill" value={p.fill as string} allowNone onCommit={(fill) => update({ fill })} />
          </Section>
          <Section title="Stroke">
            <ColorField label="Stroke" value={p.stroke as string} allowNone onCommit={(stroke) => update({ stroke, ...(stroke && !(p.strokeWidth as number) ? { strokeWidth: 2 } : {}) })} />
            <div className="grid grid-cols-2 gap-1.5">
              <NumberField label="Wt" value={p.strokeWidth as number} min={0} onCommit={(strokeWidth) => update({ strokeWidth })} />
              {p.kind === "rect" && <NumberField label="Rad" value={p.radius as number} min={0} onCommit={(radius) => update({ radius })} />}
            </div>
          </Section>
        </>
      )}

      {shape.type === "design-text" && (
        <Section title="Type">
          <textarea
            defaultValue={p.text as string}
            aria-label="Text"
            rows={3}
            onBlur={(event) => {
              const text = event.target.value
              if (text === p.text) return
              const fit = estimateTextBox(text, p.size as number, p.autoWidth ? undefined : p.w)
              update({ text, w: fit.w, h: fit.h })
            }}
            className="border-input focus-visible:border-ring focus-visible:ring-ring rounded-lg border bg-transparent px-2 py-1 text-xs focus-visible:ring-2 focus-visible:outline-none"
          />
          <ColorField label="Colour" value={p.color as string} onCommit={(color) => update({ color })} />
          <div className="grid grid-cols-2 gap-1.5">
            <NumberField
              label="Sz"
              value={p.size as number}
              min={1}
              onCommit={(size) => update({ size, ...estimateTextBox(p.text as string, size, p.autoWidth ? undefined : p.w) })}
            />
            <NumberField label="Wt" value={p.weight as number} min={100} onCommit={(weight) => update({ weight: Math.min(900, Math.round(weight / 100) * 100) })} />
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            <NativeSelect id={`font-${shape.id}`} value={p.font as string} onChange={(font) => update({ font })}>
              <option value="sans">Sans</option>
              <option value="serif">Serif</option>
              <option value="mono">Mono</option>
              <option value="draw">Hand</option>
            </NativeSelect>
            <NativeSelect id={`align-${shape.id}`} value={p.align as string} onChange={(align) => update({ align })}>
              <option value="start">Left</option>
              <option value="middle">Centre</option>
              <option value="end">Right</option>
            </NativeSelect>
          </div>
        </Section>
      )}

      {(shape.type === "design-image" || shape.type === "design-html") && (
        <Section title={shape.type === "design-image" ? "Source" : "HTML file"}>
          <Input
            defaultValue={p.src as string}
            onBlur={(event) => event.target.value.trim() && event.target.value !== p.src && update({ src: event.target.value.trim() })}
            className="h-7 font-mono text-xs md:text-xs"
            aria-label="Source"
          />
          {shape.type === "design-html" && (
            <p className="text-muted-foreground text-xs">Double-click the layout to interact with it. Ask the AI to change what is inside.</p>
          )}
        </Section>
      )}

      {shape.type === "design-line" && (
        <Section title="Stroke">
          <ColorField label="Stroke" value={p.stroke as string} onCommit={(stroke) => update({ stroke })} />
          <NumberField label="Wt" value={p.strokeWidth as number} min={0} onCommit={(strokeWidth) => update({ strokeWidth })} />
        </Section>
      )}

      <Section title="Arrange">
        <div className="grid grid-cols-2 gap-1">
          <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => (editor.markHistoryStoppingPoint("front"), editor.bringToFront([shape.id]))}>
            To front
          </Button>
          <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => (editor.markHistoryStoppingPoint("back"), editor.sendToBack([shape.id]))}>
            To back
          </Button>
        </div>
      </Section>
    </>
  )
}
