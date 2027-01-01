"use client"

import * as React from "react"
import { KeyRoundIcon, LayoutGridIcon, LinkIcon, ZoomInIcon, ZoomOutIcon } from "lucide-react"
import type { RelationTable, TableDetail } from "@ucch/protocol"

import { ConfirmDialog } from "@/components/confirm-dialog"
import { useDb } from "@/components/database/db-context"
import { ActionNote, Outcome, useAction, useLoaded } from "@/components/database/parts"
import { ForeignKeyDialog } from "@/components/database/structure-dialogs"
import { Button } from "@/components/ui/button"
import { fetchTable } from "@/lib/database-api"
import { dropForeignKey, fetchRelations } from "@/lib/database-tools-api"
import { arrange, BOX_HEAD, BOX_ROW, BOX_WIDTH, heightOf, readPlaces, writePlaces, type Places, type Point } from "@/lib/designer-layout"
import { databaseHref } from "@/lib/sections"
import { TransitionLink } from "@/lib/view-transitions"
import { useWorkspaceHash } from "@/lib/workspace-context"
import { cn } from "@/lib/utils"

const ZOOMS = [0.4, 0.55, 0.7, 0.85, 1, 1.25]
const STEP = 16

interface End {
  table: string
  column: string
}

/** The tables as boxes and their foreign keys as lines. Where the boxes sit is kept in this browser. */
export function DesignerTab() {
  const { ref } = useDb()
  const load = React.useCallback(() => fetchRelations(ref), [ref])
  const relations = useLoaded(load)
  if (!relations.data || relations.data.length === 0) {
    return <div className="p-4">{relations.data ? <p className="text-muted-foreground text-sm">This database has no tables to draw yet.</p> : <Outcome of={relations}>{() => null}</Outcome>}</div>
  }
  return <Board tables={relations.data} onChanged={() => void relations.reload()} />
}

function Board({ tables, onChanged }: { tables: RelationTable[]; onChanged: () => void }) {
  const { ref, connection, db } = useDb()
  const ws = useWorkspaceHash()
  const scope = `${connection.id}/${db}`
  const auto = React.useMemo(() => arrange(tables), [tables])
  const [moved, setMoved] = React.useState<Places>(() => readPlaces(scope))
  const [zoom, setZoom] = React.useState(1)
  const [linking, setLinking] = React.useState<End | "start" | null>(null)
  const [adding, setAdding] = React.useState<{ detail: TableDetail; start: { column: string; refTable: string; refColumn: string } } | null>(null)
  const [dropping, setDropping] = React.useState<{ table: string; name: string } | null>(null)
  const [lit, setLit] = React.useState<string | null>(null)
  const action = useAction()

  const at = (name: string): Point => moved[name] ?? auto[name] ?? { x: 24, y: 24 }
  const width = Math.max(...tables.map((t) => at(t.name).x + BOX_WIDTH)) + 120
  const height = Math.max(...tables.map((t) => at(t.name).y + heightOf(t))) + 120
  const place = (name: string, to: Point, done: boolean) =>
    setMoved((all) => {
      const next = { ...all, [name]: { x: Math.max(0, Math.round(to.x)), y: Math.max(0, Math.round(to.y)) } }
      if (done) writePlaces(scope, next)
      return next
    })

  function drag(event: React.PointerEvent<HTMLElement>, name: string) {
    if (event.button !== 0) return
    const handle = event.currentTarget
    handle.setPointerCapture(event.pointerId)
    const from = { x: event.clientX, y: event.clientY }
    const start = at(name)
    let last = start
    const move = (e: PointerEvent) => {
      last = { x: start.x + (e.clientX - from.x) / zoom, y: start.y + (e.clientY - from.y) / zoom }
      place(name, last, false)
    }
    const end = () => {
      handle.removeEventListener("pointermove", move)
      handle.removeEventListener("lostpointercapture", end)
      if (last !== start) place(name, last, true)
    }
    handle.addEventListener("pointermove", move)
    handle.addEventListener("lostpointercapture", end)
  }

  function pick(end: End) {
    if (linking === "start") return setLinking(end)
    if (!linking) return
    const from = linking
    setLinking(null)
    void action.run(async () => setAdding({ detail: await fetchTable(ref, from.table), start: { column: from.column, refTable: end.table, refColumn: end.column } }))
  }

  const lines = tables.flatMap((table) =>
    table.foreignKeys.flatMap((fk) => {
      const target = tables.find((t) => t.name === fk.refTable)
      if (!target) return []
      const row = (t: RelationTable, column: string) => at(t.name).y + BOX_HEAD + (t.columns.findIndex((c) => c.name === column) + 0.5) * BOX_ROW
      const [a, b] = [at(table.name).x, at(target.name).x]
      // Out of whichever sides face each other; both on the right when one is above the other.
      const leftward = b + BOX_WIDTH < a
      const beside = !leftward && b <= a + BOX_WIDTH
      const x1 = leftward ? a : a + BOX_WIDTH
      const x2 = leftward || beside ? b + BOX_WIDTH : b
      const y1 = row(table, fk.columns[0]!)
      const y2 = row(target, fk.refColumns[0]!)
      const bend = Math.max(40, Math.abs(x2 - x1) / 2)
      const d = `M${x1},${y1} C${x1 + (leftward ? -bend : bend)},${y1} ${x2 + (leftward || beside ? bend : -bend)},${y2} ${x2},${y2}`
      return [{ key: `${table.name}.${fk.name}`, table: table.name, target: target.name, fk, d, x2, y2 }]
    }),
  )
  const step = ZOOMS.indexOf(zoom)

  return (
    <div className="flex min-h-96 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b px-3 py-2">
        <Button size="sm" variant={linking ? "secondary" : "outline"} aria-pressed={linking !== null} onClick={() => setLinking(linking ? null : "start")}>
          <LinkIcon />
          Add relation
        </Button>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            setMoved({})
            writePlaces(scope, null)
          }}
        >
          <LayoutGridIcon />
          Arrange
        </Button>
        <Button size="icon-sm" variant="ghost" title="Zoom out" disabled={step === 0} onClick={() => setZoom(ZOOMS[step - 1]!)}>
          <ZoomOutIcon />
          <span className="sr-only">Zoom out</span>
        </Button>
        <span className="text-muted-foreground w-9 text-center text-xs tabular-nums">{Math.round(zoom * 100)}%</span>
        <Button size="icon-sm" variant="ghost" title="Zoom in" disabled={step === ZOOMS.length - 1} onClick={() => setZoom(ZOOMS[step + 1]!)}>
          <ZoomInIcon />
          <span className="sr-only">Zoom in</span>
        </Button>
        <p role="status" className="text-muted-foreground text-xs">
          {linking === "start" ? "Pick the column that holds the key." : linking ? `Now pick the column ${linking.table}.${linking.column} points to.` : "Drag a table by its name. Select a line to remove it."}
        </p>
      </div>
      {action.error && (
        <div className="border-b px-3 py-2">
          <ActionNote of={action} />
        </div>
      )}
      <div className="bg-muted/20 min-h-0 flex-1 overflow-auto">
        <div style={{ width: width * zoom, height: height * zoom }}>
          <div className="relative origin-top-left" style={{ width, height, transform: `scale(${zoom})` }}>
            <svg width={width} height={height} className="absolute inset-0" aria-hidden={lines.length === 0}>
              {lines.map((line) => {
                const on = lit === line.key || lit === line.table || lit === line.target
                const remove = () => setDropping({ table: line.table, name: line.fk.name })
                return (
                  <g
                    key={line.key}
                    role="button"
                    tabIndex={0}
                    aria-label={`${line.table} points to ${line.target}. Remove this relation`}
                    className="focus-visible:[&>circle]:stroke-ring cursor-pointer outline-none focus-visible:[&>circle]:stroke-[4]"
                    onClick={remove}
                    onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), remove())}
                    onPointerEnter={() => setLit(line.key)}
                    onPointerLeave={() => setLit(null)}
                    onFocus={() => setLit(line.key)}
                    onBlur={() => setLit(null)}
                  >
                    <path d={line.d} fill="none" stroke="transparent" strokeWidth={14} />
                    <path d={line.d} fill="none" strokeWidth={on ? 2.5 : 1.5} className={on ? "stroke-ucch-active" : "stroke-muted-foreground/50"} />
                    <circle cx={line.x2} cy={line.y2} r={4} className={on ? "fill-ucch-active" : "fill-muted-foreground"} />
                  </g>
                )
              })}
            </svg>
            {tables.map((table) => {
              const { x, y } = at(table.name)
              return (
                <section key={table.name} aria-label={table.name} style={{ left: x, top: y, width: BOX_WIDTH }} className="bg-background absolute overflow-hidden rounded-lg border shadow-xs" onPointerEnter={() => setLit(table.name)} onPointerLeave={() => setLit(null)}>
                  <header className="bg-muted/60 flex items-center border-b text-xs" style={{ height: BOX_HEAD }}>
                    <button
                      type="button"
                      aria-label={`Move ${table.name}: drag, or use the arrow keys`}
                      onPointerDown={(e) => drag(e, table.name)}
                      onKeyDown={(e) => {
                        const by = { ArrowLeft: [-STEP, 0], ArrowRight: [STEP, 0], ArrowUp: [0, -STEP], ArrowDown: [0, STEP] }[e.key]
                        if (!by) return
                        e.preventDefault()
                        place(table.name, { x: x + by[0]!, y: y + by[1]! }, true)
                      }}
                      className="focus-visible:ring-ring h-full min-w-0 flex-1 cursor-grab touch-none truncate px-2.5 text-left font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset active:cursor-grabbing"
                    >
                      {table.name}
                    </button>
                    <TransitionLink href={databaseHref(ws, connection.id, db, table.name)} className="text-muted-foreground hover:text-foreground px-2 hover:underline">
                      Open
                    </TransitionLink>
                  </header>
                  <ul>
                    {table.columns.map((column) => {
                      const chosen = linking !== null && linking !== "start" && linking.table === table.name && linking.column === column.name
                      const inside = (
                        <>
                          {column.primary ? <KeyRoundIcon className="text-warning size-3 shrink-0" aria-label="primary key" /> : <span className="w-3 shrink-0" />}
                          <span className="min-w-0 flex-1 truncate">{column.name}</span>
                          <span className="text-muted-foreground max-w-20 truncate text-[10px]">{column.type}</span>
                        </>
                      )
                      const row = "flex w-full items-center gap-1.5 px-2 text-left font-mono text-[11px]"
                      return (
                        <li key={column.name}>
                          {linking ? (
                            <button type="button" aria-pressed={chosen} style={{ height: BOX_ROW }} onClick={() => pick({ table: table.name, column: column.name })} className={cn(row, "hover:bg-ucch-active-bg focus-visible:bg-ucch-active-bg outline-none", chosen && "bg-ucch-active-bg")}>
                              {inside}
                            </button>
                          ) : (
                            <div style={{ height: BOX_ROW }} className={row}>
                              {inside}
                            </div>
                          )}
                        </li>
                      )
                    })}
                  </ul>
                </section>
              )
            })}
          </div>
        </div>
      </div>
      {adding && <ForeignKeyDialog detail={adding.detail} start={adding.start} onClose={() => setAdding(null)} onChanged={onChanged} />}
      <ConfirmDialog
        open={dropping !== null}
        onOpenChange={(open) => !open && setDropping(null)}
        title="Remove this relation?"
        description={`Drops the foreign key ${dropping?.name ?? ""} from ${dropping?.table ?? ""}. Rows stay as they are.`}
        confirmLabel="Drop foreign key"
        onConfirm={async () => {
          if (!dropping) return
          await dropForeignKey(ref, dropping.table, dropping.name)
          onChanged()
        }}
      />
    </div>
  )
}
