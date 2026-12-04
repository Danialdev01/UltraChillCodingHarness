"use client"

import { useEffect, useId, useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import {
  createRegistrationLink,
  listAdminUserWorkspaces,
  saveAdminUserWorkspace,
  type AdminUserWorkspace,
  type EditableWorkspaceMembership,
} from "@/lib/admin-users-api"

export function RegistrationLinkDialog({ close }: { close: () => void }) {
  const [link, setLink] = useState("")
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")

  return (
    <Dialog open onOpenChange={(open) => { if (!open) close() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Create registration link</DialogTitle>
          <DialogDescription>
            The recipient can choose a username and password for this email address. The link works once and expires after 24 hours.
            Once they register, assign workspace access from their user row.
          </DialogDescription>
        </DialogHeader>
        {link ? (
          <div className="grid gap-2">
            <label htmlFor="registration-link" className="text-sm font-medium">Registration link</label>
            <Input id="registration-link" value={link} readOnly onFocus={(event) => event.currentTarget.select()} />
            <DialogFooter>
              <Button onClick={async () => {
                setError("")
                try {
                  await navigator.clipboard.writeText(link)
                  setCopied(true)
                } catch {
                  setError("Select the link and copy it manually.")
                }
              }}>{copied ? "Copied" : "Copy link"}</Button>
            </DialogFooter>
          </div>
        ) : (
          <form className="grid gap-3" onSubmit={async (event) => {
            event.preventDefault()
            const email = String(new FormData(event.currentTarget).get("email"))
            setBusy(true)
            setError("")
            try {
              const { token } = await createRegistrationLink(email)
              setLink(`${window.location.origin}/register#${token}`)
            } catch (error) {
              setError(error instanceof Error ? error.message : "Could not create the link.")
            } finally {
              setBusy(false)
            }
          }}>
            <label className="grid gap-2 text-sm font-medium">
              Email address
              <Input name="email" type="email" required maxLength={320} disabled={busy} />
            </label>
            <DialogFooter><Button type="submit" disabled={busy}>Create link</Button></DialogFooter>
          </form>
        )}
        {error && <p role="alert" className="text-destructive text-sm">{error}</p>}
      </DialogContent>
    </Dialog>
  )
}

function PermissionSelect({ label, value, onChange, disabled }: {
  label: string
  value: boolean | null
  onChange: (value: boolean | null) => void
  disabled: boolean
}) {
  const id = useId()
  return (
    <label className="grid gap-2 text-sm font-medium">
      {label}
      <NativeSelect id={id} value={value === null ? "default" : String(value)} disabled={disabled}
        onChange={(choice) => onChange(choice === "default" ? null : choice === "true")}>
        <option value="default">Use role default</option>
        <option value="true">Allow</option>
        <option value="false">Deny</option>
      </NativeSelect>
    </label>
  )
}

export function UserWorkspaceDialog({ userId, display, close }: { userId: string; display: string; close: () => void }) {
  const [workspaces, setWorkspaces] = useState<AdminUserWorkspace[]>([])
  const [workspaceId, setWorkspaceId] = useState("")
  const [role, setRole] = useState<EditableWorkspaceMembership["role"] | "owner" | "none">("none")
  const [canCreateProject, setCanCreateProject] = useState<boolean | null>(null)
  const [canCreateSession, setCanCreateSession] = useState<boolean | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    let stopped = false
    void listAdminUserWorkspaces(userId).then((rows) => {
      if (!stopped) setWorkspaces(rows)
    }).catch((error: unknown) => {
      if (!stopped) setError(error instanceof Error ? error.message : "Could not load workspaces.")
    }).finally(() => {
      if (!stopped) setLoading(false)
    })
    return () => { stopped = true }
  }, [userId])

  return (
    <Dialog open onOpenChange={(open) => { if (!open) close() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Workspace access for {display}</DialogTitle>
          <DialogDescription>Assign a role and set project and session creation permissions for each workspace.</DialogDescription>
        </DialogHeader>
        <form className="grid gap-4" onChange={() => setSaved(false)} onSubmit={async (event) => {
          event.preventDefault()
          if (!workspaceId || role === "owner") return
          const membership = role === "none" ? null : { role, canCreateProject, canCreateSession }
          setBusy(true)
          setSaved(false)
          setError("")
          try {
            await saveAdminUserWorkspace(userId, workspaceId, membership)
            setWorkspaces((rows) => rows.map((row) => row.id === workspaceId ? { ...row, membership } : row))
            setSaved(true)
          } catch (error) {
            setError(error instanceof Error ? error.message : "Could not save workspace access.")
          } finally {
            setBusy(false)
          }
        }}>
          <label className="grid gap-2 text-sm font-medium">
            Workspace
            <NativeSelect id="user-access-workspace" value={workspaceId} disabled={loading || busy || workspaces.length === 0} onChange={(id) => {
              const membership = workspaces.find((row) => row.id === id)?.membership
              setWorkspaceId(id)
              setRole(membership?.role ?? "none")
              setCanCreateProject(membership?.canCreateProject ?? null)
              setCanCreateSession(membership?.canCreateSession ?? null)
              setError("")
            }}>
              <option value="">{loading ? "Loading workspaces…" : workspaces.length ? "Select a workspace" : "No workspaces available"}</option>
              {workspaces.map((workspace) => (
                <option key={workspace.id} value={workspace.id}>
                  {workspace.name}{workspace.membership ? ` (${workspace.membership.role})` : ""}
                </option>
              ))}
            </NativeSelect>
          </label>
          {workspaceId && (
            <label className="grid gap-2 text-sm font-medium">
              Role
              <NativeSelect id="user-access-role" value={role} disabled={busy || role === "owner"}
                onChange={(value) => setRole(value as EditableWorkspaceMembership["role"] | "none")}>
                {role === "owner" && <option value="owner">Owner</option>}
                <option value="none">No access</option>
                <option value="viewer">Viewer</option>
                <option value="member">Member</option>
                <option value="admin">Admin</option>
              </NativeSelect>
            </label>
          )}
          {workspaceId && role !== "none" && role !== "owner" && (
            <div className="grid gap-3 sm:grid-cols-2">
              <PermissionSelect label="Create projects" value={canCreateProject} onChange={setCanCreateProject} disabled={busy} />
              <PermissionSelect label="Create sessions" value={canCreateSession} onChange={setCanCreateSession} disabled={busy} />
            </div>
          )}
          {saved && <p role="status" className="text-sm">Workspace access saved.</p>}
          {error && <p role="alert" className="text-destructive text-sm">{error}</p>}
          <DialogFooter><Button type="submit" disabled={busy || !workspaceId || role === "owner"}>Save access</Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
