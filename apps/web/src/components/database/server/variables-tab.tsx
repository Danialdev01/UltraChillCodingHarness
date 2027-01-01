"use client"

import * as React from "react"
import type { DatabaseConnectionSummary, ServerVariable } from "@ucch/protocol"

import { FilterBox, FormDialog, Outcome, Rows, TabPage, useLoaded } from "@/components/database/parts"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { fetchVariables, setVariable } from "@/lib/database-tools-api"

/** The server's settings, with a way to change those it will change while running. */
export function VariablesTab({ connection }: { connection: DatabaseConnectionSummary }) {
  const load = React.useCallback(() => fetchVariables(connection.id), [connection.id])
  const variables = useLoaded(load)
  const [filter, setFilter] = React.useState("")
  const [editing, setEditing] = React.useState<ServerVariable | null>(null)
  const needle = filter.trim().toLowerCase().replace(/\s+/g, "_")
  const shown = (variables.data ?? []).filter((v) => v.name.toLowerCase().includes(needle) || v.value.toLowerCase().includes(filter.trim().toLowerCase()))
  return (
    <TabPage title="Variables" note={variables.data && `${shown.length} of ${variables.data.length}`} onRefresh={() => void variables.reload()} busy={variables.busy} actions={<FilterBox value={filter} onChange={setFilter} label="Filter variables" />}>
      <Outcome of={variables}>
        {() => (
          <Rows
            empty="No variable matches."
            head={["Name", "Value", { label: "", className: "w-20" }]}
            rows={shown.map((v) => ({
              key: v.name,
              cells: [
                <span key="n" className="block max-w-lg whitespace-normal">
                  <span className="font-mono font-medium">{v.name}</span>
                  {v.description && <span className="text-muted-foreground block">{v.description}</span>}
                </span>,
                <code key="v" className="block max-w-md font-mono wrap-anywhere whitespace-normal">{v.value || <span className="text-muted-foreground">empty</span>}</code>,
                v.editable ? (
                  <Button key="e" size="xs" variant="ghost" onClick={() => setEditing(v)}>
                    Change
                  </Button>
                ) : null,
              ],
            }))}
          />
        )}
      </Outcome>
      {editing && (
        <EditVariable
          variable={editing}
          mysql={connection.engine === "mysql"}
          onClose={() => setEditing(null)}
          onSave={async (value) => {
            await setVariable(connection.id, editing.name, value)
            await variables.reload()
          }}
        />
      )}
    </TabPage>
  )
}

function EditVariable({ variable, mysql, onClose, onSave }: { variable: ServerVariable; mysql: boolean; onClose: () => void; onSave: (value: string) => Promise<void> }) {
  const [value, setValue] = React.useState(variable.value)
  return (
    <FormDialog
      title={`Change ${variable.name}?`}
      description={`This changes the whole server, for everyone who uses it${mysql ? ", until it restarts" : " and after restarts too"}.`}
      submitLabel="Change for everyone"
      destructive
      onClose={onClose}
      onSubmit={() => onSave(value)}
    >
      <label className="flex flex-col gap-1 text-sm">
        Value
        <Input value={value} onChange={(e) => setValue(e.target.value)} spellCheck={false} autoComplete="off" className="font-mono" />
      </label>
      <p className="text-muted-foreground text-xs">
        Now: <code className="font-mono wrap-anywhere">{variable.value || "empty"}</code>
      </p>
    </FormDialog>
  )
}
