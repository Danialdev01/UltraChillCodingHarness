"use client"

import * as React from "react"

import { useTheme } from "@/components/theme-provider"

let counter = 0

/**
 * Mermaid source drawn as SVG, redrawn a beat after the source stops
 * changing so typing does not re-render on every key.
 *
 * Mermaid is imported on first use: it is large, and most pages never draw
 * a diagram. `strict` keeps the source from running script or links. The
 * last good drawing stays up while the source is broken mid-edit.
 */
export function useMermaidSvg(code: string): { svg: string; error: string | null } {
  const dark = useTheme().resolvedMode === "dark"
  const [svg, setSvg] = React.useState<string>("")
  const [error, setError] = React.useState<string | null>(null)
  const idRef = React.useRef(`ucch-mermaid-${++counter}`)

  React.useEffect(() => {
    let cancelled = false
    const handle = setTimeout(async () => {
      try {
        const mermaid = (await import("mermaid")).default
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          theme: dark ? "dark" : "neutral",
          fontFamily: "var(--app-font-sans)",
        })
        const result = await mermaid.render(idRef.current, code.trim() || " ")
        if (!cancelled) {
          setSvg(result.svg)
          setError(null)
        }
      } catch (caught) {
        // Mermaid leaves a stray element behind on a parse error.
        document.getElementById(`d${idRef.current}`)?.remove()
        if (!cancelled) setError(caught instanceof Error ? caught.message : String(caught))
      }
    }, 250)
    return () => {
      cancelled = true
      clearTimeout(handle)
    }
  }, [code, dark])

  return { svg, error }
}
