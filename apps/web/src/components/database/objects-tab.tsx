"use client"

import * as React from "react"
import dynamic from "next/dynamic"
import { PencilIcon, PlayIcon, PlusIcon, Trash2Icon } from "lucide-react"
import type { DatabaseEngine, DbObject, DbObjectType, StatementResult } from "@ucch/protocol"

import { ConfirmDialog } from "@/components/confirm-dialog"
import { Flag } from "@/components/database/fields"
import { useDb } from "@/components/database/db-context"
import { ActionNote, FilterBox, FormDialog, Outcome, Rows, TabPage, useAction, useLoaded } from "@/components/database/parts"
import { ResultsTable } from "@/components/database/results-table"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { dropObject, fetchDefinition, fetchObjects, runRoutine, saveObject, setEventEnabled } from "@/lib/database-tools-api"
import { quoteIdent } from "@/lib/db-cells"

const SqlEditor = dynamic(() => import("@/components/database/sql-editor").then((m) => m.SqlEditor), { ssr: false })

export type ObjectKind = "routines" | "events" | "triggers"
const TYPES: Record<ObjectKind, DbObjectType[]> = { routines: ["procedure", "function"], events: ["event"], triggers: ["trigger"] }

/** A statement to start from, for the kind asked for. */
function template(type: DbObjectType, engine: DatabaseEngine, table: string): string {
  const on = quoteIdent(table, engine)
  if (engine === "mysql") {
    return {
      trigger: `CREATE TRIGGER new_trigger\nBEFORE INSERT ON ${on}\nFOR EACH ROW\nBEGIN\n  -- SET NEW.created_at = NOW();\nEND`,
      procedure: "CREATE PROCEDURE new_procedure(IN wanted INT)\nBEGIN\n  SELECT wanted;\nEND",
      function: "CREATE FUNCTION new_function(n INT) RETURNS INT\nDETERMINISTIC\nRETURN n * 2",
      event: "CREATE EVENT new_event\nON SCHEDULE EVERY 1 DAY\nDO\n  -- one statement, or BEGIN ... END\n  SELECT 1",
    }[type]
  }
  return {
    trigger: `CREATE TRIGGER new_trigger\nBEFORE INSERT ON ${on}\nFOR EACH ROW\nEXECUTE FUNCTION some_trigger_function();`,
    procedure: "CREATE PROCEDURE new_procedure(wanted integer)\nLANGUAGE plpgsql\nAS $$\nBEGIN\n  RAISE NOTICE '%', wanted;\nEND;\n$$;",
    function: "CREATE FUNCTION new_function(n integer) RETURNS integer\nLANGUAGE sql IMMUTABLE\nAS $$\n  SELECT n * 2;\n$$;",
    event: "",
  }[type]
}

const keyOf = (o: DbObject) => `${o.type}:${o.name}:${o.signature ?? ""}:${o.table ?? ""}`

/** Triggers, routines or events: listed, written, changed, dropped, and run where that means something. */
export function ObjectsTab({ kind, table }: { kind: ObjectKind; table?: string }) {
  const { ref, engine, tables } = useDb()
  const load = React.useCallback(() => fetchObjects(ref), [ref])
  const listed = useLoaded(load)
  const [filter, setFilter] = React.useState("")
  const [editing, setEditing] = React.useState<{ type: DbObjectType; object: DbObject | null; sql: string } | null>(null)
  const [dropping, setDropping] = React.useState<DbObject | null>(null)
  const [running, setRunning] = React.useState<DbObject | null>(null)
  const action = useAction()
  const title = { routines: "Routines", events: "Events", triggers: "Triggers" }[kind]
  const aTable = table ?? (tables.state === "loaded" ? tables.data.find((t) => t.tableType === "table")?.name : undefined) ?? "some_table"

  const needle = filter.trim().toLowerCase()
  const shown = (listed.data ?? []).filter((o) => TYPES[kind].includes(o.type) && (!table || o.table === table) && o.name.toLowerCase().includes(needle))

  return (
    <TabPage
      title={title}
      note={kind === "events" ? "Statements the server runs on a schedule. They need its event scheduler to be on." : undefined}
      onRefresh={() => void listed.reload()}
      busy={listed.busy}
      actions={
        <>
          <FilterBox value={filter} onChange={setFilter} label={`Filter ${kind}`} className="w-40" />
          {TYPES[kind].map((type) => (
            <Button key={type} size="sm" variant={type === "function" ? "outline" : "default"} onClick={() => setEditing({ type, object: null, sql: template(type, engine, aTable) })}>
              <PlusIcon />
              New {type}
            </Button>
          ))}
        </>
      }
    >
      <ActionNote of={action} />
      <Outcome of={listed}>
        {() => (
          <Rows
            empty={needle ? "Nothing matches." : `No ${kind}${table ? ` on ${table}` : ""} yet.`}
            head={["Name", ...(kind === "routines" ? ["Kind", "Parameters"] : []), "Details", ...(kind === "events" ? ["On"] : []), { label: "", className: "w-28" }]}
            rows={shown.map((object) => ({
              key: keyOf(object),
              cells: [
                <span key="n" className="font-mono font-medium">{object.name}</span>,
                ...(kind === "routines" ? [object.type, <span key="p" className="block max-w-sm truncate font-mono">{object.params.map((p) => `${p.mode === "IN" ? "" : `${p.mode} `}${p.name} ${p.type}`).join(", ") || "—"}</span>] : []),
                <span key="d" className="text-muted-foreground">{object.detail}</span>,
                ...(kind === "events"
                  ? [
                      <Switch
                        key="e"
                        checked={object.enabled ?? false}
                        disabled={action.pending}
                        aria-label={`${object.name} enabled`}
                        onCheckedChange={(on) =>
                          void action.run(async () => {
                            await setEventEnabled(ref, object.name, on)
                            await listed.reload()
                          })
                        }
                      />,
                    ]
                  : []),
                <span key="a" className="flex justify-end">
                  {kind === "routines" && (
                    <Button size="icon-xs" variant="ghost" title="Run" onClick={() => setRunning(object)}>
                      <PlayIcon />
                      <span className="sr-only">Run {object.name}</span>
                    </Button>
                  )}
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    title="Edit"
                    disabled={action.pending}
                    onClick={() => void action.run(async () => setEditing({ type: object.type, object, sql: object.definition ?? (await fetchDefinition(ref, object)) }))}
                  >
                    <PencilIcon />
                    <span className="sr-only">Edit {object.name}</span>
                  </Button>
                  <Button size="icon-xs" variant="ghost" title="Drop" onClick={() => setDropping(object)}>
                    <Trash2Icon />
                    <span className="sr-only">Drop {object.name}</span>
                  </Button>
                </span>,
              ],
            }))}
          />
        )}
      </Outcome>

      {editing && (
        <EditDialog
          {...editing}
          onClose={() => setEditing(null)}
          onSave={async (sql) => {
            await saveObject(ref, { type: editing.type, sql, replaces: editing.object })
            await listed.reload()
          }}
        />
      )}
      {running && <RunDialog routine={running} onClose={() => setRunning(null)} />}
      <ConfirmDialog
        open={dropping !== null}
        onOpenChange={(open) => !open && setDropping(null)}
        title={`Drop ${dropping?.type ?? ""} ${dropping?.name ?? ""}?`}
        description="Anything that relies on it stops working."
        confirmLabel="Drop"
        onConfirm={async () => {
          if (!dropping) return
          await dropObject(ref, dropping)
          await listed.reload()
        }}
      />
    </TabPage>
  )
}

function EditDialog({ type, object, sql, onClose, onSave }: { type: DbObjectType; object: DbObject | null; sql: string; onClose: () => void; onSave: (sql: string) => Promise<void> }) {
  const { engine } = useDb()
  const text = React.useRef(sql)
  return (
    <FormDialog
      wide
      title={object ? `Edit ${object.name}` : `New ${type}`}
      description={object && engine === "mysql" ? "MySQL replaces it by dropping it and creating it again. If the new version is refused, the old one is put back." : "One CREATE statement."}
      submitLabel="Save"
      onClose={onClose}
      onSubmit={() => onSave(text.current)}
    >
      <SqlEditor initial={sql} engine={engine} onRun={() => {}} onChange={(next) => (text.current = next)} className="max-h-[50svh] min-h-48 overflow-auto rounded-lg border" />
    </FormDialog>
  )
}

function RunDialog({ routine, onClose }: { routine: DbObject; onClose: () => void }) {
  const { ref, reloadTables } = useDb()
  const [args, setArgs] = React.useState<(string | null)[]>(() => routine.params.map(() => ""))
  const [result, setResult] = React.useState<StatementResult | null>(null)
  const set = (i: number, value: string | null) => setArgs((all) => all.map((a, n) => (n === i ? value : a)))
  return (
    <FormDialog
      wide
      title={`Run ${routine.name}`}
      description="It runs as this connection's user and may change data."
      submitLabel={result ? "Run again" : "Run"}
      onClose={onClose}
      onSubmit={async () => {
        setResult(await runRoutine(ref, routine, args))
        void reloadTables()
        return "stay"
      }}
    >
      {routine.params.length === 0 && <p className="text-muted-foreground text-sm">It takes no parameters.</p>}
      {routine.params.map((p, i) => (
        <div key={p.name} className="grid grid-cols-[10rem_1fr_auto] items-center gap-3">
          <label htmlFor={`arg-${i}`} className="min-w-0">
            <span className="block truncate font-mono text-xs font-medium">{p.name}</span>
            <span className="text-muted-foreground block truncate text-[11px]">
              {p.mode} {p.type}
            </span>
          </label>
          <Input id={`arg-${i}`} value={args[i] ?? ""} disabled={args[i] === null || p.mode === "OUT"} placeholder={p.mode === "OUT" ? "returned" : ""} onChange={(e) => set(i, e.target.value)} className="font-mono text-xs md:text-xs" />
          <Flag id={`arg-${i}-null`} label="NULL" checked={args[i] === null} onChange={(on) => set(i, on ? null : "")} className="text-xs" />
        </div>
      ))}
      {result && <ResultsTable result={result} index={0} />}
    </FormDialog>
  )
}
