"use client"

import * as React from "react"
import { useRouter } from "next/navigation"
import {
  CheckIcon,
  CopyIcon,
  Loader2Icon,
  LogOutIcon,
  MailIcon,
  SearchIcon,
  ShieldIcon,
  TrashIcon,
  UserPlusIcon,
  UsersRoundIcon,
} from "lucide-react"
import { canAssignRole, canManageMember, ROLE_PERMISSIONS } from "@ucch/protocol/plain"
import type { AssignableRole, Membership, WorkspaceRole } from "@ucch/protocol"

import { ConfirmDialog } from "@/components/confirm-dialog"
import { ListRowsSkeleton } from "@/components/page-skeletons"
import { Outcome, useOutcome } from "@/components/settings-outcome"
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { NativeSelect } from "@/components/ui/native-select"
import type { Workspace } from "@/lib/session"
import {
  addMember,
  joinUrl,
  listInvites,
  listMembers,
  removeMember,
  revokeInvite,
  updateMember,
  type WorkspaceInvite,
  type WorkspaceMember,
} from "@/lib/workspace-api"
import { useTransitionRouter } from "@/lib/view-transitions"
import { useCachedState } from "@/lib/queries/cached-state"
import { cn } from "@/lib/utils"
import { qk } from "@/lib/query-keys"
import { SettingsSection } from "@/components/layout/settings-section"
import { WorkspaceInviteLinks } from "@/components/workspace-invite-links"

export const ROLE_LABELS: Record<WorkspaceRole, string> = {
  owner: "Owner",
  admin: "Admin",
  member: "Member",
  viewer: "Viewer",
}

export const ROLE_BLURBS: Record<WorkspaceRole, string> = {
  owner: "Everything, including deleting the workspace.",
  admin: "Manages members, sharing and the harness subscription.",
  member: "Creates projects and sessions, and works with the agent.",
  viewer: "Reads projects and conversations; changes nothing.",
}

const ASSIGNABLE: AssignableRole[] = ["admin", "member", "viewer"]

/**
 * Who is in the workspace, as what, and the two things a member can be
 * allowed or refused on top of their role: creating projects and starting
 * sessions.
 */
export function WorkspaceMembersSettings({
  workspace,
  currentUserId,
}: {
  workspace: Workspace
  currentUserId: string
}) {
  // Cached, and refreshed live when anyone changes the membership (R2/R3).
  const [members, setMembers, load, loadState] = useCachedState<WorkspaceMember[]>(
    qk.members.list(workspace.id),
    () => listMembers(workspace.id),
    { persist: true },
  )
  const loadError = loadState.error ? loadState.error.message : null

  const actor: Membership = {
    role: workspace.role,
    // Overrides only narrow project and session creation, never management.
    canCreateProject: null,
    canCreateSession: null,
  }
  const manages = workspace.permissions.includes("members.manage")

  // Invites made by adding someone by email who has no account yet.
  const [pending, setPending] = React.useState<WorkspaceInvite[] | null>(null)
  const loadPending = React.useCallback(async () => {
    if (!manages) return
    try {
      setPending((await listInvites(workspace.id)).filter((invite) => invite.email !== null))
    } catch {
      setPending([])
    }
  }, [manages, workspace.id])
  React.useEffect(() => {
    void loadPending()
  }, [loadPending])

  return (
    <div className="flex flex-col gap-4">
      {manages && (
        <AddMember
          workspaceId={workspace.id}
          actor={actor}
          onAdded={async () => {
            await Promise.all([load(), loadPending()])
          }}
        />
      )}

      {/* Joining by link rather than by name: the other way in. */}
      {manages && <WorkspaceInviteLinks workspace={workspace} />}

      {manages && pending && pending.length > 0 && (
        <SettingsSection
          icon={MailIcon}
          title="Invited"
          description={
            <>
              Waiting to join. Send each person their link: they enter their email address and, the first
              time, set a password.
            </>
          }
          bare
        >
          <ul className="mt-4 flex flex-col divide-y">
            {pending.map((invite) => (
              <PendingInviteRow key={invite.id} workspaceId={workspace.id} invite={invite} onRevoked={loadPending} />
            ))}
          </ul>
        </SettingsSection>
      )}

      <SettingsSection icon={UsersRoundIcon} title={<>Members of {workspace.name}</>} description={<>Each person has a role. Project and session creation can also be allowed or refused per
          person, whatever their role says.</>} plain>

        {loadError && <p className="text-destructive text-sm">{loadError}</p>}
        {!members && !loadError && (
          <ListRowsSkeleton rows={3} className="bg-card flex flex-col gap-2 rounded-xl border p-4" />
        )}
        {members && (
          <MembersTable
            workspace={workspace}
            members={members}
            actor={actor}
            currentUserId={currentUserId}
            onChanged={load}
          />
        )}
      </SettingsSection>

      <section className="bg-card rounded-lg border p-4">
        <h2 className="text-sm font-medium">Roles</h2>
        <dl className="mt-3 grid gap-2 text-sm sm:grid-cols-[8rem_1fr]">
          {(Object.keys(ROLE_LABELS) as WorkspaceRole[]).map((role) => (
            <React.Fragment key={role}>
              <dt className="font-medium">{ROLE_LABELS[role]}</dt>
              <dd className="text-muted-foreground">
                {ROLE_BLURBS[role]}{" "}
                <span className="text-xs">({ROLE_PERMISSIONS[role].length} permissions)</span>
              </dd>
            </React.Fragment>
          ))}
        </dl>
      </section>
    </div>
  )
}

function AddMember({
  workspaceId,
  actor,
  onAdded,
}: {
  workspaceId: string
  actor: Membership
  onAdded: () => Promise<void>
}) {
  const [identifier, setIdentifier] = React.useState("")
  const [role, setRole] = React.useState<AssignableRole>("member")
  const { busy, error, done, run } = useOutcome()
  const [invited, setInvited] = React.useState<{ email: string; url: string } | null>(null)

  return (
    <SettingsSection icon={UserPlusIcon} title="Add a member" description={<>By username or email. An address with no account here gets a join link: they open it,
        enter their email and set a password.</>} bare>
      <form
        className="mt-4 flex max-w-xl flex-col gap-3 sm:flex-row sm:items-end"
        onSubmit={(e) => {
          e.preventDefault()
          void run(async () => {
            const result = await addMember(workspaceId, identifier.trim(), role)
            setIdentifier("")
            await onAdded()
            if ("invited" in result) {
              setInvited({ email: result.invited.invite.email ?? "", url: joinUrl(result.invited.token) })
              return "Invited. Send them the link below."
            }
            setInvited(null)
            return "Added."
          })
        }}
      >
        <div className="grid flex-1 gap-1.5">
          <Label htmlFor="member-identifier">Username or email</Label>
          <Input
            id="member-identifier"
            value={identifier}
            onChange={(e) => setIdentifier(e.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
        </div>
        <div className="grid gap-1.5 sm:w-36">
          <Label htmlFor="member-role">Role</Label>
          <NativeSelect id="member-role" value={role} onChange={(v) => setRole(v as AssignableRole)}>
            {ASSIGNABLE.filter((r) => canAssignRole(actor, r)).map((r) => (
              <option key={r} value={r}>
                {ROLE_LABELS[r]}
              </option>
            ))}
          </NativeSelect>
        </div>
        <Button type="submit" disabled={busy || !identifier.trim()}>
          {busy && <Loader2Icon className="animate-spin" />}
          Add
        </Button>
      </form>
      <Outcome error={error} done={done} />
      {invited && (
        <div className="mt-3 grid max-w-xl gap-1.5">
          <Label htmlFor="member-invite-link">Join link for {invited.email}</Label>
          <LinkCopy id="member-invite-link" url={invited.url} />
        </div>
      )}
    </SettingsSection>
  )
}

function LinkCopy({ url, id }: { url: string; id?: string }) {
  const [copied, setCopied] = React.useState(false)
  return (
    <div className="flex gap-2">
      <Input id={id} readOnly value={url} className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
      <Button
        type="button"
        variant="outline"
        onClick={() => {
          void navigator.clipboard.writeText(url).then(() => {
            setCopied(true)
            setTimeout(() => setCopied(false), 2000)
          })
        }}
      >
        {copied ? <CheckIcon /> : <CopyIcon />}
        {copied ? "Copied" : "Copy"}
      </Button>
    </div>
  )
}

function PendingInviteRow({
  workspaceId,
  invite,
  onRevoked,
}: {
  workspaceId: string
  invite: WorkspaceInvite
  onRevoked: () => Promise<void>
}) {
  const { busy, error, run } = useOutcome()
  const [copied, setCopied] = React.useState(false)
  return (
    <li className="flex items-center gap-3 py-2 text-sm first:pt-0 last:pb-0">
      <div className="grid min-w-0 flex-1 leading-tight">
        <span className="truncate">{invite.email}</span>
        <span className="text-muted-foreground text-xs">
          {ROLE_LABELS[invite.role]} · expires {new Date(invite.expiresAt).toLocaleDateString()}
        </span>
        {error && <span className="text-destructive text-xs">{error}</span>}
      </div>
      {invite.token && (
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            void navigator.clipboard.writeText(joinUrl(invite.token!)).then(() => {
              setCopied(true)
              setTimeout(() => setCopied(false), 2000)
            })
          }}
        >
          {copied ? <CheckIcon /> : <CopyIcon />}
          {copied ? "Copied" : "Copy link"}
        </Button>
      )}
      <Button
        variant="outline"
        size="sm"
        disabled={busy}
        onClick={() =>
          void run(async () => {
            await revokeInvite(workspaceId, invite.id)
            await onRevoked()
            return "Revoked."
          })
        }
      >
        {busy ? <Loader2Icon className="animate-spin" /> : <TrashIcon />}
        Revoke
      </Button>
    </li>
  )
}

type RoleFilter = "all" | AssignableRole

const ROLE_FILTERS: { value: RoleFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "admin", label: "Admin" },
  { value: "member", label: "Member" },
  { value: "viewer", label: "Viewer" },
]

/** Member · Role · Create projects · Create sessions · Actions. */
const COLUMNS = "grid grid-cols-[minmax(0,1.5fr)_150px_230px_230px_44px] items-center gap-4"

/** Indigo, green, orange, by the member's place in the list. */
const AVATAR_TINTS = [
  "bg-accent-soft text-accent-strong",
  "bg-success-soft text-success",
  "bg-warning-soft text-warning",
]

/** Up to two letters: the first of the first two words, or of the login. */
function initials(display: string): string {
  const words = display.trim().split(/[\s._-]+/).filter(Boolean)
  return words
    .slice(0, 2)
    .map((word) => word[0]!)
    .join("")
    .toUpperCase()
}

/**
 * Everyone in the workspace, searchable by name or email and narrowed by
 * role, with each person's role and their two creation overrides.
 */
function MembersTable({
  workspace,
  members,
  actor,
  currentUserId,
  onChanged,
}: {
  workspace: Workspace
  members: WorkspaceMember[]
  actor: Membership
  currentUserId: string
  onChanged: () => Promise<void>
}) {
  const [query, setQuery] = React.useState("")
  const [role, setRole] = React.useState<RoleFilter>("all")

  const needle = query.trim().toLowerCase()
  const shown = members
    .map((member, index) => ({ member, tint: AVATAR_TINTS[index % AVATAR_TINTS.length]! }))
    .filter(({ member }) => {
      if (role !== "all" && member.role !== role) return false
      if (!needle) return true
      return [member.name, member.login, member.email].some((field) => field?.toLowerCase().includes(needle))
    })

  return (
    <div className="bg-card overflow-hidden rounded-xl border">
      <div className="flex flex-wrap items-center gap-3 border-b p-3">
        <div className="relative min-w-48 flex-1">
          <label htmlFor="members-search" className="sr-only">
            Search by name or email
          </label>
          <SearchIcon className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2" />
          <Input
            id="members-search"
            type="search"
            placeholder="Search by name or email"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            className="pl-8"
          />
        </div>
        <SegmentGroup
          label="Filter by role"
          options={ROLE_FILTERS}
          value={role}
          onChange={setRole}
        />
      </div>

      <div className="overflow-x-auto">
        <div className="min-w-[880px]">
          <div
            className={cn(
              COLUMNS,
              "text-muted-foreground border-b px-4 py-2.5 text-xs font-medium tracking-[0.04em] uppercase",
            )}
          >
            <span>Member</span>
            <span>Role</span>
            <span>Create projects</span>
            <span>Create sessions</span>
            <span className="sr-only">Actions</span>
          </div>
          {shown.length === 0 ? (
            <p className="text-muted-foreground px-4 py-10 text-center text-sm">No members match your search.</p>
          ) : (
            <ul className="divide-y">
              {shown.map(({ member, tint }) => (
                <MemberRow
                  key={member.userId}
                  workspace={workspace}
                  member={member}
                  actor={actor}
                  tint={tint}
                  self={member.userId === currentUserId}
                  onChanged={onChanged}
                />
              ))}
            </ul>
          )}
        </div>
      </div>

      <p className="text-muted-foreground border-t px-4 py-2.5 text-[13px]">
        Showing {shown.length} of {members.length} {members.length === 1 ? "member" : "members"}
      </p>
    </div>
  )
}

/**
 * A row of buttons where one is chosen: real buttons in a labelled group,
 * the chosen one raised and marked `aria-pressed`.
 */
function SegmentGroup<T extends string>({
  label,
  options,
  value,
  onChange,
  disabled,
  activeClass,
}: {
  label: string
  options: readonly { value: T; label: string }[]
  value: T
  onChange: (value: T) => void
  disabled?: boolean
  /** The chosen segment's text colour, per value; the foreground otherwise. */
  activeClass?: (value: T) => string
}) {
  return (
    <div role="group" aria-label={label} className="bg-sunken inline-flex items-center gap-0.5 rounded-lg border p-0.5">
      {options.map((option) => {
        const active = option.value === value
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            disabled={disabled}
            onClick={() => onChange(option.value)}
            className={cn(
              "h-7 rounded-md px-2.5 text-xs font-medium whitespace-nowrap transition-colors outline-none",
              "focus-visible:ring-ring focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-50",
              active
                ? cn("bg-muted", activeClass?.(option.value) ?? "text-foreground")
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}

function MemberRow({
  workspace,
  member,
  actor,
  tint,
  self,
  onChanged,
}: {
  workspace: Workspace
  member: WorkspaceMember
  actor: Membership
  tint: string
  self: boolean
  onChanged: () => Promise<void>
}) {
  const router = useRouter()
  const transitionRouter = useTransitionRouter()
  const { busy, error, run } = useOutcome()
  const [confirming, setConfirming] = React.useState(false)
  const owner = member.role === "owner"
  const editable = !self && canManageMember(actor, member)
  const display = member.name || member.login

  const patch = (change: Parameters<typeof updateMember>[2]) =>
    void run(async () => {
      await updateMember(workspace.id, member.userId, change)
      await onChanged()
      return "Saved."
    })

  return (
    <li className="hover:bg-muted/40 px-4 py-3.5 transition-colors">
      <div className={COLUMNS}>
        <div className="flex min-w-0 items-center gap-3">
          <Avatar className="size-9">
            {member.avatarUrl && <AvatarImage src={member.avatarUrl} alt="" />}
            <AvatarFallback className={cn("text-xs font-medium", tint)}>{initials(display)}</AvatarFallback>
          </Avatar>
          <div className="grid min-w-0 leading-tight">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-sm font-medium">{display}</span>
              {self && (
                <span className="bg-muted text-muted-foreground shrink-0 rounded-full px-1.5 py-px text-[11px] font-medium">
                  You
                </span>
              )}
            </span>
            <span className="text-muted-foreground truncate text-[13px]">{member.email ?? `@${member.login}`}</span>
          </div>
        </div>

        <div>
          {owner ? (
            <span className="bg-accent-soft text-accent-strong inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium">
              <ShieldIcon className="size-3.5" />
              Owner
            </span>
          ) : (
            <>
              <label htmlFor={`role-${member.userId}`} className="sr-only">
                Role of {display}
              </label>
              <NativeSelect
                id={`role-${member.userId}`}
                value={member.role}
                disabled={!editable || busy}
                onChange={(v) => patch({ role: v as AssignableRole })}
              >
                {ASSIGNABLE.filter((r) => r === member.role || canAssignRole(actor, r)).map((r) => (
                  <option key={r} value={r}>
                    {ROLE_LABELS[r]}
                  </option>
                ))}
              </NativeSelect>
            </>
          )}
        </div>

        <Override
          label={`Create projects for ${display}`}
          owner={owner}
          role={member.role}
          value={member.canCreateProject}
          roleDefault={ROLE_PERMISSIONS[member.role].includes("project.create")}
          disabled={!editable || busy}
          onChange={(v) => patch({ canCreateProject: v })}
        />
        <Override
          label={`Create sessions for ${display}`}
          owner={owner}
          role={member.role}
          value={member.canCreateSession}
          roleDefault={ROLE_PERMISSIONS[member.role].includes("session.create")}
          disabled={!editable || busy}
          onChange={(v) => patch({ canCreateSession: v })}
        />

        <div className="flex justify-end">
          {editable && (
            <Button
              variant="ghost"
              size="icon"
              className="text-muted-foreground hover:bg-muted hover:text-danger size-9"
              aria-label={`Remove ${display}`}
              onClick={() => setConfirming(true)}
            >
              <TrashIcon />
            </Button>
          )}
          {self && !owner && (
            <Button
              variant="ghost"
              size="icon"
              className="text-muted-foreground hover:bg-muted hover:text-danger size-9"
              aria-label={`Leave ${workspace.name}`}
              title={`Leave ${workspace.name}`}
              onClick={() => setConfirming(true)}
            >
              <LogOutIcon />
            </Button>
          )}
        </div>
      </div>
      {error && <p className="text-destructive mt-2 pl-12 text-sm">{error}</p>}

      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={self ? `Leave ${workspace.name}?` : `Remove ${display}?`}
        description={
          self
            ? "You will lose access to its projects until someone adds you again."
            : "They lose access to every project in this workspace. Their sessions stay."
        }
        confirmLabel={self ? "Leave" : "Remove"}
        onConfirm={async () => {
          await removeMember(workspace.id, member.userId)
          if (self) {
            // Nothing here is yours to see any more: back to the workspace
            // list, which no longer has it.
            transitionRouter.push("/")
            router.refresh()
            return
          }
          await onChanged()
        }}
      />
    </li>
  )
}

type OverrideChoice = "default" | "allow" | "block"

const OVERRIDE_OPTIONS: { value: OverrideChoice; label: string }[] = [
  { value: "default", label: "Role default" },
  { value: "allow", label: "Allow" },
  { value: "block", label: "Block" },
]

/** Role default / Allow / Block, stored as null / true / false. */
function toChoice(value: boolean | null): OverrideChoice {
  return value === null ? "default" : value ? "allow" : "block"
}

function fromChoice(choice: OverrideChoice): boolean | null {
  return choice === "default" ? null : choice === "allow"
}

/** One creation permission: the three-way switch, and what applies under it. */
function Override({
  label,
  owner,
  role,
  value,
  roleDefault,
  disabled,
  onChange,
}: {
  label: string
  owner: boolean
  role: WorkspaceRole
  value: boolean | null
  roleDefault: boolean
  disabled: boolean
  onChange: (value: boolean | null) => void
}) {
  // The owner's overrides are ignored: they can never be locked out.
  if (owner) return <span className="text-muted-foreground text-sm">Always allowed</span>

  const choice = toChoice(value)
  return (
    <div className="flex flex-col items-start gap-1">
      <SegmentGroup
        label={label}
        options={OVERRIDE_OPTIONS}
        value={choice}
        onChange={(next) => onChange(fromChoice(next))}
        disabled={disabled}
        activeClass={(v) => (v === "allow" ? "text-success" : v === "block" ? "text-danger" : "text-foreground")}
      />
      <span
        className={cn(
          "text-xs",
          choice === "allow" ? "text-success" : choice === "block" ? "text-danger" : "text-muted-foreground",
        )}
      >
        {choice === "allow"
          ? "Override: always allowed"
          : choice === "block"
            ? "Override: blocked"
            : `Inherits ${roleDefault ? "allowed" : "blocked"} from ${ROLE_LABELS[role]}`}
      </span>
    </div>
  )
}
