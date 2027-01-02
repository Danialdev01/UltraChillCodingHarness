"use client"

import * as React from "react"

import {
  clampView,
  distance,
  DOUBLE_CLICK_SCALE,
  fitView,
  isPannable,
  midpoint,
  normalizeWheelDelta,
  STEP_IN,
  STEP_OUT,
  wheelZoomFactor,
  zoomClamped,
  type Point,
  type Size,
  type View,
} from "@/lib/zoom"

/**
 * Panning and zooming a picture inside a pane: `frame` goes on the pane, and the
 * picture is drawn at `view` with its origin at the top left.
 *
 * Four ways in, because they are four different machines: `+` and `-` on a
 * keyboard, a mouse wheel, a trackpad pinch, and two fingers on a phone. The
 * arithmetic they all funnel into lives in `lib/zoom.ts`; what is here is the
 * event plumbing, which has three parts worth knowing about.
 *
 * **The wheel listener is attached by hand.** React registers `wheel` at the
 * root as a passive listener, so `preventDefault()` inside an `onWheel` prop
 * silently does nothing and the page scrolls while the image zooms. The only
 * fix is `addEventListener` with `{ passive: false }` on the element itself.
 *
 * **A trackpad pinch is a wheel event with `ctrlKey`.** There is no separate
 * gesture event on anything but Safari; every browser reports a two-finger
 * trackpad pinch this way. Ctrl+wheel from a real mouse is indistinguishable,
 * and should zoom too, so nothing tries to tell them apart.
 *
 * **Touch is handled through Pointer Events, not touch events.** One code
 * path covers mouse, pen and finger, and `setPointerCapture` keeps a drag
 * alive when the pointer leaves the element. `touch-action: none` is what
 * makes it work on a phone: without it the browser claims the gesture for
 * page scrolling and pinch-zoom, and the events stop arriving mid-drag.
 */
export function usePanZoom(content: Size | null) {
  const frame = React.useRef<HTMLDivElement>(null)
  const width = content?.width
  const height = content?.height
  const [viewport, setViewport] = React.useState<Size>({ width: 0, height: 0 })
  const [view, setView] = React.useState<View>({ scale: 1, x: 0, y: 0 })

  // Both sizes are needed for every calculation, and both arrive
  // asynchronously -- the pane from a resize observation, the image from its
  // own load event. A ref as well as state because the event handlers below
  // are attached once and would otherwise close over the first value.
  const geometry = React.useRef({ content, viewport, view })
  geometry.current = { content, viewport, view }

  /** Applies a change written in terms of the current geometry. */
  const update = React.useCallback((next: (g: { content: Size; viewport: Size; view: View }) => View) => {
    const { content: c, viewport: v, view: current } = geometry.current
    if (!c || v.width === 0) return
    setView(next({ content: c, viewport: v, view: current }))
  }, [])

  /** Back to the whole image, centred. Also the state it opens in. */
  const reset = React.useCallback(() => {
    const { content: c, viewport: v } = geometry.current
    if (c && v.width > 0) setView(fitView(c, v))
  }, [])

  /** Zoom by a factor about a point, defaulting to the middle of the pane. */
  const zoomBy = React.useCallback(
    (factor: number, focal?: Point) => {
      update(({ content: c, viewport: v, view: current }) =>
        zoomClamped(current, focal ?? { x: v.width / 2, y: v.height / 2 }, factor, c, v),
      )
    },
    [update],
  )

  // The pane's size, watched rather than measured once: the file panel is
  // resizable and the window is not fixed, and a stale viewport would clamp
  // the image against an edge that has moved.
  React.useEffect(() => {
    const element = frame.current
    if (!element) return

    const observer = new ResizeObserver(([entry]) => {
      const box = entry!.contentRect
      setViewport({ width: box.width, height: box.height })
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  // Fit whenever the file or the pane changes shape. Not on every view
  // change, which would undo the reader's zoom the moment they made it.
  React.useEffect(() => {
    if (width !== undefined && height !== undefined && viewport.width > 0) setView(fitView({ width, height }, viewport))
  }, [width, height, viewport])

  /**
   * Wheel and trackpad pinch.
   *
   * Attached here rather than as an `onWheel` prop so it can be non-passive
   * -- see the note at the top. Re-registered on nothing, because it reads
   * geometry from the ref rather than from a closure.
   */
  React.useEffect(() => {
    const element = frame.current
    if (!element) return

    function onWheel(event: WheelEvent) {
      const box = element!.getBoundingClientRect()
      // Without this the pane, or the page behind it, scrolls at the same
      // time as the image zooms.
      event.preventDefault()

      const delta = normalizeWheelDelta(event.deltaY, event.deltaMode)
      const focal = { x: event.clientX - box.left, y: event.clientY - box.top }
      update(({ content: c, viewport: v, view: current }) =>
        zoomClamped(current, focal, wheelZoomFactor(delta, event.ctrlKey), c, v),
      )
    }

    element.addEventListener("wheel", onWheel, { passive: false })
    return () => element.removeEventListener("wheel", onWheel)
  }, [update])

  /**
   * Every pointer currently down, by id.
   *
   * One is a drag; two are a pinch. Keeping them in a map rather than in
   * state is deliberate -- they change on every `pointermove`, and rendering
   * for each one would drop frames on a phone for no visible benefit.
   */
  const pointers = React.useRef(new Map<number, Point>())
  /** What the gesture started from, so a pinch scales from where it began. */
  const gesture = React.useRef<{ distance: number; focal: Point; view: View } | null>(null)

  const positionIn = (event: React.PointerEvent): Point => {
    const box = event.currentTarget.getBoundingClientRect()
    return { x: event.clientX - box.left, y: event.clientY - box.top }
  }

  /**
   * Takes the pinch's measurements from wherever the fingers are now.
   *
   * Called whenever the set of pointers changes, not only when the second
   * one lands: putting a third finger down or lifting one back to two has to
   * restart the gesture from the current spread, or the image jumps by
   * however far the previous pinch had travelled.
   */
  const rebase = React.useCallback(() => {
    const active = [...pointers.current.values()]
    gesture.current =
      active.length === 2
        ? {
            distance: distance(active[0]!, active[1]!),
            focal: midpoint(active[0]!, active[1]!),
            view: geometry.current.view,
          }
        : null
  }, [])

  /** Whether one pointer alone moves the picture, or is the caller's to draw with. */
  const dragging = React.useRef(true)

  /** `drag` false leaves a single pointer to the caller; two still pinch. Returns how many are down. */
  function onPointerDown(event: React.PointerEvent, drag = true): number {
    // The capture is what keeps a drag going when the pointer leaves the
    // pane, and what guarantees the matching `pointerup` arrives here.
    event.currentTarget.setPointerCapture(event.pointerId)
    pointers.current.set(event.pointerId, positionIn(event))
    dragging.current = drag
    rebase()
    return pointers.current.size
  }

  function onPointerMove(event: React.PointerEvent) {
    if (!pointers.current.has(event.pointerId)) return
    const previous = pointers.current.get(event.pointerId)!
    const position = positionIn(event)
    pointers.current.set(event.pointerId, position)

    const active = [...pointers.current.values()]

    if (active.length >= 2 && gesture.current) {
      // Pinch: the ratio of the fingers' separation is the scale, and their
      // midpoint is both the focal point and a pan -- which is what makes a
      // two-finger gesture feel like moving a photograph rather than
      // operating a zoom control.
      const spread = distance(active[0]!, active[1]!)
      if (gesture.current.distance <= 0) return
      const centre = midpoint(active[0]!, active[1]!)
      const start = gesture.current

      update(({ content: c, viewport: v }) => {
        const zoomed = zoomClamped(
          start.view,
          start.focal,
          spread / start.distance,
          c,
          v,
        )
        return clampView(
          {
            scale: zoomed.scale,
            x: zoomed.x + (centre.x - start.focal.x),
            y: zoomed.y + (centre.y - start.focal.y),
          },
          c,
          v,
        )
      })
      return
    }

    // Drag. Buttons are checked so a mouse moving across the pane with
    // nothing held down does not pan it.
    if (!dragging.current) return
    if (event.pointerType !== "touch" && event.buttons === 0) return
    const dx = position.x - previous.x
    const dy = position.y - previous.y
    update(({ content: c, viewport: v, view: current }) =>
      clampView({ scale: current.scale, x: current.x + dx, y: current.y + dy }, c, v),
    )
  }

  /** Returns how many pointers are still down. */
  function onPointerUp(event: React.PointerEvent): number {
    pointers.current.delete(event.pointerId)
    // Two fingers left means the pinch continues from where they are; one
    // means it becomes a drag, and the remaining finger must not carry the
    // pinch's baseline into it.
    rebase()
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    return pointers.current.size
  }

  const fitted = content ? fitView(content, viewport).scale : 1
  const atFit = Math.abs(view.scale - fitted) < 0.001

  function onDoubleClick(event: React.MouseEvent) {
    const box = event.currentTarget.getBoundingClientRect()
    const focal = { x: event.clientX - box.left, y: event.clientY - box.top }
    // A double-click is "show me this bit closer", and a second one is
    // "put it back" -- so it toggles rather than zooming without end.
    if (atFit) zoomBy(DOUBLE_CLICK_SCALE / view.scale, focal)
    else reset()
  }

  function onKeyDown(event: React.KeyboardEvent) {
    const step = event.shiftKey ? 64 : 16
    const pan = (dx: number, dy: number) =>
      update(({ content: c, viewport: v, view: current }) =>
        clampView({ scale: current.scale, x: current.x + dx, y: current.y + dy }, c, v),
      )

    switch (event.key) {
      // `=` is the unshifted key on the same cap as `+`, and is what
      // gets pressed in practice.
      case "+":
      case "=":
        zoomBy(STEP_IN)
        break
      case "-":
      case "_":
        zoomBy(STEP_OUT)
        break
      case "0":
        reset()
        break
      case "1":
        zoomBy(1 / view.scale)
        break
      case "ArrowLeft":
        pan(step, 0)
        break
      case "ArrowRight":
        pan(-step, 0)
        break
      case "ArrowUp":
        pan(0, step)
        break
      case "ArrowDown":
        pan(0, -step)
        break
      default:
        return
    }
    // Only for keys actually handled: the panel's own shortcuts, and
    // the browser's, still work for everything else.
    event.preventDefault()
  }

  return {
    frame,
    view,
    zoomBy,
    reset,
    atFit,
    pannable: content ? isPannable(view, content, viewport) : false,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onDoubleClick,
    onKeyDown,
  }
}

export type PanZoom = ReturnType<typeof usePanZoom>
