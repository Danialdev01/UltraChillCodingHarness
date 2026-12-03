"use client"

import * as React from "react"
import { create } from "qrcode"

import { cn } from "@/lib/utils"

/**
 * A QR code for a link, drawn as one SVG path.
 *
 * Always dark modules on white, whatever the theme: phone cameras read an
 * inverted code unreliably, so this is the one place a code's colours do not
 * follow the theme (allowed in `ui-color-lint.test.ts`). The modules are
 * `currentColor`, so the colour is set once, on the wrapper.
 */
export function QrCode({ value, label, className }: { value: string; label: string; className?: string }) {
  const { size, path } = React.useMemo(() => {
    const code = create(value, { errorCorrectionLevel: "M" })
    const n = code.modules.size
    let d = ""
    for (let row = 0; row < n; row++) {
      for (let col = 0; col < n; col++) {
        if (code.modules.get(row, col)) d += `M${col} ${row}h1v1h-1z`
      }
    }
    return { size: n, path: d }
  }, [value])

  // Four modules of quiet zone, as the standard asks.
  const quiet = 4
  return (
    <div className={cn("bg-white text-black inline-flex rounded-md p-2", className)}>
      <svg
        role="img"
        aria-label={label}
        viewBox={`${-quiet} ${-quiet} ${size + quiet * 2} ${size + quiet * 2}`}
        className="size-full"
        shapeRendering="crispEdges"
      >
        <path d={path} fill="currentColor" />
      </svg>
    </div>
  )
}
