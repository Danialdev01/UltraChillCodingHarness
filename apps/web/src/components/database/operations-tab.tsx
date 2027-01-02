"use client"

import * as React from "react"
import { Loader2Icon } from "lucide-react"
import { Identifier } from "@ucch/protocol/database"
import { MAINTENANCE } from "@ucch/protocol/plain"
import type { MaintenanceAction, TableDetail, TableOptions, TableOptionsPatch } from "@ucch/protocol"

import { ConfirmDialog } from "@/components/confirm-dialog"
import { Flag, selectClass } from "@/components/database/fields"
import { useDb } from "@/components/database/db-context"
import { ActionNote, FormDialog, Operation, Operations, Outcome, useAction, useLoaded } from "@/components/database/parts"
import { RenameTableDialog } from "@/components/database/rename-table-dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { dropTable, fetchDatabases, truncateTable } from "@/lib/database-api"
import { changeTableOptions, copyTable, fetchTableOptions, maintainTable } from "@/lib/database-tools-api"
import { databaseHref } from "@/lib/sections"
import { formatBytes } from "@/lib/stats-format"
import { useTransitionRouter } from "@/lib/view-transitions"
import { useWorkspaceHash } from "@/lib/workspace-context"
import { cn } from "@/lib/utils"

const MAINTENANCE_LABELS: Record<MaintenanceAction, [string, string]> = {
  analyze: ["Analyze", "Refresh the statistics queries are planned with."],
  check: ["Check", "Look for damage."],
  optimize: ["Optimize", "Rebuild the table and give unused space back. It may be locked meanwhile."],
  repair: ["Repair", "Fix a damaged table. InnoDB tables do not need it."],
  vacuum: ["Vacuum", "Make space from deleted rows reusable."],
  vacuum_full: ["Vacuum full", "Rewrite the table at its smallest. It is locked until done."],
  reindex: ["Reindex", "Rebuild every index on the table."],
}

/** What can be done to the table as a whole. */
export function OperationsTab({ detail, onChanged }: { detail: TableDetail; onChanged: () => void }) {
  const { ref, connection, db, engine, reloadTables } = useDb()
  const router = useTransitionRouter()
  const ws = useWorkspaceHash()
  const [open, setOpen] = React.useState<"rename" | "copy" | "move" | "empty" | "drop" | null>(null)
  const close = () => setOpen(null)
  const maintenance = useAction()
  const isView = detail.tableType === "view"
  const load = React.useCallback(() => fetchTableOptions(ref, detail.name), [ref, detail.name])
  const options = useLoaded(load)

  return (
    <div className="flex flex-col gap-6 p-4">
      {!isView && (
        <>
          <section className="flex max-w-3xl flex-col gap-2">
            <h2 className="text-sm font-medium">Options</h2>
            <Outcome of={options}>
              {(data) => (
                <OptionsForm
                  key={JSON.stringify(data)}
                  options={data}
                  onSave={async (patch) => {
                    await changeTableOptions(ref, detail.name, patch)
                    await options.reload()
                    void reloadTables()
                    onChanged()
                  }}
                />
              )}
            </Outcome>
          </section>
          <Operations title="Maintenance">
            {MAINTENANCE[engine].map((action) => (
              <Operation key={action} title={MAINTENANCE_LABELS[action][0]} description={MAINTENANCE_LABELS[action][1]}>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={maintenance.pending}
                  onClick={() =>
                    void maintenance.run(async () => {
                      const messages = await maintainTable(ref, detail.name, action)
                      void options.reload()
                      void reloadTables()
                      return `${MAINTENANCE_LABELS[action][0]}: ${messages.join("; ")}`
                    })
                  }
                >
                  Run
                </Button>
              </Operation>
            ))}
          </Operations>
          <ActionNote of={maintenance} />
        </>
      )}
      <Operations title="Table">
        {!isView && (
          <>
            <Operation title="Rename" description="Views, foreign keys and code that use the old name are not updated.">
              <Button variant="outline" size="sm" onClick={() => setOpen("rename")}>
                Rename…
              </Button>
            </Operation>
            <Operation title="Copy" description="A new table with the same structure, with or without its rows.">
              <Button variant="outline" size="sm" onClick={() => setOpen("copy")}>
                Copy…
              </Button>
            </Operation>
            {engine === "mysql" && (
              <Operation title="Move" description="Take the table to another database on this server.">
                <Button variant="outline" size="sm" onClick={() => setOpen("move")}>
                  Move…
                </Button>
              </Operation>
            )}
            <Operation title="Empty" description="Delete every row and keep the table. This cannot be undone.">
              <Button variant="outline" size="sm" onClick={() => setOpen("empty")}>
                Empty…
              </Button>
            </Operation>
          </>
        )}
        <Operation title="Drop" description={`Remove ${detail.name}${isView ? "" : " and every row in it"} from the database.`}>
          <Button variant="destructive" size="sm" onClick={() => setOpen("drop")}>
            Drop…
          </Button>
        </Operation>
      </Operations>

      <RenameTableDialog table={detail.name} open={open === "rename"} onOpenChange={(on) => !on && close()} follow />
      {(open === "copy" || open === "move") && (
        <CopyDialog
          table={detail.name}
          move={open === "move"}
          onClose={close}
          onDone={async (target) => {
            await reloadTables()
            router.push(databaseHref(ws, connection.id, target.db, target.name))
          }}
        />
      )}
      <ConfirmDialog
        open={open === "empty"}
        onOpenChange={(on) => !on && close()}
        title={`Empty ${detail.name}?`}
        description="Every row is deleted; the table and its columns stay."
        confirmLabel="Empty table"
        onConfirm={async () => {
          await truncateTable(ref, detail.name)
          await reloadTables()
        }}
      />
      <ConfirmDialog
        open={open === "drop"}
        onOpenChange={(on) => !on && close()}
        title={`Drop ${detail.name}?`}
        description={isView ? "The view is removed; the tables it reads stay." : "The table and every row in it are gone for good."}
        confirmLabel="Drop"
        typeToConfirm={detail.name}
        onConfirm={async () => {
          await dropTable(ref, detail.name)
          await reloadTables()
          router.replace(databaseHref(ws, connection.id, db))
        }}
      />
    </div>
  )
}

function OptionsForm({ options, onSave }: { options: TableOptions; onSave: (patch: TableOptionsPatch) => Promise<void> }) {
  const [draft, setDraft] = React.useState({ engine: options.engine ?? "", collation: options.collation ?? "", comment: options.comment, autoIncrement: options.autoIncrement ?? "" })
  const action = useAction()
  const patch: TableOptionsPatch = {}
  if (draft.engine && draft.engine !== options.engine) patch.engine = draft.engine
  if (draft.collation && draft.collation !== options.collation) patch.collation = draft.collation
  if (draft.comment !== options.comment) patch.comment = draft.comment
  if (draft.autoIncrement && draft.autoIncrement !== options.autoIncrement) patch.autoIncrement = draft.autoIncrement
  const changed = Object.keys(patch).length > 0
  const set = (key: keyof typeof draft) => (e: { target: { value: string } }) => setDraft((d) => ({ ...d, [key]: e.target.value }))
  const facts = [
    ["Data", options.dataBytes === null ? null : formatBytes(options.dataBytes)],
    ["Indexes", options.indexBytes === null ? null : formatBytes(options.indexBytes)],
    ["Unused space", options.overheadBytes === null ? null : formatBytes(options.overheadBytes)],
    ["Created", options.createdAt],
    ["Updated", options.updatedAt],
  ].filter(([, v]) => v)
  const field = "flex min-w-0 flex-col gap-1 text-sm"
  return (
    <form
      className="flex flex-col gap-4 rounded-lg border p-4"
      onSubmit={(e) => {
        e.preventDefault()
        void action.run(() => onSave(patch))
      }}
    >
      <dl className="flex flex-wrap gap-x-6 gap-y-1 text-xs">
        {facts.map(([label, value]) => (
          <div key={label} className="flex gap-1.5">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <div className="grid gap-3 sm:grid-cols-2">
        {options.engines.length > 0 && (
          <label className={field}>
            Storage engine
            <select value={draft.engine} onChange={set("engine")} className={selectClass}>
              {options.engines.map((e) => (
                <option key={e}>{e}</option>
              ))}
            </select>
          </label>
        )}
        {options.collations.length > 0 && (
          <label className={field}>
            Collation
            <select value={draft.collation} onChange={set("collation")} className={selectClass}>
              {options.collations.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </label>
        )}
        {options.autoIncrement !== null && (
          <label className={field}>
            Next auto-increment value
            <Input value={draft.autoIncrement} onChange={(e) => set("autoIncrement")({ target: { value: e.target.value.replace(/\D/g, "") } })} inputMode="numeric" />
          </label>
        )}
        <label className={cn(field, "sm:col-span-2")}>
          Comment
          <Input value={draft.comment} onChange={set("comment")} maxLength={2048} />
        </label>
      </div>
      {patch.collation && <p className="text-muted-foreground text-xs">Text columns are converted to the new collation, and the table is rebuilt.</p>}
      <div className="flex items-center gap-3">
        <Button type="submit" size="sm" disabled={!changed || action.pending}>
          {action.pending && <Loader2Icon className="animate-spin" />}
          Save options
        </Button>
        <ActionNote of={action} />
      </div>
    </form>
  )
}

function CopyDialog({ table, move, onClose, onDone }: { table: string; move: boolean; onClose: () => void; onDone: (target: { db: string; name: string }) => Promise<void> }) {
  const { connection, ref, db, engine } = useDb()
  const load = React.useCallback(() => (engine === "mysql" ? fetchDatabases(connection.id) : Promise.resolve([db])), [connection.id, engine, db])
  const databases = useLoaded(load)
  const [name, setName] = React.useState(move ? table : `${table}_copy`)
  const [target, setTarget] = React.useState(move ? "" : db)
  const [data, setData] = React.useState(true)
  return (
    <FormDialog
      title={`${move ? "Move" : "Copy"} ${table}`}
      submitLabel={move ? "Move table" : "Copy table"}
      onClose={onClose}
      onSubmit={async () => {
        const parsed = Identifier.safeParse(name.trim())
        if (!parsed.success) throw new Error(`name: ${parsed.error.issues[0]!.message}`)
        if (!target) throw new Error("Choose a database.")
        await copyTable(ref, table, { name: parsed.data, ...(target === db ? {} : { db: target }), data: move || data, move })
        await onDone({ db: target, name: parsed.data })
      }}
    >
      {engine === "mysql" && (
        <label className="flex flex-col gap-1 text-sm">
          To database
          <select value={target} onChange={(e) => setTarget(e.target.value)} disabled={databases.busy} aria-busy={databases.busy} className={selectClass}>
            {(move || !databases.data) && <option value={move ? "" : db}>{move ? "Choose one" : db}</option>}
            {databases.data
              ?.filter((d) => !move || d !== db)
              .map((d) => (
                <option key={d}>{d}</option>
              ))}
          </select>
        </label>
      )}
      <label className="flex flex-col gap-1 text-sm">
        New name
        <Input value={name} onChange={(e) => setName(e.target.value)} spellCheck={false} autoComplete="off" className="font-mono" />
      </label>
      {!move && <Flag id="copy-data" label="Copy the rows too" checked={data} onChange={setData} className="text-sm" />}
    </FormDialog>
  )
}
