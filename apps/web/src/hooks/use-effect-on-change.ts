import * as React from "react"

/**
 * An effect for a change, not for being shown. A kept session's effects all
 * run again when it comes back on screen (`Activity`), with nothing changed;
 * one that resets state or adds to the draft must not. Runs on mount, and
 * after that only when a dependency differs from the last run.
 */
export function useEffectOnChange(effect: () => void, deps: readonly unknown[]): void {
  const last = React.useRef<readonly unknown[] | null>(null)
  React.useEffect(() => {
    if (last.current?.length === deps.length && deps.every((dep, i) => Object.is(dep, last.current![i]))) return
    last.current = deps
    effect()
    // The caller's own dependencies.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
}
