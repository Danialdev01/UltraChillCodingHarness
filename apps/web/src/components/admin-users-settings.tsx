"use client"

import * as React from "react"
import {
  BanIcon,
  CheckIcon,
  CopyIcon,
  KeyRoundIcon,
  Loader2Icon,
  LockKeyholeIcon,
  MoreHorizontalIcon,
  PencilIcon,
  RotateCcwIcon,
  SearchIcon,
  ShieldIcon,
  Trash2Icon,
  UserPlusIcon,
  UsersRoundIcon,
  WandSparklesIcon,
} from "lucide-react"

import { RegistrationLinkDialog, UserWorkspaceDialog } from "@/components/admin-user-access-dialogs"
import { ConfirmDialog } from "@/components/confirm-dialog"
import { SettingsSection } from "@/components/layout/settings-section"
import { ListRowsSkeleton } from "@/components/page-skeletons"
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Segmented } from "@/components/ui/segmented"
import { Switch } from "@/components/ui/switch"
import {
  ACCOUNT_AREAS,
  FULL_ACCOUNT_ACCESS,
  type AccountAccess,
  type AccountArea,
  type AccountAreaLevel,
} from "@ucch/protocol/plain"
import {
  createAdminUser,
  deleteAdminUser,
  gbToQuota,
  generatePassword,
  listAdminUsers,
  quotaToGb,
  resetAdminUserPassword,
  updateAdminUser,
  type AdminUser,
} from "@/lib/admin-users-api"
import { useCachedState } from "@/lib/queries/cached-state"
import { qk } from "@/lib/query-keys"
import { formatBytes, relativeTime } from "@/lib/stats-format"
import { cn } from "@/lib/utils"

/** The shortest password the server takes (`NEW_PASSWORD_MIN`). */
const PASSWORD_MIN = 8

type Filter = "all" | "active" | "suspended" | "admins" | "over"

const FILTERS: { value: Filter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "active", label: "Active" },
  { value: "suspended", label: "Suspended" },
  { value: "admins", label: "Admins" },
  { value: "over", label: "Over limit" },
]

/** User · Sign-in · Workspaces · Storage · Status · Actions. */
const COLUMNS = "grid grid-cols-[minmax(0,1.6fr)_150px_170px_200px_110px_44px] items-center gap-4"

const AVATAR_TINTS = ["bg-accent-soft text-accent-strong", "bg-success-soft text-success", "bg-warning-soft text-warning"]

function initials(display: string): string {
  const words = display.trim().split(/[\s._@-]+/).filter(Boolean)
  return words
    .slice(0, 2)
    .map((word) => word[0]!)
    .join("")
    .toUpperCase()
}

const overLimit = (user: AdminUser) => user.storageQuotaBytes !== null && user.storageBytes >= user.storageQuotaBytes

/**
 * Settings → Admin → Users: every account on the server. A server admin adds
 * accounts, edits them, decides whether each may make workspaces, suspends
 * them, gives them a new password, limits their storage and deletes them.
 */
export function AdminUsersSettings() {
  const [users, setUsers, load, loadState] = useCachedState<AdminUser[]>(qk.adminUsers.all, listAdminUsers)
  const [adding, setAdding] = React.useState(false)
  const [inviting, setInviting] = React.useState(false)

  /** One row replaced by what the server sent back. */
  const replace = React.useCallback(
    (user: AdminUser) => setUsers((current) => (current ?? []).map((u) => (u.id === user.id ? user : u))),
    [setUsers],
  )

  return (
    <div className="flex flex-col gap-4">
      <SettingsSection
        icon={UsersRoundIcon}
        title="Users"
        description={
          <>
            Every account on this server. Storage counts the projects in the workspaces each person owns; over
            their limit, no new project, session, message or file save starts there until space is freed.
          </>
        }
        action={
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => setInviting(true)}>Registration link</Button>
            <Button onClick={() => setAdding(true)}>
              <UserPlusIcon />
              Add user
            </Button>
          </div>
        }
        plain
      >
        {loadState.error && <p className="text-destructive text-sm">{loadState.error.message}</p>}
        {!users && !loadState.error && (
          <ListRowsSkeleton rows={4} className="bg-card flex flex-col gap-2 rounded-xl border p-4" />
        )}
        {users && <UsersTable users={users} onChanged={replace} onReload={load} />}
      </SettingsSection>

      {inviting && <RegistrationLinkDialog close={() => setInviting(false)} />}
      <UserFormDialog
        open={adding}
        onOpenChange={setAdding}
        onSaved={async () => {
          await load()
        }}
      />
    </div>
  )
}

function UsersTable({
  users,
  onChanged,
  onReload,
}: {
  users: AdminUser[]
  onChanged: (user: AdminUser) => void
  onReload: () => Promise<void>
}) {
  const [query, setQuery] = React.useState("")
  const [filter, setFilter] = React.useState<Filter>("all")
  // One instant for every row's "last seen".
  const now = React.useMemo(() => Date.now(), [users])

  const needle = query.trim().toLowerCase()
  const shown = users
    .map((user, index) => ({ user, tint: AVATAR_TINTS[index % AVATAR_TINTS.length]! }))
    .filter(({ user }) => {
      if (filter === "active" && user.suspended) return false
      if (filter === "suspended" && !user.suspended) return false
      if (filter === "admins" && !user.isServerAdmin) return false
      if (filter === "over" && !overLimit(user)) return false
      if (!needle) return true
      return [user.name, user.login, user.email].some((field) => field?.toLowerCase().includes(needle))
    })
  const totalBytes = users.reduce((sum, user) => sum + user.storageBytes, 0)

  return (
    <div className="bg-card overflow-hidden rounded-xl border">
      <div className="flex flex-wrap items-center gap-3 border-b p-3">
        <div className="relative min-w-48 flex-1">
          <label htmlFor="users-search" className="sr-only">
            Search by name or email
          </label>
          <SearchIcon className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2" />
          <Input
            id="users-search"
            type="search"
            placeholder="Search by name or email"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            className="pl-8"
          />
        </div>
        <div role="group" aria-label="Filter users" className="bg-sunken inline-flex items-center gap-0.5 rounded-lg border p-0.5">
          {FILTERS.map((option) => (
            <button
              key={option.value}
              type="button"
              aria-pressed={option.value === filter}
              onClick={() => setFilter(option.value)}
              className={cn(
                "h-7 rounded-md px-2.5 text-xs font-medium whitespace-nowrap transition-colors outline-none",
                "focus-visible:ring-ring focus-visible:ring-2",
                option.value === filter ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>

      <div className="overflow-x-auto">
        <div className="min-w-[960px]">
          <div
            className={cn(
              COLUMNS,
              "text-muted-foreground border-b px-4 py-2.5 text-xs font-medium tracking-[0.04em] uppercase",
            )}
          >
            <span>User</span>
            <span>Sign-in</span>
            <span>Workspaces</span>
            <span>Storage</span>
            <span>Status</span>
            <span className="sr-only">Actions</span>
          </div>
          {shown.length === 0 ? (
            <p className="text-muted-foreground px-4 py-10 text-center text-sm">No users match.</p>
          ) : (
            <ul className="divide-y">
              {shown.map(({ user, tint }) => (
                <UserRow key={user.id} user={user} tint={tint} now={now} onChanged={onChanged} onReload={onReload} />
              ))}
            </ul>
          )}
        </div>
      </div>

      <p className="text-muted-foreground border-t px-4 py-2.5 text-[13px]">
        Showing {shown.length} of {users.length} {users.length === 1 ? "user" : "users"} · {formatBytes(totalBytes)} in
        all
      </p>
    </div>
  )
}

function UserRow({
  user,
  tint,
  now,
  onChanged,
  onReload,
}: {
  user: AdminUser
  tint: string
  now: number
  onChanged: (user: AdminUser) => void
  onReload: () => Promise<void>
}) {
  const [editing, setEditing] = React.useState(false)
  const [editingAccess, setEditingAccess] = React.useState(false)
  const [editingWorkspaces, setEditingWorkspaces] = React.useState(false)
  const [resetting, setResetting] = React.useState(false)
  const [deleting, setDeleting] = React.useState(false)
  const [suspending, setSuspending] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const display = user.name || user.login

  const patch = async (change: Parameters<typeof updateAdminUser>[1]) => {
    setBusy(true)
    setError(null)
    try {
      onChanged(await updateAdminUser(user.id, change))
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save.")
    } finally {
      setBusy(false)
    }
  }

  return (
    <li className={cn("hover:bg-muted/40 px-4 py-3.5 transition-colors", user.suspended && "bg-muted/30")}>
      <div className={COLUMNS}>
        <div className="flex min-w-0 items-center gap-3">
          <Avatar className="size-9">
            {user.avatarUrl && <AvatarImage src={user.avatarUrl} alt="" />}
            <AvatarFallback className={cn("text-xs font-medium", tint)}>{initials(display)}</AvatarFallback>
          </Avatar>
          <div className="grid min-w-0 leading-tight">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-sm font-medium">{display}</span>
              {user.isSelf && (
                <span className="bg-muted text-muted-foreground shrink-0 rounded-full px-1.5 py-px text-[11px] font-medium">
                  You
                </span>
              )}
              {user.isServerAdmin && (
                <span className="bg-accent-soft text-accent-strong inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-px text-[11px] font-medium">
                  <ShieldIcon className="size-3" />
                  Admin
                </span>
              )}
              {!user.isServerAdmin && isLimited(user.access) && (
                <span
                  className="bg-warning-soft text-warning inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-px text-[11px] font-medium"
                  title={accessSummary(user.access)}
                >
                  <LockKeyholeIcon className="size-3" />
                  Limited
                </span>
              )}
            </span>
            <span className="text-muted-foreground truncate text-[13px]">{user.email ?? `@${user.login}`}</span>
          </div>
        </div>

        <div className="grid leading-tight">
          <span className="text-sm">
            {[user.hasPassword && "Password", user.hasGithub && "GitHub"].filter(Boolean).join(" + ") || "None"}
          </span>
          <span className="text-muted-foreground text-xs">
            {user.lastSeenAt
              ? `Seen ${relativeTime(user.lastSeenAt, now)} · ${user.activeSessions} ${user.activeSessions === 1 ? "device" : "devices"}`
              : "Not signed in"}
          </span>
        </div>

        <div className="flex flex-col items-start gap-1">
          <label className="flex items-center gap-2 text-sm">
            <Switch
              checked={user.canCreateWorkspaces}
              disabled={busy}
              onCheckedChange={(checked) => void patch({ canCreateWorkspaces: checked })}
              aria-label={`${display} can create workspaces`}
            />
            <span className={user.canCreateWorkspaces ? "text-foreground" : "text-muted-foreground"}>
              {user.canCreateWorkspaces ? "Can create" : "Invited only"}
            </span>
          </label>
          <span className="text-muted-foreground text-xs">
            Owns {user.ownedWorkspaces} {user.ownedWorkspaces === 1 ? "workspace" : "workspaces"}
          </span>
        </div>

        <StorageMeter user={user} />

        <div>
          {user.suspended ? (
            <span className="bg-danger-soft text-danger inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium">
              <BanIcon className="size-3.5" />
              Suspended
            </span>
          ) : (
            <span className="bg-success-soft text-success inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium">
              <CheckIcon className="size-3.5" />
              Active
            </span>
          )}
        </div>

        <div className="flex justify-end">
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon"
                  className="text-muted-foreground size-9"
                  aria-label={`Actions for ${display}`}
                  disabled={busy}
                />
              }
            >
              {busy ? <Loader2Icon className="animate-spin" /> : <MoreHorizontalIcon />}
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
              <DropdownMenuItem onClick={() => setEditing(true)}>
                <PencilIcon className="text-muted-foreground" />
                Edit
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => setEditingAccess(true)}>
                <LockKeyholeIcon className="text-muted-foreground" />
                Access &amp; role
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => setEditingWorkspaces(true)}>
                <UsersRoundIcon className="text-muted-foreground" />
                Workspace access
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => setResetting(true)}>
                <KeyRoundIcon className="text-muted-foreground" />
                Reset password
              </DropdownMenuItem>
              {!user.isSelf && (
                <>
                  <DropdownMenuSeparator />
                  {user.suspended ? (
                    <DropdownMenuItem onClick={() => void patch({ suspended: false })}>
                      <RotateCcwIcon className="text-muted-foreground" />
                      Restore access
                    </DropdownMenuItem>
                  ) : (
                    <DropdownMenuItem onClick={() => setSuspending(true)}>
                      <BanIcon className="text-muted-foreground" />
                      Suspend
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuItem variant="destructive" onClick={() => setDeleting(true)}>
                    <Trash2Icon />
                    Delete
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      {error && <p className="text-destructive mt-2 pl-12 text-sm">{error}</p>}

      <UserFormDialog user={user} open={editing} onOpenChange={setEditing} onSaved={async (saved) => onChanged(saved)} />
      {editingWorkspaces && <UserWorkspaceDialog userId={user.id} display={display} close={() => setEditingWorkspaces(false)} />}
      <AccessDialog user={user} open={editingAccess} onOpenChange={setEditingAccess} onSaved={onChanged} />
      <ResetPasswordDialog user={user} open={resetting} onOpenChange={setResetting} onDone={onReload} />
      <ConfirmDialog
        open={suspending}
        onOpenChange={setSuspending}
        title={`Suspend ${display}?`}
        description="They are signed out on every device and cannot sign in until you restore them. Their workspaces and files stay."
        confirmLabel="Suspend"
        onConfirm={async () => {
          onChanged(await updateAdminUser(user.id, { suspended: true }))
        }}
      />
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={`Delete ${display}?`}
        description={
          <>
            Their account goes for good, with the {user.ownedWorkspaces}{" "}
            {user.ownedWorkspaces === 1 ? "workspace" : "workspaces"} they own and every project and file in them (
            {formatBytes(user.storageBytes)}). They leave everyone else&apos;s workspaces. Type their email to confirm.
          </>
        }
        typeToConfirm={user.email ?? user.login}
        onConfirm={async () => {
          await deleteAdminUser(user.id)
          await onReload()
        }}
      />
    </li>
  )
}

/** Used against the limit: a bar that turns amber past 80% and red at the limit. */
function StorageMeter({ user }: { user: AdminUser }) {
  const quota = user.storageQuotaBytes
  if (quota === null) {
    return (
      <div className="grid leading-tight">
        <span className="text-sm tabular-nums">{formatBytes(user.storageBytes)}</span>
        <span className="text-muted-foreground text-xs">No limit</span>
      </div>
    )
  }
  const ratio = quota > 0 ? user.storageBytes / quota : 1
  const tone = ratio >= 1 ? "danger" : ratio >= 0.8 ? "warning" : "ok"
  return (
    <div className="grid gap-1 leading-tight">
      <span className="text-sm tabular-nums">
        {formatBytes(user.storageBytes)}{" "}
        <span className="text-muted-foreground text-xs">of {formatBytes(quota)}</span>
      </span>
      <div
        className="bg-muted h-1.5 w-full overflow-hidden rounded-full"
        role="meter"
        aria-valuemin={0}
        aria-valuemax={quota}
        aria-valuenow={Math.min(user.storageBytes, quota)}
        aria-label={`Storage used by ${user.name || user.login}`}
      >
        <div
          className={cn(
            "h-full rounded-full",
            tone === "danger" ? "bg-danger" : tone === "warning" ? "bg-warning" : "bg-ucch-active",
          )}
          style={{ width: `${Math.min(100, Math.max(2, ratio * 100))}%` }}
        />
      </div>
      {tone === "danger" && <span className="text-danger text-xs">Over limit: new work is blocked</span>}
    </div>
  )
}

/** Add a user (no `user`) or edit one. */
function UserFormDialog({
  user,
  open,
  onOpenChange,
  onSaved,
}: {
  user?: AdminUser
  open: boolean
  onOpenChange: (open: boolean) => void
  onSaved: (user: AdminUser) => Promise<void>
}) {
  const editing = Boolean(user)
  const [name, setName] = React.useState("")
  const [email, setEmail] = React.useState("")
  const [password, setPassword] = React.useState("")
  const [canCreate, setCanCreate] = React.useState(true)
  const [quota, setQuota] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  // Fresh from the row each time it opens.
  React.useEffect(() => {
    if (!open) return
    setName(user?.name ?? "")
    setEmail(user?.email ?? "")
    setPassword(user ? "" : generatePassword())
    setCanCreate(user?.canCreateWorkspaces ?? true)
    setQuota(quotaToGb(user?.storageQuotaBytes ?? null))
    setError(null)
    setBusy(false)
  }, [open, user])

  const quotaBytes = gbToQuota(quota)
  const invalid =
    !email.trim() || Number.isNaN(quotaBytes) || (!editing && password.length < PASSWORD_MIN)

  const submit = async () => {
    setBusy(true)
    setError(null)
    try {
      const saved = user
        ? await updateAdminUser(user.id, {
            name: name.trim() || null,
            ...(email.trim().toLowerCase() !== (user.email ?? "") ? { email: email.trim() } : {}),
            canCreateWorkspaces: canCreate,
            storageQuotaBytes: quotaBytes,
          })
        : await createAdminUser({
            email: email.trim(),
            password,
            name: name.trim() || undefined,
            canCreateWorkspaces: canCreate,
            storageQuotaBytes: quotaBytes,
          })
      await onSaved(saved)
      onOpenChange(false)
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save.")
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <form
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault()
            if (!invalid) void submit()
          }}
        >
          <DialogHeader>
            <DialogTitle>{editing ? `Edit ${user!.name || user!.login}` : "Add a user"}</DialogTitle>
            <DialogDescription>
              {editing
                ? "Changes apply at once. A new email address is what they sign in with from now on."
                : "They sign in with this email and password. Send the password to them yourself; they can change it under Account."}
            </DialogDescription>
          </DialogHeader>

          <div className="grid gap-1.5">
            <Label htmlFor="user-name">Name</Label>
            <Input id="user-name" value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="user-email">Email</Label>
            <Input
              id="user-email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              required
            />
          </div>
          {!editing && <PasswordField id="user-password" value={password} onChange={setPassword} />}
          <div className="grid gap-1.5">
            <Label htmlFor="user-quota">Storage limit (GB)</Label>
            <Input
              id="user-quota"
              inputMode="decimal"
              placeholder="No limit"
              value={quota}
              onChange={(e) => setQuota(e.target.value)}
              aria-invalid={Number.isNaN(quotaBytes) || undefined}
            />
            <span className={cn("text-xs", Number.isNaN(quotaBytes) ? "text-destructive" : "text-muted-foreground")}>
              {Number.isNaN(quotaBytes)
                ? "A number of gigabytes, like 5 or 0.5."
                : "Across every workspace they own. Leave blank for no limit."}
            </span>
          </div>
          <label className="flex items-center justify-between gap-4 text-sm">
            <span className="grid leading-tight">
              <span className="font-medium">Can create workspaces</span>
              <span className="text-muted-foreground text-xs">Off: they work only in workspaces shared with them.</span>
            </span>
            <Switch checked={canCreate} onCheckedChange={setCanCreate} />
          </label>

          {error && <p className="text-destructive text-sm">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || invalid}>
              {busy && <Loader2Icon className="animate-spin" />}
              {editing ? "Save" : "Add user"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/** A password box with Generate and Copy: the admin hands it on themselves. */
function PasswordField({ id, value, onChange }: { id: string; value: string; onChange: (value: string) => void }) {
  const [copied, setCopied] = React.useState(false)
  const short = value.length > 0 && value.length < PASSWORD_MIN
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>Password</Label>
      <div className="flex gap-2">
        <Input
          id={id}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          autoComplete="new-password"
          spellCheck={false}
          className="font-mono"
          aria-invalid={short || undefined}
        />
        <Button type="button" variant="outline" size="icon-lg" aria-label="Generate a password" title="Generate" onClick={() => onChange(generatePassword())}>
          <WandSparklesIcon />
        </Button>
        <Button
          type="button"
          variant="outline"
          size="icon-lg"
          aria-label="Copy the password"
          title="Copy"
          disabled={!value}
          onClick={() =>
            void navigator.clipboard.writeText(value).then(() => {
              setCopied(true)
              setTimeout(() => setCopied(false), 2000)
            })
          }
        >
          {copied ? <CheckIcon /> : <CopyIcon />}
        </Button>
      </div>
      <span className={cn("text-xs", short ? "text-destructive" : "text-muted-foreground")}>
        At least {PASSWORD_MIN} characters.
      </span>
    </div>
  )
}

function ResetPasswordDialog({
  user,
  open,
  onOpenChange,
  onDone,
}: {
  user: AdminUser
  open: boolean
  onOpenChange: (open: boolean) => void
  onDone: () => Promise<void>
}) {
  const [password, setPassword] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [done, setDone] = React.useState(false)
  const display = user.name || user.login

  React.useEffect(() => {
    if (!open) return
    setPassword(generatePassword())
    setBusy(false)
    setError(null)
    setDone(false)
  }, [open])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <form
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault()
            if (done) {
              onOpenChange(false)
              return
            }
            setBusy(true)
            setError(null)
            void resetAdminUserPassword(user.id, password)
              .then(async () => {
                setDone(true)
                await onDone()
              })
              .catch((e: unknown) => setError(e instanceof Error ? e.message : "Could not reset the password."))
              .finally(() => setBusy(false))
          }}
        >
          <DialogHeader>
            <DialogTitle>Reset {display}&apos;s password</DialogTitle>
            <DialogDescription>
              {user.hasPassword
                ? "The old password stops working and they are signed out everywhere."
                : "They sign in with GitHub today; this adds a password as well. They are signed out everywhere."}
            </DialogDescription>
          </DialogHeader>
          <PasswordField id={`reset-${user.id}`} value={password} onChange={setPassword} />
          {done && (
            <p className="text-ucch-active flex items-center gap-1.5 text-sm">
              <CheckIcon className="size-4" />
              Password set. Copy it and send it to {user.email ?? display}.
            </p>
          )}
          {error && <p className="text-destructive text-sm">{error}</p>}
          <DialogFooter>
            {!done && (
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
            )}
            <Button type="submit" disabled={busy || (!done && password.length < PASSWORD_MIN)}>
              {busy && <Loader2Icon className="animate-spin" />}
              {done ? "Done" : "Set password"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

const AREA_COPY: Record<AccountArea, { title: string; detail: string }> = {
  terminal: { title: "Terminal", detail: "SSH servers and their credentials: shells, files and the agent on them." },
  database: { title: "Database connections", detail: "Saved MySQL and PostgreSQL servers and what is in them." },
  knowledge: { title: "Knowledge base", detail: "Shared notes and document bases, for them and the agents they run." },
  resources: { title: "Resource files", detail: "The workspace's file stores, local and S3." },
}

const LEVEL_OPTIONS: readonly { value: AccountAreaLevel; label: string }[] = [
  { value: "none", label: "None" },
  { value: "view", label: "View" },
  { value: "full", label: "Full" },
]

const LEVEL_NAMES: Record<AccountAreaLevel, string> = { none: "no access", view: "view only", full: "full" }

/** Whether anything was taken away from an account. */
function isLimited(access: AccountAccess): boolean {
  return !access.chat || ACCOUNT_AREAS.some((area) => access[area] !== "full")
}

/** "Terminal: no access · Chat: off", for the Limited chip's tooltip. */
function accessSummary(access: AccountAccess): string {
  const parts = ACCOUNT_AREAS.filter((area) => access[area] !== "full").map(
    (area) => `${AREA_COPY[area].title}: ${LEVEL_NAMES[access[area]]}`,
  )
  if (!access.chat) parts.push("Chat: off")
  return parts.join(" · ")
}

/**
 * What one account may reach, across every workspace it is in: an admin of
 * the server, or a set of caps over its workspace roles. A cap never grants:
 * Full leaves it to their role in each workspace.
 */
function AccessDialog({
  user,
  open,
  onOpenChange,
  onSaved,
}: {
  user: AdminUser
  open: boolean
  onOpenChange: (open: boolean) => void
  onSaved: (user: AdminUser) => void
}) {
  const [admin, setAdmin] = React.useState(user.isServerAdmin)
  const [access, setAccess] = React.useState<AccountAccess>(user.access)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const display = user.name || user.login
  // Your own role, and one `SERVER_ADMIN_EMAILS` names, are not this page's to take away.
  const adminLocked = user.isSelf || user.adminByConfig

  React.useEffect(() => {
    if (!open) return
    setAdmin(user.isServerAdmin)
    setAccess(user.access)
    setError(null)
    setBusy(false)
  }, [open, user])

  const submit = async () => {
    setBusy(true)
    setError(null)
    try {
      onSaved(
        await updateAdminUser(user.id, {
          access,
          ...(admin !== user.isServerAdmin ? { isServerAdmin: admin } : {}),
        }),
      )
      onOpenChange(false)
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save.")
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <form
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault()
            void submit()
          }}
        >
          <DialogHeader>
            <DialogTitle>Access for {display}</DialogTitle>
            <DialogDescription>
              Applies in every workspace they are in, on top of their role there: Full leaves it to the role, View
              lets them look but not change, None hides it.
            </DialogDescription>
          </DialogHeader>

          <label className="flex items-center justify-between gap-4 text-sm">
            <span className="grid leading-tight">
              <span className="font-medium">Server admin</span>
              <span className="text-muted-foreground text-xs">
                {user.adminByConfig
                  ? "Named in SERVER_ADMIN_EMAILS, so always an admin."
                  : user.isSelf
                    ? "You cannot take away your own admin role."
                    : "Sees Admin and workspace settings, and reaches everything."}
              </span>
            </span>
            <Switch checked={admin} disabled={adminLocked} onCheckedChange={setAdmin} aria-label="Server admin" />
          </label>

          <div className="grid gap-3 border-t pt-4" aria-disabled={admin || undefined}>
            {ACCOUNT_AREAS.map((area) => (
              <div key={area} className="flex items-center justify-between gap-4">
                <span className="grid min-w-0 leading-tight">
                  <span id={`access-${area}`} className="text-sm font-medium">
                    {AREA_COPY[area].title}
                  </span>
                  <span className="text-muted-foreground text-xs">{AREA_COPY[area].detail}</span>
                </span>
                <Segmented
                  size="sm"
                  options={LEVEL_OPTIONS}
                  value={admin ? "full" : access[area]}
                  disabled={admin}
                  onChange={(level) => setAccess((current) => ({ ...current, [area]: level }))}
                  aria-labelledby={`access-${area}`}
                  className="shrink-0"
                />
              </div>
            ))}
            <label className="flex items-center justify-between gap-4">
              <span className="grid leading-tight">
                <span className="text-sm font-medium">Chat</span>
                <span className="text-muted-foreground text-xs">
                  Start new sessions and send messages in them. Off: they can read sessions but not write in or start
                  any.
                </span>
              </span>
              <Switch
                checked={admin || access.chat}
                disabled={admin}
                onCheckedChange={(chat) => setAccess((current) => ({ ...current, chat }))}
                aria-label="Chat: start sessions and send messages"
              />
            </label>
            {admin && <p className="text-muted-foreground text-xs">An admin reaches everything; these apply if the role is taken away.</p>}
          </div>

          {error && <p className="text-destructive text-sm">{error}</p>}
          <DialogFooter className="sm:justify-between">
            <Button
              type="button"
              variant="ghost"
              disabled={admin}
              onClick={() => setAccess(FULL_ACCOUNT_ACCESS)}
            >
              Reset to full
            </Button>
            <div className="flex gap-2">
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={busy}>
                {busy && <Loader2Icon className="animate-spin" />}
                Save
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
