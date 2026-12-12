import { cn } from "@/lib/utils"

/**
 * Thirty days of uses as a row of thin bars, oldest on the left. Each bar
 * is scaled to the busiest day in the row; a day with none is a dot on the
 * baseline, so an idle month still reads as a month rather than as nothing.
 * Decorative: the counts beside it carry the meaning in words.
 */
export function UsageBars({
  daily,
  className,
  height = 20,
  muted,
}: {
  daily: readonly number[]
  className?: string
  height?: number
  /** A turned-off skill: drawn in the neutral ink rather than the accent. */
  muted?: boolean
}) {
  const peak = Math.max(1, ...daily)
  const bar = 2
  const gap = 1.5
  const width = daily.length * (bar + gap) - gap
  return (
    <svg
      aria-hidden
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className={cn("shrink-0 overflow-visible", className)}
    >
      {daily.map((n, i) => {
        const h = n === 0 ? 1.5 : Math.max(3, (n / peak) * height)
        return (
          <rect
            key={i}
            x={i * (bar + gap)}
            y={height - h}
            width={bar}
            height={h}
            rx={1}
            className={n === 0 ? "fill-border" : muted ? "fill-muted-foreground/50" : "fill-ucch-active"}
          />
        )
      })}
    </svg>
  )
}
