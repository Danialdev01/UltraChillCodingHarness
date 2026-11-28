"use client"

import * as React from "react"
import { HashIcon, MaximizeIcon, MinusIcon, NetworkIcon, PlusIcon, SearchIcon } from "lucide-react"

import { layoutGraph } from "@/components/knowledge/knowledge-graph-view"
import { KnowledgeNav } from "@/components/knowledge/knowledge-nav"
import { EmptyState } from "@/components/layout/empty-state"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import type { NoteGraph } from "@/lib/notes-api"
import { titleOrUntitled } from "@/lib/note-tree"
import { workspaceNoteHref } from "@/lib/sections"
import { useTransitionRouter } from "@/lib/view-transitions"
import { useWorkspaceHash } from "@/lib/workspace-context"
import { useWorkspaceNoteGraph } from "@/lib/workspace-notes"

/** The most pages laid out at once; past it, the best connected. The layout costs n² a step. */
const MAX_NODES = 500
const WIDTH = 1000
const HEIGHT = 680
const PALETTE = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
  "var(--chart-6)",
]

interface GraphNode {
  id: string
  degree: number
  label: string
  kind: "page" | "tag"
  /** The top-level page it is under: what colours it. */
  group: string | null
}

/**
 * Builds the picture from the pages and their links: a node per page, an
 * edge per link, and -- when tags are shown -- a node per tag joined to the
 * pages that carry it. Parent and child are joined too when asked, which is
 * what makes a page tree without links still read as a shape.
 */
export function noteGraphModel(
  graph: NoteGraph,
  options: { tags: boolean; orphans: boolean; hierarchy: boolean },
): { nodes: GraphNode[]; edges: { source: string; target: string; kind: string }[] } {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]))
  const root = graph.nodes.find((n) => n.parentId === null)?.id ?? null
  const groupOf = (id: string): string | null => {
    let current = byId.get(id)
    const seen = new Set<string>()
    while (current && current.parentId && current.parentId !== root && !seen.has(current.id)) {
      seen.add(current.id)
      current = byId.get(current.parentId)
    }
    return current && current.id !== root ? current.id : null
  }
  const edges: { source: string; target: string; kind: string }[] = graph.edges.map((e) => ({ ...e }))
  if (options.hierarchy) {
    for (const n of graph.nodes)
      if (n.parentId && n.parentId !== root) edges.push({ source: n.parentId, target: n.id, kind: "child" })
  }
  const nodes: GraphNode[] = graph.nodes
    .filter((n) => n.id !== root)
    .map((n) => ({ id: n.id, degree: 0, label: titleOrUntitled(n.title), kind: "page" as const, group: groupOf(n.id) }))
  if (options.tags) {
    const tags = new Set<string>()
    for (const n of graph.nodes) {
      if (n.id === root) continue
      for (const tag of n.tags) {
        tags.add(tag)
        edges.push({ source: `tag:${tag}`, target: n.id, kind: "tag" })
      }
    }
    for (const tag of tags) nodes.push({ id: `tag:${tag}`, degree: 0, label: `#${tag}`, kind: "tag", group: null })
  }
  const present = new Set(nodes.map((n) => n.id))
  const kept = edges.filter((e) => present.has(e.source) && present.has(e.target))
  const degree = new Map<string, number>()
  for (const e of kept) {
    degree.set(e.source, (degree.get(e.source) ?? 0) + 1)
    degree.set(e.target, (degree.get(e.target) ?? 0) + 1)
  }
  let out = nodes.map((n) => ({ ...n, degree: degree.get(n.id) ?? 0 }))
  if (!options.orphans) out = out.filter((n) => n.degree > 0)
  if (out.length > MAX_NODES) out = [...out].sort((a, b) => b.degree - a.degree).slice(0, MAX_NODES)
  const shown = new Set(out.map((n) => n.id))
  return { nodes: out, edges: kept.filter((e) => shown.has(e.source) && shown.has(e.target)) }
}

/** /{ws}/knowledge/graph: every shared page and how they link, Obsidian's graph view. */
export function WorkspaceNoteGraph({ workspaceId }: { workspaceId: string }) {
  const graph = useWorkspaceNoteGraph(workspaceId)
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <KnowledgeNav />
      <div className="flex min-h-0 flex-1 flex-col p-4">
        {graph.isPending ? (
          <Skeleton className="h-[min(72vh,680px)] w-full rounded-lg" />
        ) : graph.isError ? (
          <p className="text-destructive text-sm">{graph.error.message}</p>
        ) : (
          <NoteGraphCanvas graph={graph.data} />
        )}
      </div>
    </div>
  )
}

function NoteGraphCanvas({ graph }: { graph: NoteGraph }) {
  const ws = useWorkspaceHash()
  const router = useTransitionRouter()
  const [options, setOptions] = React.useState({ tags: false, orphans: true, hierarchy: false })
  const model = React.useMemo(() => noteGraphModel(graph, options), [graph, options])
  const placed = React.useMemo(() => layoutGraph(model, WIDTH, HEIGHT), [model])
  const byId = React.useMemo(() => new Map(placed.map((p) => [p.node.id, p])), [placed])
  const groups = React.useMemo(() => {
    const counts = new Map<string, number>()
    for (const n of model.nodes) if (n.group) counts.set(n.group, (counts.get(n.group) ?? 0) + 1)
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([g]) => g)
  }, [model])
  const colorOf = (node: GraphNode) => {
    if (node.kind === "tag") return "var(--muted-foreground)"
    const i = node.group ? groups.indexOf(node.group) : -1
    return i >= 0 && i < PALETTE.length ? PALETTE[i]! : "var(--primary)"
  }

  const [hover, setHover] = React.useState<string | null>(null)
  const [query, setQuery] = React.useState("")
  const [view, setView] = React.useState({ x: 0, y: 0, k: 1 })
  const drag = React.useRef<{ x: number; y: number; vx: number; vy: number; moved: boolean } | null>(null)
  const svgRef = React.useRef<SVGSVGElement>(null)

  const neighbours = React.useMemo(() => {
    if (!hover) return null
    const set = new Set([hover])
    for (const e of model.edges) {
      if (e.source === hover) set.add(e.target)
      if (e.target === hover) set.add(e.source)
    }
    return set
  }, [hover, model])
  const matches = React.useMemo(() => {
    const q = query.trim().toLowerCase()
    return q ? new Set(model.nodes.filter((n) => n.label.toLowerCase().includes(q)).map((n) => n.id)) : null
  }, [query, model])
  const lit = (id: string) => (neighbours ? neighbours.has(id) : matches ? matches.has(id) : true)

  React.useEffect(() => {
    const svg = svgRef.current
    if (!svg) return
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      const rect = svg.getBoundingClientRect()
      const px = ((event.clientX - rect.left) / rect.width) * WIDTH
      const py = ((event.clientY - rect.top) / rect.height) * HEIGHT
      setView((v) => {
        const k = Math.min(6, Math.max(0.3, v.k * (event.deltaY < 0 ? 1.12 : 1 / 1.12)))
        return { k, x: px - ((px - v.x) * k) / v.k, y: py - ((py - v.y) * k) / v.k }
      })
    }
    svg.addEventListener("wheel", onWheel, { passive: false })
    return () => svg.removeEventListener("wheel", onWheel)
  }, [])

  const zoom = (factor: number) =>
    setView((v) => {
      const k = Math.min(6, Math.max(0.3, v.k * factor))
      return { k, x: WIDTH / 2 - ((WIDTH / 2 - v.x) * k) / v.k, y: HEIGHT / 2 - ((HEIGHT / 2 - v.y) * k) / v.k }
    })

  if (graph.nodes.length <= 1) {
    return (
      <EmptyState
        framed
        icon={NetworkIcon}
        title="No pages to draw yet"
        description="Add pages to the workspace notes and link them with [[ — the graph shows how they connect."
      />
    )
  }

  const labelAll = placed.length <= 80 || view.k >= 1.6
  const toggle = (key: keyof typeof options) => setOptions((o) => ({ ...o, [key]: !o[key] }))

  return (
    <div className="relative min-h-0 flex-1 overflow-hidden rounded-lg border">
      <div className="absolute top-2 left-2 z-10 flex flex-wrap items-center gap-3">
        <div className="relative">
          <SearchIcon className="text-muted-foreground pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Find a page"
            aria-label="Find a page"
            className="bg-background/90 h-7 w-44 pl-7 text-xs"
          />
        </div>
        {(
          [
            ["tags", "Tags"],
            ["orphans", "Orphans"],
            ["hierarchy", "Parent links"],
          ] as const
        ).map(([key, label]) => (
          <label key={key} className="bg-background/90 flex items-center gap-1.5 rounded-md px-1.5 py-1 text-xs">
            <Switch checked={options[key]} onCheckedChange={() => toggle(key)} aria-label={label} />
            {label}
          </label>
        ))}
      </div>
      <div className="absolute top-2 right-2 z-10 flex items-center gap-1">
        <Button size="icon-sm" variant="outline" onClick={() => zoom(1.25)} aria-label="Zoom in">
          <PlusIcon />
        </Button>
        <Button size="icon-sm" variant="outline" onClick={() => zoom(0.8)} aria-label="Zoom out">
          <MinusIcon />
        </Button>
        <Button size="icon-sm" variant="outline" onClick={() => setView({ x: 0, y: 0, k: 1 })} aria-label="Fit">
          <MaximizeIcon />
        </Button>
      </div>
      <svg
        ref={svgRef}
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        className="bg-muted/20 block h-[min(72vh,680px)] w-full cursor-grab touch-none select-none active:cursor-grabbing"
        role="img"
        aria-label={`Notes graph: ${model.nodes.length} nodes, ${model.edges.length} links`}
        onPointerDown={(e) => {
          ;(e.target as Element).setPointerCapture?.(e.pointerId)
          drag.current = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y, moved: false }
        }}
        onPointerMove={(e) => {
          const d = drag.current
          if (!d) {
            const id = (e.target as Element).closest("[data-node]")?.getAttribute("data-node") ?? null
            if (id !== hover) setHover(id)
            return
          }
          const rect = svgRef.current!.getBoundingClientRect()
          const mx = ((e.clientX - d.x) / rect.width) * WIDTH
          const my = ((e.clientY - d.y) / rect.height) * HEIGHT
          if (Math.abs(mx) + Math.abs(my) > 3) d.moved = true
          setView((v) => ({ ...v, x: d.vx + mx, y: d.vy + my }))
        }}
        onPointerLeave={() => setHover(null)}
        onPointerUp={(e) => {
          const d = drag.current
          drag.current = null
          if (d && !d.moved) {
            const id = (e.target as Element).closest("[data-node]")?.getAttribute("data-node") ?? null
            if (id && !id.startsWith("tag:")) router.push(workspaceNoteHref(ws, id))
            else if (id) setQuery(byId.get(id)?.node.label.slice(1) ?? "")
          }
        }}
      >
        <g transform={`translate(${view.x} ${view.y}) scale(${view.k})`}>
          {model.edges.map((edge) => {
            const a = byId.get(edge.source)
            const b = byId.get(edge.target)
            if (!a || !b) return null
            const on =
              lit(edge.source) && lit(edge.target) && (!neighbours || edge.source === hover || edge.target === hover)
            return (
              <line
                key={`${edge.source}\u0000${edge.target}\u0000${edge.kind}`}
                x1={a.x}
                y1={a.y}
                x2={b.x}
                y2={b.y}
                stroke="var(--muted-foreground)"
                strokeOpacity={on ? 0.5 : 0.08}
                strokeDasharray={
                  edge.kind === "child" || edge.kind === "tag" ? `${4 / view.k} ${3 / view.k}` : undefined
                }
                strokeWidth={1 / view.k}
              />
            )
          })}
          {placed.map((p) => {
            const on = lit(p.node.id)
            const tag = p.node.kind === "tag"
            const r = (tag ? 3.5 : p.r) / Math.sqrt(view.k)
            return (
              <g key={p.node.id} data-node={p.node.id} className="cursor-pointer" opacity={on ? 1 : 0.15}>
                <circle
                  cx={p.x}
                  cy={p.y}
                  r={r}
                  fill={colorOf(p.node)}
                  stroke="var(--background)"
                  strokeWidth={1.2 / view.k}
                >
                  <title>{p.node.label}</title>
                </circle>
                {(labelAll ||
                  p.node.id === hover ||
                  (neighbours?.has(p.node.id) ?? false) ||
                  (matches?.has(p.node.id) ?? false) ||
                  p.node.degree >= 4) && (
                  <text
                    x={p.x}
                    y={p.y - r - 4 / view.k}
                    textAnchor="middle"
                    fontSize={11 / view.k}
                    fill={tag ? "var(--muted-foreground)" : "var(--foreground)"}
                    stroke="var(--background)"
                    strokeWidth={3 / view.k}
                    paintOrder="stroke"
                    className="pointer-events-none"
                  >
                    {p.node.label.length > 30 ? `${p.node.label.slice(0, 29)}…` : p.node.label}
                  </text>
                )}
              </g>
            )
          })}
        </g>
      </svg>
      <div className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 border-t px-3 py-2 text-xs">
        <span className="flex items-center gap-1">
          <HashIcon className="size-3" aria-hidden />
          Click a page to open it, a tag to find its pages.
        </span>
        <span className="ml-auto tabular-nums">
          {model.nodes.filter((n) => n.kind === "page").length} pages · {model.edges.length} links
        </span>
      </div>
    </div>
  )
}
