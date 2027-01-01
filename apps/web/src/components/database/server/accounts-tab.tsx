"use client"

import * as React from "react"
import { KeyRoundIcon, LockIcon, LockOpenIcon, MoreHorizontalIcon, PlusIcon, ShieldIcon, Trash2Icon } from "lucide-react"
import { SERVER_PRIVILEGES } from "@ucch/protocol/plain"
import type { DatabaseConnectionSummary, DbUser } from "@ucch/protocol"

import { ConfirmDialog } from "@/components/confirm-dialog"
import { Flag } from "@/components/database/fields"
import { ActionNote, FilterBox, FormDialog, Outcome, Rows, TabPage, useAction, useLoaded } from "@/components/database/parts"
import { Chips, CreateUserDialog } from "@/components/database/permissions-tab"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { PasswordInput } from "@/components/ui/password-input"
import { createAccount, dropAccount, fetchAccounts, patchAccount } from "@/lib/database-tools-api"

const labelOf = (user: DbUser) => (user.host !== null ? `${user.name}@${user.host}` : user.name)

/** PostgreSQL reports attributes as flags; these are the ones that can be given and taken. */
const ATTRIBUTES: Record<string, string> = { superuser: "SUPERUSER", createDb: "CREATEDB", createRole: "CREATEROLE", replication: "REPLICATION" }

/** Everyone who can sign in to the server, and what they may do on all of it. */
export function AccountsTab({ connection }: { connection: DatabaseConnectionSummary }) {
  const mysql = connection.engine === "mysql"
  const load = React.useCallback(() => fetchAccounts(connection.id), [connection.id])
  const accounts = useLoaded(load)
  const [filter, setFilter] = React.useState("")
  const [creating, setCreating] = React.useState(false)
  const [open, setOpen] = React.useState<{ what: "password" | "privileges" | "drop"; user: DbUser } | null>(null)
  const [force, setForce] = React.useState(false)
  const action = useAction()
  const close = () => setOpen(null)
  const noun = mysql ? "account" : "role"
  const held = (user: DbUser) => (mysql ? user.global : Object.entries(ATTRIBUTES).flatMap(([flag, name]) => (user.flags[flag] ? [name] : [])))
  const canSignIn = (user: DbUser) => (mysql ? !user.flags.locked : Boolean(user.flags.login))
  const shown = (accounts.data ?? []).filter((u) => labelOf(u).toLowerCase().includes(filter.trim().toLowerCase()))
  const lock = (user: DbUser, locked: boolean) =>
    void action.run(async () => {
      await patchAccount(connection.id, user.name, { ...(user.host !== null ? { host: user.host } : {}), locked })
      await accounts.reload()
      return `${labelOf(user)} ${locked ? "can no longer" : "can now"} sign in.`
    })

  return (
    <TabPage
      title={mysql ? "User accounts" : "Roles"}
      note={accounts.data && `${shown.length} of ${accounts.data.length}`}
      onRefresh={() => void accounts.reload()}
      busy={accounts.busy}
      actions={
        <>
          <FilterBox value={filter} onChange={setFilter} label={`Filter ${noun}s`} />
          <Button size="sm" onClick={() => setCreating(true)}>
            <PlusIcon />
            Add {noun}
          </Button>
        </>
      }
    >
      <ActionNote of={action} />
      <Outcome of={accounts}>
        {() => (
          <Rows
            empty={`No ${noun}s to show.`}
            head={[mysql ? "Account" : "Role", "On the whole server", "Can sign in", { label: "", className: "w-10" }]}
            rows={shown.map((user) => ({
              key: labelOf(user),
              cells: [
                <span key="n" className="font-mono font-medium">{labelOf(user)}</span>,
                <span key="p" className="block max-w-2xl"><Chips items={held(user)} empty="Nothing" /></span>,
                canSignIn(user) ? "Yes" : "No",
                <DropdownMenu key="m">
                  <DropdownMenuTrigger render={<Button variant="ghost" size="icon-xs" />}>
                    <MoreHorizontalIcon />
                    <span className="sr-only">More for {labelOf(user)}</span>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent className="w-52" align="end">
                    <DropdownMenuItem onClick={() => setOpen({ what: "privileges", user })}>
                      <ShieldIcon className="text-muted-foreground" />
                      Server privileges…
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => setOpen({ what: "password", user })}>
                      <KeyRoundIcon className="text-muted-foreground" />
                      Change password…
                    </DropdownMenuItem>
                    {canSignIn(user) && (
                      <DropdownMenuItem onClick={() => lock(user, true)}>
                        <LockIcon className="text-muted-foreground" />
                        Block sign-in
                      </DropdownMenuItem>
                    )}
                    {!canSignIn(user) && (
                      <DropdownMenuItem onClick={() => lock(user, false)}>
                        <LockOpenIcon className="text-muted-foreground" />
                        Allow sign-in
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      variant="destructive"
                      onClick={() => {
                        setForce(false)
                        setOpen({ what: "drop", user })
                      }}
                    >
                      <Trash2Icon />
                      Drop…
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>,
              ],
            }))}
          />
        )}
      </Outcome>

      <CreateUserDialog
        engine={connection.engine}
        open={creating}
        onOpenChange={setCreating}
        onCreate={async (body) => {
          await createAccount(connection.id, body)
          await accounts.reload()
        }}
      />
      {open?.what === "password" && (
        <PasswordDialog
          who={labelOf(open.user)}
          onClose={close}
          onSave={(password) => patchAccount(connection.id, open.user.name, { ...(open.user.host !== null ? { host: open.user.host } : {}), password })}
        />
      )}
      {open?.what === "privileges" && (
        <PrivilegesDialog
          who={labelOf(open.user)}
          options={SERVER_PRIVILEGES[connection.engine]}
          held={held(open.user)}
          onClose={close}
          onSave={async (grant, revoke) => {
            await patchAccount(connection.id, open.user.name, { ...(open.user.host !== null ? { host: open.user.host } : {}), grant, revoke })
            await accounts.reload()
          }}
        />
      )}
      <ConfirmDialog
        open={open?.what === "drop"}
        onOpenChange={(on) => !on && close()}
        title={`Drop ${open ? labelOf(open.user) : ""}?`}
        description="It can no longer sign in to this server. Anything that uses it stops working."
        confirmLabel="Drop"
        typeToConfirm={open?.user.name || undefined}
        onConfirm={async () => {
          if (!open) return
          await dropAccount(connection.id, open.user.name, { host: open.user.host ?? undefined, force })
          await accounts.reload()
        }}
      >
        {!mysql && <Flag id="account-force" label="Also drop what it owns and take back its grants" checked={force} onChange={setForce} className="text-sm" />}
      </ConfirmDialog>
    </TabPage>
  )
}

function PasswordDialog({ who, onClose, onSave }: { who: string; onClose: () => void; onSave: (password: string) => Promise<void> }) {
  const [password, setPassword] = React.useState("")
  return (
    <FormDialog
      title={`New password for ${who}`}
      description="Anything that signs in with the old one stops working."
      submitLabel="Change password"
      onClose={onClose}
      onSubmit={async () => {
        if (!password) throw new Error("Type a password.")
        await onSave(password)
      }}
    >
      <label htmlFor="account-password" className="text-sm">
        Password
      </label>
      <PasswordInput id="account-password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
    </FormDialog>
  )
}

function PrivilegesDialog({ who, options, held, onClose, onSave }: { who: string; options: readonly string[]; held: string[]; onClose: () => void; onSave: (grant: string[], revoke: string[]) => Promise<void> }) {
  const had = held.filter((p) => options.includes(p))
  const [chosen, setChosen] = React.useState<ReadonlySet<string>>(() => new Set(had))
  return (
    <FormDialog
      title={`Server privileges of ${who}`}
      description="These apply to every database on the server."
      submitLabel="Save"
      onClose={onClose}
      onSubmit={() =>
        onSave(
          [...chosen].filter((p) => !had.includes(p)),
          had.filter((p) => !chosen.has(p)),
        )
      }
    >
      <div className="grid grid-cols-2 gap-1.5">
        {options.map((p) => (
          <Flag
            key={p}
            id={`server-priv-${p.replace(/\s/g, "-")}`}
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
