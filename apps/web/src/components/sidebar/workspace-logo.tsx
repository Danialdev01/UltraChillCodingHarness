"use client"

import * as React from "react"

import { logoTone, type LogoTone } from "@/lib/logo-tone"
import { cn } from "@/lib/utils"

/**
 * The tile behind a logo, in the logo's own tone so its transparent parts
 * read as part of it: dark ink on a dark tile, light ink on a light one,
 * whichever theme is on. The theme's own ink and paper, so a custom palette
 * carries through.
 */
const TILE: Record<LogoTone, string> = {
  dark: "bg-foreground dark:bg-background",
  light: "bg-background dark:bg-foreground",
}

/**
 * The top of the icon rail: the current workspace's logo, or its initials
 * when it has none. Pressing it opens the workspace switcher, as the name
 * in the header does.
 *
 * An uploaded logo sits on a tile of its own tone (see `TILE`); until that
 * is known, and behind initials, the tile is the accent's.
 *
 * A green dot at the corner while any of its sessions is running. The dot
 * has a ring in the sidebar's colour, so it looks cut out of the tile.
 */
export function WorkspaceLogo({
  name,
  logo,
  running,
  onClick,
}: {
  name: string
  /** A data URL from the Manage dialog, or null. */
  logo: string | null
  running: number
  onClick: () => void
}) {
  const label = `Switch workspace (${name})`
  const tone = useLogoTone(logo)
  return (
    <button
      type="button"
      onClick={onClick}
      title={label}
      aria-label={running > 0 ? `${label}, ${running} running` : label}
      className="group/logo focus-visible:ring-focus-ring relative mb-2 size-[34px] shrink-0 rounded-[10px] outline-none focus-visible:ring-2"
    >
      <span
        className={cn(
          "text-accent-strong grid size-full place-items-center overflow-hidden rounded-[10px] text-xs font-semibold",
          logo && tone ? TILE[tone] : "bg-accent-soft",
        )}
      >
        {logo ? (
          // A data URL, so next/image would gain nothing.
          // eslint-disable-next-line @next/next/no-img-element
          <img src={logo} alt="" className="size-full object-cover" />
        ) : (
          initials(name)
        )}
      </span>
      {/* Over the image rather than around it, so a logo cannot cover its edge. */}
      <span
        className="ring-border group-hover/logo:ring-border-strong pointer-events-none absolute inset-0 rounded-[10px] ring-1 transition-shadow duration-150 ring-inset"
        aria-hidden
      />
      {running > 0 && (
        <span
          className="bg-success border-sidebar absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2"
          aria-hidden
        />
      )}
    </button>
  )
}

/** The tone of the logo at `src`, once it has been read; null before, or with no logo. */
function useLogoTone(src: string | null): LogoTone | null {
  const [tone, setTone] = React.useState<{ src: string; tone: LogoTone | null } | null>(null)
  React.useEffect(() => {
    if (!src) return
    let current = true
    void logoTone(src).then((result) => current && setTone({ src, tone: result }))
    return () => {
      current = false
    }
  }, [src])
  // A tone read for the previous logo says nothing about this one.
  return src && tone?.src === src ? tone.tone : null
}

/** Up to two initials: "Acme Labs" -> "AL", "ucch" -> "UC". */
export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return "?"
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase()
  return (parts[0]![0]! + parts[1]![0]!).toUpperCase()
}
