"use client"

import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { KeyRoundIcon, LinkIcon, Loader2Icon, PlusIcon, TerminalIcon, TrashIcon } from "lucide-react"

import { CopyField } from "@/components/copy-field"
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
import { WebhookSettings } from "@/components/webhook-settings"
import { fullDate, relativeWhen } from "@/lib/api-keys"
import {
  createPersonalApiKey,
  fetchPersonalApiKeys,
  revokePersonalApiKey,
  type PersonalApiKeyAccess,
} from "@/lib/personal-api-keys"
import { qk } from "@/lib/query-keys"

/** Settings -> API access: the API's address, personal keys for other apps, and webhooks. */
export function ApiAccessSettings() {
  return (
    <div className="flex flex-col gap-8">
      <ApiUrlSection />
      <ApiKeysSection />
      <WebhookSettings />
      <UsageSection />
    </div>
  )
}

/** Where another app calls: the address this page is open at, which is known only in the browser. */
function useApiUrl(): string {
  const origin = React.useSyncExternalStore(
    () => () => {},
    () => window.location.origin,
    () => "https://your-ucch-host",
  )
  return `${origin}/api/v1`
}

function ApiUrlSection() {
  const url = useApiUrl()
  return (
    <SettingsSection
      icon={LinkIcon}
      title="API URL"
      description="The address other apps call. It is the same for everyone: your key says who you are."
      bare
    >
      <CopyField label="API URL" value={url} />
      <p className="text-muted-foreground mt-2 text-xs">
        <a href="/api/v1/openapi.json" target="_blank" rel="noopener noreferrer" className="hover:text-foreground underline underline-offset-2">
          OpenAPI file
        </a>{" "}
        for generating a client.
      </p>
    </SettingsSection>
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
        description="Let another app work as you: projects, files, git, tasks, agents and terminals, and your AI usage. A key cannot change your account, read stored secrets or manage the server."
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
  const apiUrl = useApiUrl()

  function close(next: boolean) {
    if (next) return onOpenChange(true)
    onOpenChange(false)
    // Forget the token the moment the dialog closes.
    setToken(null)
    setName("")
    setAccess("write")
    setExpiry("90")
    setError(null)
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
            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-1.5">
                <span className="text-sm font-medium">API key</span>
                <CopyField label="API key" value={token} />
              </div>
              <div className="flex flex-col gap-1.5">
                <span className="text-sm font-medium">API URL</span>
                <CopyField label="API URL" value={apiUrl} />
              </div>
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
              <DialogDescription>
                The app that holds this key acts as you. With read &amp; write it can run agents and terminals, so it
                reaches whatever your projects&apos; code can.
              </DialogDescription>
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
  const url = useApiUrl()
  const auth = `-H "Authorization: Bearer $UCCH_API_KEY"`
  const examples = [
    { title: "List your sessions", code: `curl ${auth} \\\n  ${url}/sessions` },
    {
      title: "Send a prompt",
      code: `curl -X POST ${auth} \\\n  -H "Content-Type: application/json" \\\n  -d '{"text": "Fix the failing test"}' \\\n  ${url}/sessions/SESSION_ID/messages`,
    },
    { title: "Follow what happens, live", code: `curl -N ${auth} \\\n  ${url}/events` },
  ]
  return (
    <SettingsSection
      icon={TerminalIcon}
      title="Using a key"
      description="Send it as a bearer token, from your app's server and never from a page where the key would be visible. A key may make 600 requests a minute."
      bare
    >
      <div className="flex flex-col gap-4">
        {examples.map(({ title, code }) => (
          <div key={title} className="min-w-0">
            <h3 className="mb-1.5 text-xs font-medium">{title}</h3>
            <pre className="bg-muted overflow-x-auto rounded-md p-3 font-mono text-xs leading-relaxed">{code}</pre>
          </div>
        ))}
      </div>
    </SettingsSection>
  )
}
