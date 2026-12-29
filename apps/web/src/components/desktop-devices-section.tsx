"use client"

import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { CheckIcon, LaptopIcon, LogOutIcon, PencilIcon, XIcon } from "lucide-react"
import type { PersonalDevice } from "@ucch/protocol"
import { DELEGATION_ACCESS_LABELS } from "@ucch/protocol/plain"

import { InlineError } from "@/components/layout/inline-error"
import { SettingsSection } from "@/components/layout/settings-section"
import { Outcome, useOutcome } from "@/components/settings-outcome"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { fetchDeviceGrants, revokeDeviceGrant } from "@/lib/delegation-api"
import { ACCESS_HELP } from "@/lib/delegation-text"
import { fetchDeviceNodes, signOutDeviceNode, updateDeviceNode } from "@/lib/connect-api"
import { qk } from "@/lib/query-keys"
import { relativeTime } from "@/lib/stats-format"

const OS_NAMES: Record<string, string> = { linux: "Linux", windows: "Windows", darwin: "macOS" }

/**
 * Settings → Account → Desktop apps (plan14 §1): the computers this account
 * signed UCCH Native in on. Rename one, choose whether its new Native
 * projects may be driven from the web by default, or sign it out, which
 * revokes its key; it wipes its cached logins on its next contact.
 */
export function DesktopDevicesSection() {
  const { busy, error, done, run } = useOutcome()
  const query = useQuery({ queryKey: qk.deviceNodes.all, queryFn: fetchDeviceNodes })
  const devices = query.data ?? null
  const { refetch } = query
  const [editing, setEditing] = React.useState<{ id: string; name: string } | null>(null)

  // Nothing to show until a desktop app signs in: the section stays out of the way.
  if (devices && devices.length === 0) return null

  const act = (label: string, fn: () => Promise<unknown>) =>
    void run(async () => {
      await fn()
      await refetch()
      return label
    })

  return (
    <SettingsSection
      icon={LaptopIcon}
      title="Desktop apps"
      description="Computers running UCCH Native with this account. Signing one out revokes its key; it forgets your logins the next time it connects."
    >
      {query.error ? (
        <div className="p-4">
          <InlineError>{query.error instanceof Error ? query.error.message : String(query.error)}</InlineError>
        </div>
      ) : !devices ? (
        <div className="flex items-center gap-3 px-4 py-3">
          <Skeleton className="size-8 rounded-md" />
          <div className="flex-1">
            <Skeleton className="h-3.5 w-40" />
            <Skeleton className="mt-1.5 h-3 w-56" />
          </div>
        </div>
      ) : (
        devices.map((device) => (
          <DeviceRow
            key={device.id}
            device={device}
            busy={busy}
            editing={editing?.id === device.id ? editing.name : null}
            onEdit={(name) => setEditing(name === null ? null : { id: device.id, name })}
            onRename={(name) => {
              setEditing(null)
              act(`Renamed to “${name}”.`, () => updateDeviceNode(device.id, { name }))
            }}
            onSignOut={() => act(`Signed out “${device.name}”.`, () => signOutDeviceNode(device.id))}
          />
        ))
      )}
      {(error || done) && (
        <div className="px-4 pb-3">
          <Outcome error={error} done={done} />
        </div>
      )}
    </SettingsSection>
  )
}

/** What the cloud may do on a computer (plan17 D5). Read here and taken away here; allowed only on the computer. */
function DeviceGrants({ device }: { device: PersonalDevice }) {
  const { busy, error, run } = useOutcome()
  const query = useQuery({ queryKey: qk.deviceNodes.grants(device.id), queryFn: () => fetchDeviceGrants(device.id) })
  if (!query.data?.length) return null
  return (
    <ul className="mt-1.5 flex flex-col gap-1 text-xs">
      {query.data.map((grant) => (
        <li key={grant.id} className="flex flex-wrap items-center gap-x-2">
          <span title={ACCESS_HELP[grant.access]}>
            Takes work from here: {grant.projectName ?? "all projects"} · {DELEGATION_ACCESS_LABELS[grant.access]}
            {grant.askEachTime ? " · asks each time" : ""}
          </span>
          <button
            type="button"
            className="text-muted-foreground hover:text-foreground underline underline-offset-2 disabled:opacity-50"
            disabled={busy}
            aria-label={`Take away work for ${grant.projectName ?? "all projects"} on ${device.name}`}
            onClick={() =>
              void run(async () => {
                await revokeDeviceGrant(device.id, grant.id)
                await query.refetch()
                return "Taken away."
              })
            }
          >
            Take away
          </button>
        </li>
      ))}
      {error && <li role="alert" className="text-destructive">{error}</li>}
    </ul>
  )
}

function DeviceRow({
  device,
  busy,
  editing,
  onEdit,
  onRename,
  onSignOut,
}: {
  device: PersonalDevice
  busy: boolean
  editing: string | null
  onEdit: (name: string | null) => void
  onRename: (name: string) => void
  onSignOut: () => void
}) {
  const os = device.label ?? (device.os ? (OS_NAMES[device.os] ?? device.os) : null)
  return (
    <div className="flex flex-wrap items-center gap-3 px-4 py-3">
      <div className="bg-muted text-muted-foreground flex size-8 shrink-0 items-center justify-center rounded-md">
        <LaptopIcon className="size-4" />
      </div>
      <div className="min-w-0 flex-1">
        {editing !== null ? (
          <form
            className="flex items-center gap-1.5"
            onSubmit={(e) => {
              e.preventDefault()
              const name = editing.trim()
              if (name) onRename(name)
            }}
          >
            <Input autoFocus value={editing} maxLength={64} className="h-7 max-w-56 text-sm" aria-label="Device name" onChange={(e) => onEdit(e.target.value)} />
            <Button type="submit" size="icon-sm" variant="ghost" aria-label="Save name" disabled={!editing.trim()}>
              <CheckIcon />
            </Button>
            <Button type="button" size="icon-sm" variant="ghost" aria-label="Cancel" onClick={() => onEdit(null)}>
              <XIcon />
            </Button>
          </form>
        ) : (
          <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
            <span className="truncate">{device.name}</span>
            <Badge tone={device.online ? "success" : "neutral"}>{device.online ? "Online" : "Offline"}</Badge>
            {device.outdated && <Badge tone="warning">Updating</Badge>}
            {device.status === "disabled" && <Badge tone="danger">Disabled by an admin</Badge>}
          </div>
        )}
        <p className="text-muted-foreground truncate text-xs">
          {[
            os,
            device.arch,
            device.appVersion && `app ${device.appVersion.slice(0, 12)}`,
            device.online ? "connected now" : device.lastSeenAt ? `last seen ${relativeTime(device.lastSeenAt)}` : "never connected",
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
        <DeviceGrants device={device} />
      </div>
      {editing === null && (
        <Button variant="ghost" size="sm" disabled={busy} aria-label={`Rename ${device.name}`} onClick={() => onEdit(device.name)}>
          <PencilIcon />
          Rename
        </Button>
      )}
      <Button variant="ghost" size="sm" disabled={busy} aria-label={`Sign out ${device.name}`} onClick={onSignOut}>
        <LogOutIcon />
        Sign out
      </Button>
    </div>
  )
}
