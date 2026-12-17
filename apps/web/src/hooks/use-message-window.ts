import * as React from "react"
import { flushSync } from "react-dom"

import { growWindow, windowStart } from "@/lib/message-window"

/** How long a jump's smooth scroll is left alone. */
const JUMP_MS = 1500

/**
 * The first message to draw in `box`, growing back to 0 while the browser is
 * idle (`lib/message-window.ts`), with what is being read held in place as
 * older messages are added above it. `reach` draws up to one at once, for a
 * jump. `loaded` is whether the newest turns have arrived; `origin` is how
 * many messages have come in above them since. `start` and `reach` are in
 * indexes, and what is kept between renders in positions, which do not move.
 */
export function useMessageWindow(
  box: React.RefObject<HTMLElement | null>,
  count: number,
  loaded: boolean,
  origin: number,
): { start: number; reach: (index: number) => void } {
  const [at, setAt] = React.useState<number | null>(null)
  const start = windowStart(count, at === null ? null : at + origin)
  // The distance from the end, which adding above does not change.
  const fromEnd = React.useRef<number | null>(null)

  const quietUntil = React.useRef(0)

  const growTo = React.useCallback(
    (next: number) => {
      const el = box.current
      fromEnd.current = el ? el.scrollHeight - el.scrollTop : null
      setAt(next)
    },
    [box],
  )

  React.useLayoutEffect(() => {
    const el = box.current
    if (el && fromEnd.current !== null) el.scrollTop = el.scrollHeight - fromEnd.current
    fromEnd.current = null
  }, [box, at])

  // From here on only `growTo` draws more: older messages arriving by
  // themselves move nothing.
  const top = start - origin
  React.useLayoutEffect(() => {
    if (loaded && at === null && count > 0) setAt(top)
  }, [loaded, at, count, top])

  React.useEffect(() => {
    if (!loaded || start === 0) return
    const hasIdle = typeof requestIdleCallback === "function"
    let idle = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const grow = () => {
      // Adding above moves the scroll, which would end a smooth one midway.
      const wait = quietUntil.current - performance.now()
      if (wait > 0) timer = setTimeout(grow, wait)
      else growTo(growWindow(start) - origin)
    }
    if (hasIdle) idle = requestIdleCallback(grow, { timeout: 1000 })
    else timer = setTimeout(grow, 50)
    return () => {
      if (hasIdle) cancelIdleCallback(idle)
      clearTimeout(timer)
    }
  }, [loaded, start, origin, growTo])

  const latest = React.useRef({ start, origin })
  latest.current = { start, origin }
  const reach = React.useCallback(
    (index: number) => {
      quietUntil.current = performance.now() + JUMP_MS
      if (index < latest.current.start) flushSync(() => growTo(index - latest.current.origin))
    },
    [growTo],
  )

  return { start, reach }
}
