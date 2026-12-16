/**
 * The app's motion, in one place: how long a page, a panel and its exit take,
 * and the one curve they share. `globals.css` holds the same numbers for what
 * CSS animates by itself.
 *
 * Everything here runs on the compositor (opacity, translate), starts only
 * once the new content is in the document, and gives way to a newer click.
 * Nothing waits for an animation, and reduced motion skips them all.
 */
export const MOTION = {
  page: 150,
  panelIn: 180,
  panelOut: 140,
  ease: "cubic-bezier(0.2, 0, 0, 1)",
} as const

/** Marks the column of a page that rises as it opens, and glides aside for a side panel. */
export const PAGE_COLUMN = "data-page-column"

export function motionAllowed(): boolean {
  return window.matchMedia("(prefers-reduced-motion: no-preference)").matches
}

/** The part of an address a page shares with its siblings: `/setting` of `/setting/usage`. */
function sectionOf(pathname: string): string {
  return pathname.replace(/\/+$/, "").split("/").slice(0, -1).join("/")
}

/**
 * The opacity an incoming page starts from. A page of another section starts
 * from nothing; one beside it in the same section keeps its navigation on
 * screen, which would blink, so it starts most of the way there.
 */
export function pageInFrom(previous: string, next: string): number {
  const section = sectionOf(next)
  return section !== "" && section === sectionOf(previous) ? 0.7 : 0
}

const running = new WeakMap<Element, Animation>()

/** Plays an animation on an element, in place of the one this file has going there. */
function play(element: Element, frames: Keyframe[], duration: number): void {
  running.get(element)?.cancel()
  const animation = element.animate?.(frames, { duration, easing: MOTION.ease })
  if (animation) running.set(element, animation)
}

/** The columns in `root` that are on screen; a kept session's hidden ones are not. */
export function visibleColumns(root: ParentNode): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(`[${PAGE_COLUMN}]`)].filter((el) => el.getClientRects().length > 0)
}

/**
 * Brings a page in, after its commit and before its first paint. Only its
 * columns move: a transform on the page box would reposition fixed
 * descendants and move the scroll container.
 */
export function playPageIn(page: HTMLElement, from: number): void {
  if (!motionAllowed()) return
  play(page, [{ opacity: from }, { opacity: 1 }], MOTION.page)
  if (from > 0) return
  for (const column of visibleColumns(page)) play(column, [{ translate: "0 4px" }, { translate: "0 0" }], MOTION.page)
}

/** Moves an element from where it was, `dx` pixels away, to where the layout now has it. */
export function glideFrom(element: HTMLElement, dx: number, duration: number): void {
  if (Math.abs(dx) < 1 || !motionAllowed()) return
  play(element, [{ translate: `${dx}px 0` }, { translate: "0 0" }], duration)
}
