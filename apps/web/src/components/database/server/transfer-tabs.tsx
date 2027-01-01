"use client"

import * as React from "react"
import { DownloadIcon, Loader2Icon, UploadIcon } from "lucide-react"
import type { DatabaseConnectionSummary, ImportResult } from "@ucch/protocol"

import { Flag } from "@/components/database/fields"
import { ImportOutcome } from "@/components/database/import-tab"
import { ActionNote, Outcome, TabPage, useAction } from "@/components/database/parts"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { announceDatabasesChanged } from "@/lib/database-api"
import { importToServer, serverExportUrl } from "@/lib/database-tools-api"
import { useServerOverview } from "@/lib/queries/server-overview"

/** Whole databases as one SQL script. */
export function ServerExportTab({ connection }: { connection: DatabaseConnectionSummary }) {
  const mysql = connection.engine === "mysql"
  const overview = useServerOverview(connection.id)
  const names = (overview.data?.databases ?? []).filter((d) => !d.system).map((d) => d.name)
  const [chosen, setChosen] = React.useState<ReadonlySet<string>>(new Set())
  const [create, setCreate] = React.useState(true)
  const [drop, setDrop] = React.useState(false)
  const [data, setData] = React.useState(true)
  const [gzip, setGzip] = React.useState(true)
  const selected = names.filter((n) => chosen.has(n))
  const ready = selected.length > 0 && (create || data)
  return (
    <TabPage title="Export databases" note="Downloaded as a file; nothing on the server changes.">
      <div className="grid max-w-3xl gap-4 md:grid-cols-[16rem_1fr]">
        <fieldset className="flex flex-col gap-2 text-sm">
          <legend className="mb-1 font-medium">Include</legend>
          <Flag id="server-export-create" label="CREATE TABLE statements" checked={create} onChange={setCreate} />
          <Flag id="server-export-drop" label="DROP TABLE IF EXISTS first" checked={create && drop} disabled={!create} onChange={setDrop} />
          <Flag id="server-export-data" label="INSERT statements for every row" checked={data} onChange={setData} />
          <Flag id="server-export-gzip" label="Compress with gzip" checked={gzip} onChange={setGzip} />
        </fieldset>
        <fieldset className="flex min-w-0 flex-col gap-2">
          <legend className="mb-1 flex w-full items-center gap-2 text-sm font-medium">
            Databases
            {mysql && names.length > 1 && (
              <span className="ml-auto flex gap-2 text-xs font-normal">
                <button type="button" className="underline" onClick={() => setChosen(new Set(names))}>
                  All
                </button>
                <button type="button" className="underline" onClick={() => setChosen(new Set())}>
                  None
                </button>
              </span>
            )}
          </legend>
          <Outcome of={{ data: overview.data ?? null, error: overview.error?.message ?? null, busy: overview.isFetching, reload: async () => void (await overview.refetch()) }}>
            {() => (
              <ul className="max-h-80 overflow-y-auto rounded-lg border p-2">
                {names.map((name) => (
                  <li key={name}>
                    <label className="flex items-center gap-2 rounded px-1.5 py-1 text-sm">
                      <input
                        type={mysql ? "checkbox" : "radio"}
                        name="databases"
                        checked={chosen.has(name)}
                        onChange={(e) => {
                          if (!mysql) return setChosen(new Set([name]))
                          const next = new Set(chosen)
                          if (e.target.checked) next.add(name)
                          else next.delete(name)
                          setChosen(next)
                        }}
                        className="accent-ucch-active size-3.5"
                      />
                      <span className="truncate font-mono text-xs">{name}</span>
                    </label>
                  </li>
                ))}
              </ul>
            )}
          </Outcome>
          {!mysql && <p className="text-muted-foreground text-xs">PostgreSQL databases are exported one file each.</p>}
        </fieldset>
      </div>
      <Button render={ready ? <a href={serverExportUrl(connection.id, selected, { create, data, drop: create && drop, gzip })} download /> : undefined} nativeButton={!ready} disabled={!ready} className="self-start">
        <DownloadIcon />
        Download SQL
      </Button>
    </TabPage>
  )
}

/** A script run on the server itself, which may create the databases it fills. */
export function ServerImportTab({ connection }: { connection: DatabaseConnectionSummary }) {
  const [file, setFile] = React.useState<File | null>(null)
  const [keepGoing, setKeepGoing] = React.useState(false)
  const [result, setResult] = React.useState<ImportResult | null>(null)
  const action = useAction()
  return (
    <TabPage
      title="Import a SQL script"
      note={connection.engine === "mysql" ? "For scripts that create or name their own databases. To load one database, use its own Import tab." : "Runs in the connection's default database. To load another one, use its own Import tab."}
    >
      <form
        className="flex max-w-2xl flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault()
          if (!file) return
          void action.run(async () => {
            setResult(null)
            setResult(await importToServer(connection.id, file, keepGoing))
            announceDatabasesChanged(connection.id)
          })
        }}
      >
        <label className="flex flex-col gap-1 text-sm">
          File
          <Input type="file" accept=".sql,.gz,application/sql,application/gzip,text/plain" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          <span className="text-muted-foreground text-xs">.sql, or .sql.gz</span>
        </label>
        <Flag id="server-import-continue" label="Keep going after an error" checked={keepGoing} onChange={setKeepGoing} className="text-sm" />
        <Button type="submit" disabled={!file || action.pending} className="self-start">
          {action.pending ? <Loader2Icon className="animate-spin" /> : <UploadIcon />}
          Import
        </Button>
      </form>
      <ActionNote of={action} />
      {result && <ImportOutcome result={result} />}
    </TabPage>
  )
}
