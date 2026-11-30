import { cn } from "@/lib/utils"

/**
 * A workspace's colour, picked from its id so it is the same everywhere the
 * workspace appears and on every visit. Eight of the theme's own hues -- the
 * chart series and two status colours -- so a custom palette carries through.
 *
 * Both halves are mixed rather than see-through: the tile is the hue over the
 * popover's colour, so a highlighted row behind it cannot wash it out, and
 * the initials are the hue pulled toward the theme's ink, which keeps them
 * above 4.5:1 on the tile in light and dark alike.
 */
// Written out in full: Tailwind only builds classes it can read in the source.
const TONES = [
  "bg-[color-mix(in_oklab,var(--chart-1)_18%,var(--popover))] text-[color-mix(in_oklab,var(--chart-1)_55%,var(--foreground))]",
  "bg-[color-mix(in_oklab,var(--chart-2)_18%,var(--popover))] text-[color-mix(in_oklab,var(--chart-2)_55%,var(--foreground))]",
  "bg-[color-mix(in_oklab,var(--chart-3)_18%,var(--popover))] text-[color-mix(in_oklab,var(--chart-3)_55%,var(--foreground))]",
  "bg-[color-mix(in_oklab,var(--chart-4)_18%,var(--popover))] text-[color-mix(in_oklab,var(--chart-4)_55%,var(--foreground))]",
  "bg-[color-mix(in_oklab,var(--chart-5)_18%,var(--popover))] text-[color-mix(in_oklab,var(--chart-5)_55%,var(--foreground))]",
  "bg-[color-mix(in_oklab,var(--chart-6)_18%,var(--popover))] text-[color-mix(in_oklab,var(--chart-6)_55%,var(--foreground))]",
  "bg-[color-mix(in_oklab,var(--info)_18%,var(--popover))] text-[color-mix(in_oklab,var(--info)_55%,var(--foreground))]",
  "bg-[color-mix(in_oklab,var(--warning)_18%,var(--popover))] text-[color-mix(in_oklab,var(--warning)_55%,var(--foreground))]",
] as const

/** Which of the eight tones a workspace has: a stable hash of its id. */
export function workspaceToneIndex(id: string): number {
  let hash = 0
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) | 0
  return Math.abs(hash) % TONES.length
}

export function workspaceTone(id: string): string {
  return TONES[workspaceToneIndex(id)]!
}

/** Up to two initials: "Acme Labs" -> "AL", "ucch" -> "UC". */
export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return "?"
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase()
  return (parts[0]![0]! + parts[1]![0]!).toUpperCase()
}

/**
 * A workspace's tile: its uploaded logo, or its initials on its colour.
 * The same tile in the switcher's trigger and in every row of its list.
 */
export function WorkspaceAvatar({
  id,
  name,
  logo,
  size = 32,
  className,
}: {
  id: string
  name: string
  /** A data URL from Manage workspace, or null. */
  logo: string | null
  size?: 32 | 36
  className?: string
}) {
  return (
    <span
      aria-hidden
      className={cn(
        "grid shrink-0 place-items-center overflow-hidden leading-none font-semibold",
        size === 32 ? "size-8 rounded-[9px] text-xs" : "size-9 rounded-[10px] text-[13px]",
        logo ? "bg-muted" : workspaceTone(id),
        className,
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
  )
}
