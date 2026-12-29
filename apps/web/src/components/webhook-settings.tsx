"use client"

import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { Loader2Icon, MoreHorizontalIcon, PlusIcon, RotateCwIcon, SendIcon, WebhookIcon } from "lucide-react"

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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { NativeSelect } from "@/components/ui/native-select"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { fullDate, relativeWhen } from "@/lib/api-keys"
import { qk } from "@/lib/query-keys"
import { useShell } from "@/lib/workspace-context"
import {
  createWebhook,
  deleteWebhook,
  fetchWebhookDeliveries,
  fetchWebhooks,
  resendWebhookDelivery,
  rotateWebhookSecret,
  testWebhook,
  updateWebhook,
  WEBHOOK_EVENTS,
  type Webhook,
  type WebhookDelivery,
  type WebhookEvent,
} from "@/lib/webhooks"

type Open =
  | { kind: "form"; webhook: Webhook | null }
  | { kind: "deliveries"; webhook: Webhook }
  | { kind: "confirm"; action: "delete" | "rotate"; webhook: Webhook }
  | { kind: "secret"; secret: string }

/** Settings -> API access -> Webhooks. */
export function WebhookSettings() {
  const { busy, error, done, run } = useOutcome()
  const query = useQuery({ queryKey: qk.webhooks.all, queryFn: fetchWebhooks })
  const [open, setOpen] = React.useState<Open | null>(null)
  const { workspaces } = useShell()
  const close = () => setOpen(null)
  const refresh = () => void query.refetch()

  return (
    <div>
      <SettingsSection
        icon={WebhookIcon}
        title="Webhooks"
        description="UCCH calls your app's address when something happens in your sessions. It sends ids, status, cost and a link, never prompts, answers or code."
        action={
          <Button
            variant="outline"
            size="sm"
            disabled={!query.data?.available}
            onClick={() => setOpen({ kind: "form", webhook: null })}
          >
            <PlusIcon />
            New webhook
          </Button>
        }
      >
        {query.error ? (
          <div className="p-4">
            <InlineError>{query.error.message}</InlineError>
          </div>
        ) : !query.data ? (
          <div className="flex items-center gap-3 px-4 py-3">
            <div className="flex-1">
              <Skeleton className="h-3.5 w-40" />
              <Skeleton className="mt-1.5 h-3 w-64 max-w-full" />
            </div>
            <Skeleton className="h-5 w-9 rounded-full" />
          </div>
        ) : !query.data.available ? (
          <p className="text-muted-foreground px-4 py-3 text-sm">
            This server has no SECRET_KEY, so it cannot keep a signing secret. Ask its admin to set one.
          </p>
        ) : query.data.webhooks.length === 0 ? (
          <p className="text-muted-foreground px-4 py-3 text-sm">No webhooks yet.</p>
        ) : (
          query.data.webhooks.map((webhook) => (
            <div key={webhook.id} className="flex items-center gap-3 px-4 py-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
                  <span className="truncate">{webhook.name}</span>
                  {webhook.pausedReason && <Badge tone="danger">Paused</Badge>}
                </div>
                <p className="text-muted-foreground truncate font-mono text-xs" title={webhook.url}>
                  {webhook.url}
                </p>
                <p className="text-muted-foreground mt-0.5 text-xs">
                  {webhook.pausedReason ??
                    `${webhook.events.length === WEBHOOK_EVENTS.length ? "All events" : `${webhook.events.length} ${webhook.events.length === 1 ? "event" : "events"}`} · ${
                      webhook.workspaceId
                        ? (workspaces.find((w) => w.id === webhook.workspaceId)?.name ?? "One workspace")
                        : "All workspaces"
                    }`}
                </p>
              </div>
              <Switch
                checked={webhook.enabled}
                disabled={busy}
                aria-label={`Send to ${webhook.name}`}
                onCheckedChange={(enabled) =>
                  void run(async () => {
                    await updateWebhook(webhook.id, { enabled })
                    await query.refetch()
                    return enabled ? `“${webhook.name}” is on.` : `“${webhook.name}” is off. What was waiting to be sent was dropped.`
                  })
                }
              />
              <DropdownMenu>
                <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label={`Actions for ${webhook.name}`} />}>
                  <MoreHorizontalIcon />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-48">
                  <DropdownMenuItem onClick={() => setOpen({ kind: "form", webhook })}>Edit</DropdownMenuItem>
                  <DropdownMenuItem onClick={() => setOpen({ kind: "deliveries", webhook })}>Deliveries and test</DropdownMenuItem>
                  <DropdownMenuItem onClick={() => setOpen({ kind: "confirm", action: "rotate", webhook })}>Replace secret</DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive" onClick={() => setOpen({ kind: "confirm", action: "delete", webhook })}>
                    Delete
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          ))
        )}
      </SettingsSection>
      <Outcome error={error} done={done} />

      <Dialog open={open !== null} onOpenChange={(next) => !next && close()}>
        <DialogContent className="max-h-[calc(100svh-2rem)] overflow-y-auto">
          {open?.kind === "form" && (
            <WebhookForm
              webhook={open.webhook}
              onCancel={close}
              onSaved={(secret) => {
                refresh()
                setOpen(secret ? { kind: "secret", secret } : null)
              }}
            />
          )}
          {open?.kind === "secret" && <SecretShown secret={open.secret} onDone={close} />}
          {open?.kind === "deliveries" && <Deliveries webhook={open.webhook} />}
          {open?.kind === "confirm" && (
            <Confirm
              action={open.action}
              webhook={open.webhook}
              onCancel={close}
              onDone={(secret) => {
                refresh()
                setOpen(secret ? { kind: "secret", secret } : null)
              }}
            />
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}

function WebhookForm({
  webhook,
  onCancel,
  onSaved,
}: {
  webhook: Webhook | null
  onCancel: () => void
  onSaved: (secret: string | null) => void
}) {
  const { workspaces } = useShell()
  const [name, setName] = React.useState(webhook?.name ?? "")
  const [url, setUrl] = React.useState(webhook?.url ?? "")
  const [workspaceId, setWorkspaceId] = React.useState(webhook?.workspaceId ?? "")
  const [events, setEvents] = React.useState<ReadonlySet<WebhookEvent>>(
    () => new Set(webhook?.events ?? ["turn.completed", "turn.failed", "permission.requested", "choice.requested"]),
  )
  const { busy, error, run } = useOutcome()

  function submit(event: React.FormEvent) {
    event.preventDefault()
    void run(async () => {
      const input = {
        name: name.trim(),
        url: url.trim(),
        workspaceId: workspaceId || null,
        events: WEBHOOK_EVENTS.map(({ id }) => id).filter((id) => events.has(id)),
      }
      if (webhook) {
        await updateWebhook(webhook.id, input)
        onSaved(null)
      } else {
        onSaved((await createWebhook(input)).secret)
      }
      return ""
    })
  }

  return (
    <form onSubmit={submit} className="flex min-w-0 flex-col gap-4">
      <DialogHeader>
        <DialogTitle>{webhook ? "Edit webhook" : "New webhook"}</DialogTitle>
        <DialogDescription>Your app must answer with a 2xx status within 10 seconds.</DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="webhook-name">Name</Label>
        <Input id="webhook-name" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder="e.g. Team dashboard" autoFocus required />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="webhook-url">Address</Label>
        <Input
          id="webhook-url"
          type="url"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://example.com/hooks/ucch"
          className="font-mono text-xs"
          required
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="webhook-workspace">Workspace</Label>
        <NativeSelect id="webhook-workspace" value={workspaceId} onChange={setWorkspaceId}>
          <option value="">All workspaces</option>
          {workspaces
            .filter((workspace) => workspace.kind !== "skills")
            .map((workspace) => (
              <option key={workspace.id} value={workspace.id}>
                {workspace.name}
              </option>
            ))}
        </NativeSelect>
      </div>
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-2 text-sm font-medium">Events</legend>
        <div className="grid grid-cols-1 gap-x-4 gap-y-2 sm:grid-cols-2">
          {WEBHOOK_EVENTS.map(({ id, label }) => (
            <label key={id} className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                className="accent-primary size-3.5 shrink-0"
                checked={events.has(id)}
                onChange={(e) => {
                  const next = new Set(events)
                  if (e.target.checked) next.add(id)
                  else next.delete(id)
                  setEvents(next)
                }}
              />
              {label}
            </label>
          ))}
        </div>
      </fieldset>
      {error && <InlineError>{error}</InlineError>}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" disabled={busy || !name.trim() || !url.trim() || events.size === 0}>
          {busy && <Loader2Icon className="animate-spin" />}
          {webhook ? "Save" : "Add webhook"}
        </Button>
      </DialogFooter>
    </form>
  )
}

function SecretShown({ secret, onDone }: { secret: string; onDone: () => void }) {
  return (
    <>
      <DialogHeader>
        <DialogTitle>Copy the signing secret</DialogTitle>
        <DialogDescription>
          This is the only time it is shown. Your app uses it to check that a call really came from UCCH.
        </DialogDescription>
      </DialogHeader>
      <CopyField label="signing secret" value={secret} />
      <DialogFooter>
        <Button onClick={onDone}>Done</Button>
      </DialogFooter>
    </>
  )
}

function Confirm({
  action,
  webhook,
  onCancel,
  onDone,
}: {
  action: "delete" | "rotate"
  webhook: Webhook
  onCancel: () => void
  onDone: (secret: string | null) => void
}) {
  const { busy, error, run } = useOutcome()
  const deleting = action === "delete"
  return (
    <>
      <DialogHeader>
        <DialogTitle>{deleting ? `Delete “${webhook.name}”?` : "Replace the signing secret?"}</DialogTitle>
        <DialogDescription>
          {deleting
            ? "Nothing more is sent to it, and its delivery log is deleted."
            : "The old secret stops working at once, so your app refuses calls until it has the new one."}
        </DialogDescription>
      </DialogHeader>
      {error && <InlineError>{error}</InlineError>}
      <DialogFooter>
        <Button variant="ghost" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
        <Button
          variant={deleting ? "destructive" : "default"}
          disabled={busy}
          onClick={() =>
            void run(async () => {
              if (deleting) {
                await deleteWebhook(webhook.id)
                onDone(null)
              } else {
                onDone((await rotateWebhookSecret(webhook.id)).secret)
              }
              return ""
            })
          }
        >
          {busy && <Loader2Icon className="animate-spin" />}
          {deleting ? "Delete" : "Replace secret"}
        </Button>
      </DialogFooter>
    </>
  )
}

const STATUS = {
  delivered: { tone: "success", label: "Delivered" },
  failed: { tone: "danger", label: "Failed" },
  pending: { tone: "warning", label: "Waiting" },
} as const

function Deliveries({ webhook }: { webhook: Webhook }) {
  const { busy, error, run } = useOutcome()
  const query = useQuery({
    queryKey: qk.webhooks.deliveries(webhook.id),
    queryFn: async () => (await fetchWebhookDeliveries(webhook.id)).deliveries,
    // One on its way settles in moments; there is no event to hear it by.
    refetchInterval: (q) => (q.state.data?.some((delivery) => delivery.status === "pending") ? 3000 : false),
  })
  const act = (work: () => Promise<unknown>) =>
    void run(async () => {
      await work()
      await query.refetch()
      return ""
    })
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <DialogHeader>
        <DialogTitle>Deliveries to “{webhook.name}”</DialogTitle>
        <DialogDescription>The last 50, kept for 14 days. A failed one is tried 8 times over about a day.</DialogDescription>
      </DialogHeader>
      <Button variant="outline" size="sm" className="self-start" disabled={busy} onClick={() => act(() => testWebhook(webhook.id))}>
        {busy ? <Loader2Icon className="animate-spin" /> : <SendIcon />}
        Send a test
      </Button>
      {(error ?? query.error) && <InlineError>{error ?? query.error?.message}</InlineError>}
      <div className="max-h-80 divide-y overflow-y-auto rounded-lg border">
        {!query.data ? (
          !query.error && [0, 1, 2].map((i) => (
            <div key={i} className="px-3 py-2.5">
              <Skeleton className="h-3.5 w-36" />
              <Skeleton className="mt-1.5 h-3 w-52" />
            </div>
          ))
        ) : query.data.length === 0 ? (
          <p className="text-muted-foreground px-3 py-2.5 text-sm">Nothing sent yet.</p>
        ) : (
          query.data.map((delivery) => (
            <div key={delivery.id} className="flex items-center gap-3 px-3 py-2.5">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="font-mono text-xs">{delivery.event}</span>
                  <Badge tone={STATUS[delivery.status].tone}>{STATUS[delivery.status].label}</Badge>
                </div>
                <p className="text-muted-foreground mt-0.5 text-xs" title={fullDate(delivery.createdAt)}>
                  {describe(delivery)}
                </p>
              </div>
              {delivery.status !== "pending" && delivery.event !== "test" && webhook.enabled && (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Send ${delivery.event} again`}
                  disabled={busy}
                  onClick={() => act(() => resendWebhookDelivery(webhook.id, delivery.id))}
                >
                  <RotateCwIcon />
                </Button>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  )
}

function describe(delivery: WebhookDelivery): string {
  const parts = [relativeWhen(delivery.createdAt)]
  if (delivery.attempts > 1) parts.push(`${delivery.attempts} tries`)
  if (delivery.error) parts.push(delivery.error)
  else if (delivery.responseStatus) parts.push(`answered ${delivery.responseStatus}`)
  if (delivery.nextAttemptAt && delivery.attempts > 0) {
    parts.push(`next try ${new Date(delivery.nextAttemptAt).toLocaleTimeString(undefined, { timeStyle: "short" })}`)
  }
  return parts.join(" · ")
}
