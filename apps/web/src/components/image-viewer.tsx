"use client"

import * as React from "react"
import { MaximizeIcon, MinusIcon, PlusIcon, ScanIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { usePanZoom, type PanZoom } from "@/hooks/use-pan-zoom"
import { STEP_IN, STEP_OUT, type Size } from "@/lib/zoom"

/** A pannable, zoomable image. The gestures are `usePanZoom`'s. */
export function ImageViewer({
  src,
  alt,
  raster,
  onLoad,
  onError,
}: {
  src: string
  alt: string
  /** False for SVG, which is drawn from vectors and must never be pixelated. */
  raster: boolean
  onLoad: () => void
  onError: () => void
}) {
  const [content, setContent] = React.useState<Size | null>(null)
  const pan = usePanZoom(content)
  const { view } = pan

  // A new file in the same tab strip reuses this component; without this the
  // next image would inherit the last one's zoom and offset.
  React.useEffect(() => setContent(null), [src])

  return (
    // min-w-0: the picture is laid out at its full size inside, and must never
    // widen the pane it is being fitted to.
    <div className="relative flex min-h-0 w-full min-w-0 flex-1 flex-col">
      <div
        ref={pan.frame}
        // Focusable so the keyboard shortcuts have somewhere to land, and
        // labelled so what it is is not left to the image alone.
        tabIndex={0}
        role="img"
        aria-label={`${alt} — zoom ${Math.round(view.scale * 100)}%`}
        onPointerDown={(event) => void pan.onPointerDown(event)}
        onPointerMove={pan.onPointerMove}
        onPointerUp={(event) => void pan.onPointerUp(event)}
        onPointerCancel={(event) => void pan.onPointerUp(event)}
        onDoubleClick={pan.onDoubleClick}
        onKeyDown={pan.onKeyDown}
        className="focus-visible:ring-ring min-h-0 flex-1 overflow-hidden outline-none focus-visible:ring-1 focus-visible:ring-inset"
        style={{
          // The browser must not claim the gesture for scrolling or its own
          // page zoom, or the pointer events stop arriving mid-drag. This one
          // declaration is what makes the phone case work at all.
          touchAction: "none",
          cursor: pan.pannable ? "grab" : "default",
        }}
      >
        <div
          style={{
            // Origin at the top left so the transform is exactly the model
            // the arithmetic assumes; a centred origin would put half the
            // content size into every equation.
            transformOrigin: "0 0",
            transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
            width: content?.width,
            height: content?.height,
            willChange: "transform",
          }}
        >
          {/* eslint-disable-next-line @next/next/no-img-element -- the point
              is the raw element: next/image would proxy and re-encode a file
              from the user's own workspace, and cannot help with an SVG. */}
          <img
            src={src}
            alt={alt}
            draggable={false}
            onLoad={(event) => {
              const image = event.currentTarget
              setContent({
                // `naturalWidth` is 0 for an SVG with no intrinsic size; the
                // laid-out box is the honest fallback, and 300x150 is what
                // the browser gives such a file anyway.
                width: image.naturalWidth || image.width || 300,
                height: image.naturalHeight || image.height || 150,
              })
              onLoad()
            }}
            onError={onError}
            className="block h-full w-full select-none"
            style={{
              // Past a few times actual size, smoothing is a lie about what
              // is in the file -- and inspecting exact pixels is most of why
              // anyone zooms an asset this far. Never for SVG, which has no
              // pixels to show and re-renders sharp at any scale.
              imageRendering: raster && view.scale >= 3 ? "pixelated" : "auto",
              // The checkerboard rides with the image rather than sitting
              // behind the pane, so a transparent PNG reads as transparent
              // and the squares do not slide about underneath it.
              backgroundImage:
                "repeating-conic-gradient(color-mix(in oklch, var(--muted-foreground) 18%, transparent) 0% 25%, transparent 0% 50%)",
              backgroundSize: `${16 / view.scale}px ${16 / view.scale}px`,
            }}
          />
        </div>
      </div>

      {/* Over the image rather than above it: the pane is short, and a
          toolbar row would come out of the picture's height. */}
      <div className="bg-background/85 absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-0.5 rounded-lg border p-1 shadow-sm backdrop-blur-sm">
        <ZoomButtons pan={pan} />
        {content && (
          <span className="text-muted-foreground border-l pr-1 pl-2 font-mono text-[10px] tabular-nums">
            {content.width}×{content.height}
          </span>
        )}
      </div>
    </div>
  )
}

/** Out, the current zoom, in, and back to the whole picture. */
export function ZoomButtons({ pan: { view, zoomBy, reset, atFit } }: { pan: PanZoom }) {
  return (
    <>
      <Button
        variant="ghost"
        size="icon"
        className="size-7"
        onClick={() => zoomBy(STEP_OUT)}
        title="Zoom out (-)"
      >
        <MinusIcon className="size-3.5" />
        <span className="sr-only">Zoom out</span>
      </Button>

      {/* The readout is also the 1:1 button -- the two belong to the same
          thought, and a row of four separate controls does not fit. */}
      <button
        type="button"
        onClick={() => zoomBy(1 / view.scale)}
        title="Actual size (1)"
        className="hover:text-foreground text-muted-foreground min-w-14 px-1 text-center font-mono text-xs tabular-nums"
      >
        {Math.round(view.scale * 100)}%
      </button>

      <Button
        variant="ghost"
        size="icon"
        className="size-7"
        onClick={() => zoomBy(STEP_IN)}
        title="Zoom in (+)"
      >
        <PlusIcon className="size-3.5" />
        <span className="sr-only">Zoom in</span>
      </Button>

      <Button
        variant="ghost"
        size="icon"
        className="size-7"
        onClick={reset}
        title="Fit to window (0)"
        disabled={atFit}
      >
        {atFit ? <ScanIcon className="size-3.5" /> : <MaximizeIcon className="size-3.5" />}
        <span className="sr-only">Fit to window</span>
      </Button>
    </>
  )
}
