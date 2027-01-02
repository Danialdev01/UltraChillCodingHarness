"use client"

import * as React from "react"
import { Identifier } from "@ucch/protocol/database"

import { ConfirmDialog } from "@/components/confirm-dialog"
import { Flag, selectClass } from "@/components/database/fields"
import { CreateTableDialog } from "@/components/database/create-table-dialog"
import { useDb } from "@/components/database/db-context"
import { ActionNote, FormDialog, Operation, Operations, useAction, useLoaded } from "@/components/database/parts"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { announceDatabasesChanged, dropDatabase } from "@/lib/database-api"
import { fetchServerList, operateDatabase } from "@/lib/database-tools-api"
import { connectionHref, databaseHref } from "@/lib/sections"
import { useTransitionRouter } from "@/lib/view-transitions"
import { useWorkspaceHash } from "@/lib/workspace-context"

/** What can be done to the database as a whole. */
export function DbOperationsTab() {
  const { connection, db, engine } = useDb()
  const ws = useWorkspaceHash()
  const router = useTransitionRouter()
  const [open, setOpen] = React.useState<"table" | "rename" | "copy" | "collation" | "drop" | null>(null)
  const [name, setName] = React.useState("")
  const [data, setData] = React.useState(true)
  const note = useAction()
  const mysql = engine === "mysql"
  const ask = (what: "rename" | "copy") => {
    setName(what === "rename" ? db : `${db}_copy`)
    setOpen(what)
  }

  return (
    <div className="flex flex-col gap-6 p-4">
      <ActionNote of={note} />
      <Operations title={db}>
        <Operation title="Create table" description="A name and a list of columns.">
          <Button size="sm" variant="outline" onClick={() => setOpen("table")}>
            New table…
          </Button>
        </Operation>
        <Operation title="Rename" description={mysql ? "MySQL has no command for this, so the tables are moved to a new database. Not possible while it has views, triggers, routines or events." : "Everyone else has to be disconnected from it."}>
          <Button size="sm" variant="outline" onClick={() => ask("rename")}>
            Rename…
          </Button>
        </Operation>
        <Operation title="Copy" description={mysql ? "Tables and, if you like, their rows. Views, triggers, routines and events are not copied." : "A full copy with its rows. Everyone else has to be disconnected from it."}>
          <Button size="sm" variant="outline" onClick={() => ask("copy")}>
            Copy…
          </Button>
        </Operation>
        {mysql && (
          <Operation title="Collation" description="How text is compared and sorted in tables made from now on. Existing tables keep theirs.">
            <Button size="sm" variant="outline" onClick={() => setOpen("collation")}>
              Change…
            </Button>
          </Operation>
        )}
        <Operation title="Drop" description="Remove the database with every table and row in it.">
          <Button size="sm" variant="destructive" onClick={() => setOpen("drop")}>
            Drop…
          </Button>
        </Operation>
      </Operations>

      <CreateTableDialog open={open === "table"} onOpenChange={(on) => !on && setOpen(null)} />
      {(open === "rename" || open === "copy") && (
        <FormDialog
          title={`${open === "rename" ? "Rename" : "Copy"} ${db}`}
          submitLabel={open === "rename" ? "Rename" : "Copy database"}
          onClose={() => setOpen(null)}
          onSubmit={async () => {
            const parsed = Identifier.safeParse(name.trim())
            if (!parsed.success) throw new Error(`name: ${parsed.error.issues[0]!.message}`)
            const { skipped } = await operateDatabase(connection.id, db, open === "rename" ? { action: "rename", name: parsed.data } : { action: "copy", name: parsed.data, data: data || !mysql })
            announceDatabasesChanged(connection.id)
            if (open === "rename") router.replace(databaseHref(ws, connection.id, parsed.data))
            else void note.run(async () => `Copied to ${parsed.data}.${skipped.length > 0 ? ` Not copied: ${skipped.join(", ")}.` : ""}`)
          }}
        >
          <label className="flex flex-col gap-1 text-sm">
            New name
            <Input value={name} onChange={(e) => setName(e.target.value)} autoFocus spellCheck={false} autoComplete="off" className="font-mono" />
          </label>
          {open === "copy" && mysql && <Flag id="db-copy-data" label="Copy the rows too" checked={data} onChange={setData} className="text-sm" />}
        </FormDialog>
      )}
      {open === "collation" && (
        <CollationDialog
          onClose={() => setOpen(null)}
          onSave={async (collation) => {
            await operateDatabase(connection.id, db, { action: "collation", collation })
            void note.run(async () => `New tables will use ${collation}.`)
          }}
        />
      )}
      <ConfirmDialog
        open={open === "drop"}
        onOpenChange={(on) => !on && setOpen(null)}
        title={`Drop ${db}?`}
        description="Every table in it, and every row, is gone for good."
        confirmLabel="Drop database"
        typeToConfirm={db}
        onConfirm={async () => {
          await dropDatabase(connection.id, db)
          announceDatabasesChanged(connection.id)
          router.replace(connectionHref(ws, connection.id))
        }}
      />
    </div>
  )
}

function CollationDialog({ onClose, onSave }: { onClose: () => void; onSave: (collation: string) => Promise<void> }) {
  const { connection } = useDb()
  const load = React.useCallback(() => fetchServerList(connection.id, "charsets"), [connection.id])
  const list = useLoaded(load)
  const [value, setValue] = React.useState("")
  return (
    <FormDialog
      title="Change collation"
      submitLabel="Change"
      onClose={onClose}
      onSubmit={async () => {
        if (!value) throw new Error("Choose a collation.")
        await onSave(value)
      }}
    >
      <label className="flex flex-col gap-1 text-sm">
        Collation
        <select value={value} onChange={(e) => setValue(e.target.value)} disabled={list.busy} aria-busy={list.busy} className={selectClass}>
          <option value="">Choose one</option>
          {list.data?.rows.map(([name]) => (
            <option key={name}>{name}</option>
          ))}
        </select>
        {list.error && <span className="text-destructive text-xs">{list.error}</span>}
      </label>
    </FormDialog>
  )
}
