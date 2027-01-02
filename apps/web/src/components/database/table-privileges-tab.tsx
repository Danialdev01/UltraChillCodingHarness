"use client"

import * as React from "react"
import { KeyRoundIcon } from "lucide-react"
import { privilegesFor } from "@ucch/protocol/plain"
import type { TableDetail } from "@ucch/protocol"

import { Flag, selectClass } from "@/components/database/fields"
import { useDb } from "@/components/database/db-context"
import { Chip, FormDialog, Outcome, Rows, TabPage, useLoaded } from "@/components/database/parts"
import { Button } from "@/components/ui/button"
import { fetchUsers } from "@/lib/database-api"
import { changeTablePrivileges, fetchTablePrivileges, type TablePrivilege } from "@/lib/database-tools-api"

/** MySQL names an account `'user'@'host'` here; the routes take the two apart. */
function splitGrantee(grantee: string): { name: string; host?: string } {
  const quoted = /^'(.*)'@'(.*)'$/.exec(grantee)
  return quoted ? { name: quoted[1]!, host: quoted[2]! } : { name: grantee }
}
const labelOf = (grantee: string) => {
  const { name, host } = splitGrantee(grantee)
  return host ? `${name}@${host}` : name
}
/** Privileges that only make sense on a whole database. */
const NOT_ON_TABLES = new Set(["EXECUTE", "EVENT", "CREATE ROUTINE", "ALTER ROUTINE", "LOCK TABLES", "CREATE TEMPORARY TABLES"])

/** Who may do what to this table, and where the right comes from. */
export function TablePrivilegesTab({ detail }: { detail: TableDetail }) {
  const { ref, engine } = useDb()
  const load = React.useCallback(() => fetchTablePrivileges(ref, detail.name), [ref, detail.name])
  const listed = useLoaded(load)
  const [changing, setChanging] = React.useState<{ grantee: string; held: string[] } | null>(null)

  const byGrantee = React.useMemo(() => {
    const all = new Map<string, TablePrivilege[]>()
    for (const p of listed.data ?? []) all.set(p.grantee, [...(all.get(p.grantee) ?? []), p])
    return [...all]
  }, [listed.data])
  const scoped = (list: TablePrivilege[], scope: string) => {
    const names = list.filter((p) => p.scope === scope).map((p) => p.privilege)
    return names.length > 0 ? (
      <span className="flex max-w-md flex-wrap gap-1">
        {names.map((n) => (
          <Chip key={n}>{n}</Chip>
        ))}
      </span>
    ) : (
      <span className="text-muted-foreground">—</span>
    )
  }

  return (
    <TabPage
      title={`Who can use ${detail.name}`}
      onRefresh={() => void listed.reload()}
      busy={listed.busy}
      actions={
        <Button size="sm" onClick={() => setChanging({ grantee: "", held: [] })}>
          <KeyRoundIcon />
          Grant
        </Button>
      }
    >
      <Outcome of={listed}>
        {() => (
          <Rows
            empty="No privileges are set for this table."
            head={[engine === "mysql" ? "Account" : "Role", "On this table", ...(engine === "mysql" ? ["From the database", "From the server"] : []), ""]}
            rows={byGrantee.map(([grantee, list]) => ({
              key: grantee,
              cells: [
                <span key="n" className="font-mono font-medium">{labelOf(grantee)}</span>,
                scoped(list, "table"),
                ...(engine === "mysql" ? [scoped(list, "database"), scoped(list, "server")] : []),
                <Button key="c" size="xs" variant="ghost" onClick={() => setChanging({ grantee, held: list.filter((p) => p.scope === "table").map((p) => p.privilege) })}>
                  Change
                </Button>,
              ],
            }))}
          />
        )}
      </Outcome>
      {changing && <ChangeDialog table={detail.name} grantee={changing.grantee} held={changing.held} onClose={() => setChanging(null)} onDone={listed.reload} />}
    </TabPage>
  )
}

function ChangeDialog({ table, grantee, held, onClose, onDone }: { table: string; grantee: string; held: string[]; onClose: () => void; onDone: () => Promise<void> }) {
  const { ref, engine } = useDb()
  const load = React.useCallback(() => (grantee ? Promise.resolve([]) : fetchUsers(ref)), [ref, grantee])
  const users = useLoaded(load)
  const [who, setWho] = React.useState(grantee)
  const [chosen, setChosen] = React.useState(() => new Set(held))
  const options = privilegesFor(engine).filter((p) => p !== "ALL" && !NOT_ON_TABLES.has(p))
  return (
    <FormDialog
      title={grantee ? `Privileges of ${labelOf(grantee)}` : "Grant privileges"}
      description={`On ${table} only.`}
      submitLabel="Save"
      onClose={onClose}
      onSubmit={async () => {
        if (!who) throw new Error("Choose an account.")
        const grant = options.filter((p) => chosen.has(p) && !held.includes(p))
        const revoke = held.filter((p) => !chosen.has(p) && options.includes(p as never))
        // Given first: if the second half fails, the account has too much rather than being locked out.
        if (grant.length > 0) await changeTablePrivileges(ref, table, { action: "grant", ...splitGrantee(who), privileges: grant })
        if (revoke.length > 0) await changeTablePrivileges(ref, table, { action: "revoke", ...splitGrantee(who), privileges: revoke })
        await onDone()
      }}
    >
      {!grantee && (
        <label className="flex flex-col gap-1 text-sm">
          {engine === "mysql" ? "Account" : "Role"}
          <select value={who} onChange={(e) => setWho(e.target.value)} disabled={users.busy} aria-busy={users.busy} className={selectClass}>
            <option value="">Choose one</option>
            {users.data?.map((u) => (
              <option key={`${u.name}@${u.host}`} value={u.host === null ? u.name : `'${u.name}'@'${u.host}'`}>
                {u.host === null ? u.name : `${u.name}@${u.host}`}
              </option>
            ))}
          </select>
          {users.error && <span className="text-destructive text-xs">{users.error}</span>}
        </label>
      )}
      <div className="grid grid-cols-2 gap-1.5">
        {options.map((p) => (
          <Flag
            key={p}
            id={`table-priv-${p}`}
            label={<span className="font-mono text-xs">{p}</span>}
            checked={chosen.has(p)}
            onChange={(on) => {
              const next = new Set(chosen)
              if (on) next.add(p)
              else next.delete(p)
              setChosen(next)
            }}
          />
        ))}
      </div>
    </FormDialog>
  )
}
