import * as React from "react"

/**
 * Lets the browser skip the messages that are off screen. A kept session is
 * hidden with `display: none`, so showing it again laid out the whole
 * conversation before the first frame. Once a message has been drawn, its
 * own height stands in for it (`.ucch-settled-message`) while it is out of
 * view: measured rather than estimated, so nothing scrolls to the wrong place.
 * Done when the browser is idle; a message that changes is on screen, where
 * it is laid out as ever.
 */
export function useSettledMessages(
  messages: React.RefObject<ReadonlyMap<number, HTMLElement>>,
  ready: boolean,
  changed: readonly unknown[],
): void {
  React.useEffect(() => {
    if (!ready || typeof requestIdleCallback !== "function") return
    const id = requestIdleCallback(
      () => {
        // Every read before the first write, so this is one layout at most.
        const heights = [...messages.current.values()]
          .filter((el) => !el.classList.contains(CLASS))
          .map((el) => [el, el.getBoundingClientRect().height] as const)
        for (const [el, height] of heights) {
          if (height === 0) continue
          el.style.setProperty("--settled-height", `${height}px`)
          el.classList.add(CLASS)
        }
      },
      { timeout: 2000 },
    )
    return () => cancelIdleCallback(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, ready, ...changed])
}

const CLASS = "ucch-settled-message"
