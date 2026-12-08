"use client"

import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { CheckIcon, CopyIcon, KeyRoundIcon, Loader2Icon, PlusIcon, TerminalIcon, TrashIcon } from "lucide-react"

import { InlineError } from "@/components/layout/inline-error"
import { SettingsSection } from "@/components/layout/settings-section"
import { Outcome, useOutcome } from "@/components/settings-outcome"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { NativeSelect } from "@/components/ui/native-select"
import { Skeleton } from "@/components/ui/skeleton"
import { fullDate, relativeWhen } from "@/lib/api-keys"
import {
  createPersonalApiKey,
  fetchPersonalApiKeys,
  revokePersonalApiKey,
  type PersonalApiKeyAccess,
} from "@/lib/personal-api-keys"
import { qk } from "@/lib/query-keys"

/** Settings -> API access: personal API keys for other apps. */
export function ApiAccessSettings() {
  return (
    <div className="flex flex-col gap-8">
      <ApiKeysSection />
      <UsageSection />
    </div>
  )
}

function ApiKeysSection() {
  const { busy, error, done, run } = useOutcome()
  const query = useQuery({ queryKey: qk.personalApiKeys.all, queryFn: fetchPersonalApiKeys })
  const keys = query.data ?? null
  const loadError = query.error ? (query.error instanceof Error ? query.error.message : String(query.error)) : null
  const [creating, setCreating] = React.useState(false)
  /** The row asking "really revoke?", then the one whose revoke is in flight. */
  const [confirming, setConfirming] = React.useState<string | null>(null)

  return (
    <div>
      <SettingsSection
        icon={KeyRoundIcon}
        title="API keys"
        description="Let another app read and change your workspaces, projects, files, tasks and notes through the REST API, as you. A key cannot manage your account or the server."
        action={
          <Button variant="outline" size="sm" onClick={() => setCreating(true)}>
            <PlusIcon />
            New key
          </Button>
        }
      >
        {loadError ? (
          <div className="p-4">
            <InlineError>{loadError}</InlineError>
          </div>
        ) : !keys ? (
          [0, 1].map((i) => (
            <div key={i} className="flex items-center gap-3 px-4 py-3">
              <Skeleton className="size-8 rounded-md" />
              <div className="flex-1">
                <Skeleton className="h-3.5 w-40" />
                <Skeleton className="mt-1.5 h-3 w-56" />
              </div>
            </div>
          ))
        ) : keys.length === 0 ? (
          <p className="text-muted-foreground px-4 py-3 text-sm">No API keys yet.</p>
        ) : (
          keys.map((key) => {
            const expired = key.expiresAt !== null && Date.parse(key.expiresAt) < Date.now()
            return (
              <div key={key.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                <div className="bg-muted text-muted-foreground flex size-8 shrink-0 items-center justify-center rounded-md">
                  <KeyRoundIcon className="size-4" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
                    <span className="truncate">{key.name}</span>
                    <Badge tone={key.access === "read" ? "outline" : "active"}>
                      {key.access === "read" ? "Read only" : "Read & write"}
                    </Badge>
                    {expired && <Badge tone="danger">Expired</Badge>}
                  </div>
                  <p className="text-muted-foreground truncate text-xs">
                    <code className="font-mono">{key.prefix}…</code>
                    {" · "}
                    <span title={fullDate(key.lastUsedAt)}>
                      {key.lastUsedAt ? `used ${relativeWhen(key.lastUsedAt).toLowerCase()}` : "never used"}
                    </span>
                    {" · "}
                    <span title={fullDate(key.expiresAt)}>
                      {key.expiresAt
                        ? `${expired ? "expired" : "expires"} ${new Date(key.expiresAt).toLocaleDateString(undefined, { dateStyle: "medium" })}`
                        : "never expires"}
                    </span>
                  </p>
                </div>
                {confirming === key.id ? (
                  <div className="flex items-center gap-2">
                    <Button variant="ghost" size="sm" disabled={busy} onClick={() => setConfirming(null)}>
                      Cancel
                    </Button>
                    <Button
                      variant="destructive"
                      size="sm"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          try {
                            await revokePersonalApiKey(key.id)
                            await query.refetch()
                            return `Revoked “${key.name}”. Apps using it are refused from now on.`
                          } finally {
                            setConfirming(null)
                          }
                        })
                      }
                    >
                      {busy ? <Loader2Icon className="animate-spin" /> : <TrashIcon />}
                      Revoke
                    </Button>
                  </div>
                ) : (
                  <Button
                    variant="outline"
                    size="sm"
                    aria-label={`Revoke ${key.name}`}
                    onClick={() => setConfirming(key.id)}
                  >
                    <TrashIcon />
                    Revoke
                  </Button>
                )}
              </div>
            )
          })
        )}
      </SettingsSection>
      <Outcome error={error} done={done} />
      <CreateKeyDialog open={creating} onOpenChange={setCreating} onCreated={() => void query.refetch()} />
    </div>
  )
}

const EXPIRY_CHOICES = [
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" },
  { value: "365", label: "1 year" },
  { value: "never", label: "Never" },
]

function CreateKeyDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated: () => void
}) {
  const [name, setName] = React.useState("")
  const [access, setAccess] = React.useState<PersonalApiKeyAccess>("write")
  const [expiry, setExpiry] = React.useState("90")
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  /** The new token: held here only while the dialog is open. */
  const [token, setToken] = React.useState<string | null>(null)
  const [copied, setCopied] = React.useState(false)

  function close(next: boolean) {
    if (next) return onOpenChange(true)
    onOpenChange(false)
    // Forget the token the moment the dialog closes.
    setToken(null)
    setName("")
    setAccess("write")
    setExpiry("90")
    setError(null)
    setCopied(false)
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const made = await createPersonalApiKey({
        name: name.trim(),
        access,
        expiresInDays: expiry === "never" ? null : Number(expiry),
      })
      setToken(made.token)
      onCreated()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  async function copy() {
    if (!token) return
    try {
      await navigator.clipboard.writeText(token)
      setCopied(true)
    } catch {
      setError("Copy failed; select the key and copy it by hand.")
    }
  }

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-md">
        {token ? (
          <>
            <DialogHeader>
              <DialogTitle>Copy your API key</DialogTitle>
              <DialogDescription>
                This is the only time it is shown. Store it in your other app&apos;s secrets; if you lose it, revoke it
                and make a new one.
              </DialogDescription>
            </DialogHeader>
            <div className="flex items-center gap-2">
              <Input readOnly value={token} className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
              <Button type="button" variant="outline" size="icon" aria-label="Copy API key" onClick={() => void copy()}>
                {copied ? <CheckIcon /> : <CopyIcon />}
              </Button>
            </div>
            {error && <InlineError>{error}</InlineError>}
            <DialogFooter>
              <Button onClick={() => close(false)}>Done</Button>
            </DialogFooter>
          </>
        ) : (
          <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
            <DialogHeader>
              <DialogTitle>New API key</DialogTitle>
              <DialogDescription>The app that holds this key acts as you.</DialogDescription>
            </DialogHeader>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="api-key-name">Name</Label>
              <Input
                id="api-key-name"
                value={name}
                maxLength={80}
                placeholder="e.g. UltraBrain sync"
                onChange={(e) => setName(e.target.value)}
                autoFocus
                required
              />
            </div>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="api-key-access">Access</Label>
                <NativeSelect
                  id="api-key-access"
                  value={access}
                  onChange={(v) => setAccess(v as PersonalApiKeyAccess)}
                >
                  <option value="write">Read & write</option>
                  <option value="read">Read only</option>
                </NativeSelect>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="api-key-expiry">Expires after</Label>
                <NativeSelect id="api-key-expiry" value={expiry} onChange={setExpiry}>
                  {EXPIRY_CHOICES.map((c) => (
                    <option key={c.value} value={c.value}>
                      {c.label}
                    </option>
                  ))}
                </NativeSelect>
              </div>
            </div>
            {error && <InlineError>{error}</InlineError>}
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={() => close(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={busy || !name.trim()}>
                {busy && <Loader2Icon className="animate-spin" />}
                Create key
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}

function UsageSection() {
  const [origin, setOrigin] = React.useState("https://your-ucch-host")
  React.useEffect(() => setOrigin(window.location.origin), [])
  const example = [
    `# List your workspaces`,
    `curl -H "Authorization: Bearer $UCCH_API_KEY" \\`,
    `  ${origin}/api/workspaces`,
    ``,
    `# Any route the app itself uses works the same way: GET to read,`,
    `# POST / PUT / PATCH / DELETE to change (read & write keys only).`,
  ].join("\n")
  return (
    <SettingsSection
      icon={TerminalIcon}
      title="Using a key"
      description="Send it as a bearer token. Requests made with a key are not subject to the browser's same-origin check, so call the API from your app's server, never from a page where the key would be visible."
      bare
    >
      <pre className="bg-muted overflow-x-auto rounded-md p-3 font-mono text-xs leading-relaxed">{example}</pre>
    </SettingsSection>
  )
}
