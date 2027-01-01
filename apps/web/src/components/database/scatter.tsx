"use client"

import * as React from "react"

import { Button } from "@/components/ui/button"

export interface Axis {
  name: string
  /** Dates are plotted as milliseconds and written back as the server wrote them. */
  date: boolean
}
export interface Dot {
  x: number
  y: number
}

const PAD = { left: 64, right: 12, top: 12, bottom: 34 }
const HEIGHT = 320
const TICKS = 5

const show = (value: number, axis: Axis) =>
  axis.date ? new Date(value).toISOString().slice(0, 16).replace("T", " ") : Math.abs(value) >= 1e6 ? value.toExponential(2) : String(Number(value.toPrecision(6)))

function extent(values: number[]): [number, number] {
  let lo = Infinity
  let hi = -Infinity
  for (const v of values) {
    lo = Math.min(lo, v)
    hi = Math.max(hi, v)
  }
  if (lo === hi) return [lo - 1, hi + 1]
  const margin = (hi - lo) * 0.04
  return [lo - margin, hi + margin]
}

/** Round values inside a range, about `TICKS` of them. */
function ticksIn([lo, hi]: [number, number]): number[] {
  const rough = (hi - lo) / TICKS
  const power = 10 ** Math.floor(Math.log10(rough))
  const step = ([1, 2, 5, 10].find((n) => n * power >= rough) ?? 10) * power
  const first = Math.ceil(lo / step)
  return Array.from({ length: Math.floor(hi / step) - first + 1 }, (_, i) => Number(((first + i) * step).toPrecision(12)))
}

/** Dates are evenly spaced instead: a round number of milliseconds means nothing. */
const ticksOf = (range: [number, number], axis: Axis) =>
  axis.date ? Array.from({ length: TICKS }, (_, i) => range[0] + ((i + 0.5) / TICKS) * (range[1] - range[0])) : ticksIn(range)

/** Two columns against each other. Drag a box over the dots to ask for exactly those rows. */
export function Scatter({ x, y, dots, onPick }: { x: Axis; y: Axis; dots: Dot[]; onPick: (box: { x: [number, number]; y: [number, number] }) => void }) {
  const host = React.useRef<HTMLDivElement>(null)
  const [width, setWidth] = React.useState(640)
  const [drag, setDrag] = React.useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null)
  const [dragging, setDragging] = React.useState(false)
  const [near, setNear] = React.useState<Dot | null>(null)

  React.useEffect(() => {
    if (!host.current) return
    const observer = new ResizeObserver(([entry]) => entry && setWidth(Math.max(240, entry.contentRect.width)))
    observer.observe(host.current)
    return () => observer.disconnect()
  }, [])

  const [xr, yr] = React.useMemo(() => [extent(dots.map((d) => d.x)), extent(dots.map((d) => d.y))], [dots])
  const w = width - PAD.left - PAD.right
  const h = HEIGHT - PAD.top - PAD.bottom
  const px = (v: number) => PAD.left + ((v - xr[0]) / (xr[1] - xr[0])) * w
  const py = (v: number) => PAD.top + h - ((v - yr[0]) / (yr[1] - yr[0])) * h
  const vx = (p: number) => xr[0] + ((p - PAD.left) / w) * (xr[1] - xr[0])
  const vy = (p: number) => yr[0] + ((PAD.top + h - p) / h) * (yr[1] - yr[0])

  const at = (e: React.PointerEvent) => {
    const box = e.currentTarget.getBoundingClientRect()
    return { x: Math.min(PAD.left + w, Math.max(PAD.left, e.clientX - box.left)), y: Math.min(PAD.top + h, Math.max(PAD.top, e.clientY - box.top)) }
  }
  const box = drag && { x: Math.min(drag.x0, drag.x1), y: Math.min(drag.y0, drag.y1), w: Math.abs(drag.x1 - drag.x0), h: Math.abs(drag.y1 - drag.y0) }
  const chosen = box && box.w > 4 && box.h > 4 ? { x: [vx(box.x), vx(box.x + box.w)] as [number, number], y: [vy(box.y + box.h), vy(box.y)] as [number, number] } : null
  const inside = chosen ? dots.filter((d) => d.x >= chosen.x[0] && d.x <= chosen.x[1] && d.y >= chosen.y[0] && d.y <= chosen.y[1]).length : 0

  return (
    <div ref={host} className="relative flex flex-col gap-2">
      <svg
        width={width}
        height={HEIGHT}
        role="img"
        aria-label={`${dots.length} rows, ${y.name} against ${x.name}`}
        className="touch-none rounded-lg border select-none"
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId)
          const p = at(e)
          setDragging(true)
          setDrag({ x0: p.x, y0: p.y, x1: p.x, y1: p.y })
        }}
        onPointerMove={(e) => {
          const p = at(e)
          if (dragging) return setDrag((d) => d && { ...d, x1: p.x, y1: p.y })
          let best: Dot | null = null
          let distance = 16 * 16
          for (const dot of dots) {
            const d = (px(dot.x) - p.x) ** 2 + (py(dot.y) - p.y) ** 2
            if (d < distance) [best, distance] = [dot, d]
          }
          setNear(best)
        }}
        onPointerUp={() => setDragging(false)}
        onPointerLeave={() => setNear(null)}
      >
        {ticksOf(yr, y).map((v) => (
          <g key={v}>
            <line x1={PAD.left} x2={PAD.left + w} y1={py(v)} y2={py(v)} className="stroke-border" />
            <text x={PAD.left - 8} y={py(v)} dy="0.32em" textAnchor="end" className="fill-muted-foreground text-[10px] tabular-nums">
              {show(v, y).slice(0, 10)}
            </text>
          </g>
        ))}
        {ticksOf(xr, x).map((v) => (
          <text key={v} x={px(v)} y={PAD.top + h + 14} textAnchor="middle" className="fill-muted-foreground text-[10px] tabular-nums">
            {show(v, x).slice(0, 10)}
          </text>
        ))}
        <text x={PAD.left + w / 2} y={HEIGHT - 6} textAnchor="middle" className="fill-foreground text-[11px]">
          {x.name}
        </text>
        {dots.map((dot, i) => (
          <circle key={i} cx={px(dot.x)} cy={py(dot.y)} r={4} className="fill-chart-1 stroke-background" strokeWidth={1.5} />
        ))}
        {near && <circle cx={px(near.x)} cy={py(near.y)} r={6} className="stroke-foreground fill-none" strokeWidth={1.5} />}
        {box && <rect x={box.x} y={box.y} width={box.w} height={box.h} className="fill-ucch-active/15 stroke-ucch-active" />}
      </svg>
      {near && !dragging && (
        <div
          className="bg-popover pointer-events-none absolute z-10 rounded-md px-2 py-1 text-xs whitespace-nowrap shadow-md ring-1 ring-foreground/10"
          style={{ left: Math.min(px(near.x) + 10, width - 170), top: Math.max(4, py(near.y) - 48) }}
        >
          <div>
            <span className="text-muted-foreground">{x.name}</span> {show(near.x, x)}
          </div>
          <div>
            <span className="text-muted-foreground">{y.name}</span> {show(near.y, y)}
          </div>
        </div>
      )}
      <div className="flex items-center gap-2 text-xs">
        <span className="text-muted-foreground">{chosen ? `${inside} of the plotted rows selected` : "Drag a box over the dots to select rows."}</span>
        {chosen && (
          <Button size="xs" onClick={() => onPick(chosen)}>
            Show these rows
          </Button>
        )}
      </div>
    </div>
  )
}
