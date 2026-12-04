"use client"

import * as React from "react"
import { ArchiveIcon, CalendarClockIcon, DownloadIcon, KeyRoundIcon, Loader2Icon, LockIcon, TrashIcon } from "lucide-react"

import { ListRowsSkeleton } from "@/components/page-skeletons"
import { Outcome, useOutcome } from "@/components/settings-outcome"
import { SettingsRow, SettingsSection } from "@/components/layout/settings-section"
import { Button, buttonVariants } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import {
  backupDownloadUrl,
  backupNow,
  clearBackupPassphrase,
  deleteBackup,
  getBackups,
  newBackupPassphrase,
  saveBackupSettings,
  triggerLabel,
  type BackupOverview,
  type BackupSettings,
} from "@/lib/backups-api"
import { formatBytes } from "@/lib/servers-api"
import type { Workspace } from "@/lib/session"

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]

/**
 * Workspace settings → Backups (plan10 H4, H5): back up now, a schedule,
 * where backups go and how many are kept, the passphrase scheduled backups
 * seal secrets with, and the backups there are to download or delete.
 */
export function WorkspaceBackupsSettings({ workspace }: { workspace: Workspace }) {
  const manages = workspace.permissions.includes("workspace.manage")
  const [overview, setOverview] = React.useState<BackupOverview | null>(null)
  const [loadError, setLoadError] = React.useState<string | null>(null)

  const load = React.useCallback(async () => {
    try {
      setOverview(await getBackups(workspace.id))
      setLoadError(null)
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : String(e))
    }
  }, [workspace.id])

  React.useEffect(() => {
    if (manages) void load()
  }, [load, manages])

  if (!manages) {
    return <SettingsSection icon={ArchiveIcon} title="Backups" description="Only an owner or admin can back up this workspace." />
  }
  if (loadError) return <p className="text-destructive text-sm">{loadError}</p>
  if (!overview) return <ListRowsSkeleton rows={4} className="flex flex-col gap-2" />

  return (
    <div className="flex flex-col gap-8">
      <BackupNow workspace={workspace} overview={overview} onDone={load} />
      <Schedule workspace={workspace} overview={overview} onSaved={load} />
      <Passphrase workspace={workspace} overview={overview} onChanged={load} />
      <PastBackups workspace={workspace} overview={overview} onChanged={load} />
    </div>
  )
}

function targetLabel(overview: BackupOverview, value: string): string {
  return overview.targets.find((t) => t.value === value)?.label ?? value
}

function BackupNow({ workspace, overview, onDone }: { workspace: Workspace; overview: BackupOverview; onDone: () => Promise<void> }) {
  const { busy, error, done, run } = useOutcome()
  const [passphrase, setPassphrase] = React.useState("")
  const [useSaved, setUseSaved] = React.useState(overview.hasPassphrase)
  return (
    <SettingsSection
      icon={ArchiveIcon}
      title="Back up now"
      description={
        <>
          One <code>.ucchws</code> file with the workspace&apos;s settings, members, projects (their repositories, not their checkouts), knowledge, notes and resources. It goes to{" "}
          {targetLabel(overview, overview.settings.target)}.
        </>
      }
    >
      <SettingsRow
        label="Secrets"
        htmlFor="backup-passphrase"
        description="API keys, project secrets and connections go in only sealed with a passphrase. Without one they are left out."
        stack
      >
        <div className="flex w-full flex-col gap-2 sm:flex-row sm:items-center">
          {overview.hasPassphrase && (
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={useSaved} onChange={(e) => setUseSaved(e.target.checked)} />
              Use the saved passphrase
            </label>
          )}
          {!useSaved && (
            <Input
              id="backup-passphrase"
              type="password"
              autoComplete="new-password"
              placeholder="Passphrase (optional)"
              value={passphrase}
              onChange={(e) => setPassphrase(e.target.value)}
              className="sm:max-w-64"
            />
          )}
          <Button
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const { backup } = await backupNow(workspace.id, useSaved ? { useSavedPassphrase: true } : passphrase ? { passphrase } : {})
                setPassphrase("")
                await onDone()
                return `Backed up: ${formatBytes(backup.size)}${backup.encrypted ? ", secrets sealed" : ", without secrets"}.`
              })
            }
          >
            {busy && <Loader2Icon className="size-4 animate-spin" />}
            {busy ? "Backing up…" : "Back up now"}
          </Button>
        </div>
        <Outcome error={error} done={done} />
      </SettingsRow>
    </SettingsSection>
  )
}

function Schedule({ workspace, overview, onSaved }: { workspace: Workspace; overview: BackupOverview; onSaved: () => Promise<void> }) {
  const [draft, setDraft] = React.useState<BackupSettings>(overview.settings)
  const { busy, error, done, run } = useOutcome()
  const changed = JSON.stringify(draft) !== JSON.stringify(overview.settings)
  const refused = overview.targets.find((t) => t.value === draft.target)?.refused ?? null
  const set = (patch: Partial<BackupSettings>) => setDraft((d) => ({ ...d, ...patch }))
  return (
    <SettingsSection icon={CalendarClockIcon} title="Schedule" description="Times are UTC. A failed scheduled backup is reported in the owner's activity.">
      <SettingsRow label="How often" htmlFor="backup-frequency">
        <NativeSelect id="backup-frequency" value={draft.frequency} onChange={(v) => set({ frequency: v as BackupSettings["frequency"] })}>
          <option value="off">Off</option>
          <option value="daily">Daily</option>
          <option value="weekly">Weekly</option>
        </NativeSelect>
      </SettingsRow>
      {draft.frequency !== "off" && (
        <SettingsRow label="When" htmlFor="backup-time">
          {draft.frequency === "weekly" && (
            <NativeSelect id="backup-weekday" value={String(draft.weekday)} onChange={(v) => set({ weekday: Number(v) })}>
              {WEEKDAYS.map((d, i) => (
                <option key={d} value={i}>
                  {d}
                </option>
              ))}
            </NativeSelect>
          )}
          <Input id="backup-time" type="time" value={draft.time} onChange={(e) => set({ time: e.target.value || "03:00" })} className="w-28" />
        </SettingsRow>
      )}
      <SettingsRow label="Keep" description="Older scheduled backups are deleted. Manual ones stay until you delete them." htmlFor="backup-keep">
        <Input id="backup-keep" type="number" min={1} max={100} value={draft.keep} onChange={(e) => set({ keep: Math.max(1, Math.min(100, Number(e.target.value) || 1)) })} className="w-20" />
      </SettingsRow>
      <SettingsRow
        label="Where"
        htmlFor="backup-target"
        description={refused ?? "Never only on the server the workspace lives on: losing that server would lose both."}
      >
        <NativeSelect id="backup-target" value={draft.target} onChange={(v) => set({ target: v })}>
          {overview.targets.map((t) => (
            <option key={t.value} value={t.value} disabled={Boolean(t.refused)}>
              {t.label}
              {t.online ? "" : " (offline)"}
            </option>
          ))}
        </NativeSelect>
      </SettingsRow>
      <SettingsRow label="">
        <Button
          disabled={!changed || busy || Boolean(refused)}
          onClick={() =>
            void run(async () => {
              await saveBackupSettings(workspace.id, draft)
              await onSaved()
              return "Saved."
            })
          }
        >
          Save schedule
        </Button>
        <Outcome error={error} done={done} />
      </SettingsRow>
    </SettingsSection>
  )
}

function Passphrase({ workspace, overview, onChanged }: { workspace: Workspace; overview: BackupOverview; onChanged: () => Promise<void> }) {
  const [shown, setShown] = React.useState<string | null>(null)
  const { busy, error, done, run } = useOutcome()
  return (
    <SettingsSection
      icon={KeyRoundIcon}
      title="Backup passphrase"
      description="Scheduled backups seal secrets with this. It is shown once: keep it in a password manager, or the secrets in those backups cannot be opened."
    >
      <SettingsRow label={overview.hasPassphrase ? "A passphrase is saved" : "No passphrase: scheduled backups leave secrets out"}>
        <Button
          variant="outline"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              const { passphrase } = await newBackupPassphrase(workspace.id)
              setShown(passphrase)
              await onChanged()
              return "New passphrase made. Older backups still open with the old one."
            })
          }
        >
          <LockIcon className="size-4" />
          {overview.hasPassphrase ? "Make a new one" : "Make one"}
        </Button>
        {overview.hasPassphrase && (
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await clearBackupPassphrase(workspace.id)
                setShown(null)
                await onChanged()
                return "Removed."
              })
            }
          >
            Remove
          </Button>
        )}
      </SettingsRow>
      {shown && (
        <SettingsRow label="Your passphrase" description="Copy it now; it will not be shown again." stack>
          <code className="bg-muted rounded px-2 py-1 font-mono text-sm select-all">{shown}</code>
        </SettingsRow>
      )}
      <div className="px-4 pb-3">
        <Outcome error={error} done={done} />
      </div>
    </SettingsSection>
  )
}

function PastBackups({ workspace, overview, onChanged }: { workspace: Workspace; overview: BackupOverview; onChanged: () => Promise<void> }) {
  const { error, run } = useOutcome()
  const [deleting, setDeleting] = React.useState<string | null>(null)
  return (
    <SettingsSection icon={ArchiveIcon} title="Backups" bare>
      {overview.backups.length === 0 ? (
        <p className="text-muted-foreground text-sm">No backups yet.</p>
      ) : (
        <ul className="flex flex-col divide-y">
          {overview.backups.map((b) => (
            <li key={b.id} className="flex items-center gap-3 py-2 text-sm">
              <div className="min-w-0 flex-1">
                <div className="font-medium">{new Date(b.createdAt).toLocaleString()}</div>
                <div className="text-muted-foreground text-xs">
                  {triggerLabel(b.trigger)} · {formatBytes(b.size)} · {targetLabel(overview, b.target)} · {b.encrypted ? "secrets sealed" : "no secrets"}
                </div>
              </div>
              <a
                href={backupDownloadUrl(workspace.id, b.id)}
                download
                aria-label="Download"
                className={buttonVariants({ variant: "ghost", size: "icon" })}
              >
                <DownloadIcon className="size-4" />
              </a>
              <Button
                variant="ghost"
                size="icon"
                aria-label="Delete"
                disabled={deleting === b.id}
                onClick={() => {
                  setDeleting(b.id)
                  void run(async () => {
                    await deleteBackup(workspace.id, b.id)
                    await onChanged()
                    return "Deleted."
                  }).finally(() => setDeleting(null))
                }}
              >
                {deleting === b.id ? <Loader2Icon className="size-4 animate-spin" /> : <TrashIcon className="size-4" />}
              </Button>
            </li>
          ))}
        </ul>
      )}
      <Outcome error={error} done={null} />
    </SettingsSection>
  )
}
