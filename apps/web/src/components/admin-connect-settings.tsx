"use client"

import * as React from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  CheckIcon,
  CloudIcon,
  CopyIcon,
  GlobeIcon,
  Loader2Icon,
  LogOutIcon,
  PlayIcon,
  RotateCwIcon,
  ShieldCheckIcon,
  SquareIcon,
  TriangleAlertIcon,
} from "lucide-react"
import type { ConnectApprovalScope, ConnectMode, ConnectSettingsPatch, ConnectView, TunnelState } from "@ucch/protocol"

import { InlineError } from "@/components/layout/inline-error"
import { SettingsSection } from "@/components/layout/settings-section"
import { ListRowsSkeleton } from "@/components/page-skeletons"
import { QrCode } from "@/components/qr-code"
import { Outcome, useOutcome } from "@/components/settings-outcome"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { PasswordInput } from "@/components/ui/password-input"
import { Switch } from "@/components/ui/switch"
import { reauthenticate } from "@/lib/api-keys"
import {
  fetchConnect,
  needsReauth,
  saveConnect,
  signOutRemoteDevices,
  startConnect,
  stopConnect,
} from "@/lib/connect-api"
import { qk } from "@/lib/query-keys"
import { cn } from "@/lib/utils"

const STATE_LABEL: Record<TunnelState, { label: string; tone: "neutral" | "active" | "success" | "warning" | "danger" }> = {
  off: { label: "Off", tone: "neutral" },
  starting: { label: "Starting", tone: "active" },
  connected: { label: "Connected", tone: "success" },
  reconnecting: { label: "Reconnecting", tone: "warning" },
  stopping: { label: "Stopping", tone: "active" },
  error: { label: "Stopped after errors", tone: "danger" },
  binary_missing: { label: "cloudflared not installed", tone: "danger" },
}

/** States that change on their own within seconds: the page asks again quickly. */
const MOVING = new Set<TunnelState>(["starting", "reconnecting", "stopping"])

const MODES: { value: ConnectMode; label: string; description: string }[] = [
  { value: "off", label: "Off", description: "Reachable only at its usual address." },
  {
    value: "quick",
    label: "Quick tunnel",
    description: "A random trycloudflare.com address, no account needed. It changes every time the tunnel starts.",
  },
  {
    value: "named",
    label: "Named tunnel",
    description: "Your own hostname, through a tunnel made in your Cloudflare dashboard.",
  },
]

const SCOPES: { value: ConnectApprovalScope; label: string }[] = [
  { value: "remote", label: "Sign-ins through remote access" },
  { value: "all", label: "Every sign-in" },
]

/**
 * Settings → Admin → Remote access (plan9 §C): UCCH Connect. The server
 * runs a Cloudflare Tunnel itself, so a phone or another computer can reach
 * it without opening a port; and new devices can be made to wait for
 * approval from one already trusted.
 */
export function AdminConnectSettings() {
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: qk.connect.all,
    queryFn: fetchConnect,
    refetchInterval: (q) => (q.state.data && MOVING.has(q.state.data.status.state) ? 2_000 : 15_000),
  })
  const put = React.useCallback(
    (view: ConnectView) => queryClient.setQueryData(qk.connect.all, view),
    [queryClient],
  )

  if (query.error) {
    return <InlineError>{query.error instanceof Error ? query.error.message : String(query.error)}</InlineError>
  }
  if (!query.data) return <ListRowsSkeleton rows={4} />
  const view = query.data

  return (
    <div className="flex flex-col gap-8">
      <StatusSection view={view} put={put} />
      <TunnelSection key={`${view.settings.mode}:${view.settings.publicHostname}`} view={view} put={put} />
      <ApprovalSection view={view} put={put} />
      <RiskSection />
    </div>
  )
}

function StatusSection({ view, put }: { view: ConnectView; put: (view: ConnectView) => void }) {
  const { busy, error, done, run } = useOutcome()
  const [copied, setCopied] = React.useState(false)
  const { status } = view
  const state = STATE_LABEL[status.state]
  const running = status.state !== "off" && status.state !== "error" && status.state !== "binary_missing"
  const canStart = view.settings.mode !== "off" && !view.refusal

  return (
    <SettingsSection
      icon={GlobeIcon}
      title="Remote access"
      description="Reach this server from a phone or another computer through a Cloudflare Tunnel. No port is opened: the server dials out."
      action={
        <div className="flex items-center gap-2">
          {running && (
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => void run(async () => (put(await stopConnect()), "Remote access is off."))}
            >
              <SquareIcon />
              Stop
            </Button>
          )}
          <Button
            size="sm"
            disabled={busy || !canStart}
            onClick={() =>
              void run(async () => (put(await startConnect()), running ? "Restarting the tunnel." : "Starting the tunnel."))
            }
          >
            {busy ? <Loader2Icon className="animate-spin" /> : running ? <RotateCwIcon /> : <PlayIcon />}
            {running ? "Restart" : "Start"}
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-4 p-4">
        {view.refusal && (
          <p className="text-danger flex items-start gap-2 text-sm" role="alert">
            <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" />
            {REFUSAL[view.refusal]}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <Badge tone={state.tone}>{state.label}</Badge>
          {status.protocol === "http2" && <Badge tone="outline">HTTP/2</Badge>}
          <span className="text-muted-foreground text-xs">
            since {new Date(status.since).toLocaleTimeString(undefined, { timeStyle: "short" })}
          </span>
        </div>
        {status.url && status.state === "connected" && (
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
            <QrCode value={status.url} label="QR code of the public address" className="size-32 shrink-0" />
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <Label htmlFor="connect-url">Public address</Label>
              <div className="flex gap-2">
                <Input id="connect-url" readOnly value={status.url} className="font-mono text-xs" />
                <Button
                  variant="outline"
                  size="icon"
                  aria-label="Copy address"
                  onClick={() =>
                    void navigator.clipboard.writeText(status.url!).then(() => {
                      setCopied(true)
                      setTimeout(() => setCopied(false), 1500)
                    })
                  }
                >
                  {copied ? <CheckIcon /> : <CopyIcon />}
                </Button>
              </div>
              <p className="text-muted-foreground text-xs">
                Open it on the other device and sign in, or use Settings → Account → Devices → Pair a device to sign it in
                with a QR code.
              </p>
            </div>
          </div>
        )}
        {status.lastError && status.state !== "connected" && (
          <p className="text-muted-foreground font-mono text-xs break-all">{status.lastError}</p>
        )}
        <p className="text-muted-foreground text-xs">
          {view.binary
            ? `cloudflared ${view.binary.version ?? ""} at ${view.binary.path}`
            : "cloudflared was not found. Install it on the server or set CLOUDFLARED_PATH."}
        </p>
        {view.remoteSessions > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
            <p className="text-sm">
              {view.remoteSessions === 1
                ? "1 device is signed in through remote access or pairing."
                : `${view.remoteSessions} devices are signed in through remote access or pairing.`}
            </p>
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const count = await signOutRemoteDevices()
                  return count === 1 ? "Signed out 1 remote device." : `Signed out ${count} remote devices.`
                })
              }
            >
              <LogOutIcon />
              Sign out all remote devices
            </Button>
          </div>
        )}
        <p className="text-muted-foreground text-xs">Stopping the tunnel keeps everyone signed in for when it is back.</p>
        <Outcome error={error} done={done} />
      </div>
    </SettingsSection>
  )
}

const REFUSAL: Record<NonNullable<ConnectView["refusal"]>, string> = {
  disabled: "Remote access is turned off on this server for now.",
  dev_auth_bypass:
    "DEV_AUTH_BYPASS is on, so anyone reaching this server would be signed in. Remote access stays off until it is turned off.",
  test_environment: "Remote access does not run in a test environment.",
  no_admin_login: "No server admin can sign in with a password or GitHub yet. Set a password under Account first.",
}

/**
 * A save that may ask for the password once more: setting a tunnel token
 * does, like revealing a stored key.
 */
function useGuardedSave(put: (view: ConnectView) => void) {
  const [askPassword, setAskPassword] = React.useState(false)
  const [password, setPassword] = React.useState("")
  const save = async (patch: ConnectSettingsPatch): Promise<void> => {
    if (askPassword) {
      const result = await reauthenticate(password)
      if (!result.ok) throw new Error(result.error)
    }
    try {
      put(await saveConnect(patch))
      setAskPassword(false)
      setPassword("")
    } catch (e) {
      if (needsReauth(e)) {
        setAskPassword(true)
        throw new Error("Confirm your password, then save again.")
      }
      throw e
    }
  }
  return { save, askPassword, password, setPassword }
}

function TunnelSection({ view, put }: { view: ConnectView; put: (view: ConnectView) => void }) {
  const { busy, error, done, run } = useOutcome()
  const { save, askPassword, password, setPassword } = useGuardedSave(put)
  const locked = new Set(view.envLocked)
  const [mode, setMode] = React.useState<ConnectMode>(view.settings.mode)
  const [hostname, setHostname] = React.useState(view.settings.publicHostname)
  const [token, setToken] = React.useState("")

  const dirty = mode !== view.settings.mode || hostname !== view.settings.publicHostname || token !== ""

  return (
    <SettingsSection
      icon={CloudIcon}
      title="Tunnel"
      description="How the server is reached from outside. Changes apply the next time the tunnel starts."
    >
      <form
        className="flex flex-col gap-4 p-4"
        onSubmit={(event) => {
          event.preventDefault()
          void run(async () => {
            const patch: ConnectSettingsPatch = {}
            if (!locked.has("mode") && mode !== view.settings.mode) patch.mode = mode
            if (!locked.has("publicHostname") && hostname !== view.settings.publicHostname) patch.publicHostname = hostname
            if (!locked.has("tunnelToken") && token) patch.tunnelToken = token
            await save(patch)
            setToken("")
            // Turning it off stops a running tunnel too.
            if (patch.mode === "off" && view.status.state !== "off") put(await stopConnect())
            return "Saved."
          })
        }}
      >
        <div className="grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Mode">
          {MODES.map((option) => (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={mode === option.value}
              disabled={locked.has("mode")}
              onClick={() => setMode(option.value)}
              className={cn(
                "focus-visible:ring-ring rounded-md border p-3 text-left outline-none focus-visible:ring-2 disabled:cursor-not-allowed",
                mode === option.value ? "border-primary bg-accent" : "border-border hover:bg-muted",
              )}
            >
              <span className="block text-sm font-medium">{option.label}</span>
              <span className="text-muted-foreground block text-xs">{option.description}</span>
            </button>
          ))}
        </div>
        {locked.has("mode") && <p className="text-muted-foreground text-xs">The mode is set by CONNECT_MODE on the server.</p>}

        {mode === "named" && (
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="connect-hostname">Public hostname</Label>
              <Input
                id="connect-hostname"
                value={hostname}
                placeholder="ucch.example.com"
                disabled={locked.has("publicHostname")}
                onChange={(event) => setHostname(event.target.value)}
              />
              <p className="text-muted-foreground text-xs">
                The hostname the tunnel serves, as set in the Cloudflare dashboard, pointing at http://localhost and this
                server&apos;s port.
              </p>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="connect-token">Tunnel token</Label>
              <PasswordInput
                id="connect-token"
                value={token}
                autoComplete="off"
                disabled={locked.has("tunnelToken") || !view.encryptionAvailable}
                placeholder={view.hasToken ? "A token is saved. Paste a new one to replace it." : "eyJh…"}
                onChange={(event) => setToken(event.target.value)}
              />
              <p className="text-muted-foreground text-xs">
                {locked.has("tunnelToken")
                  ? "Set by CONNECT_TUNNEL_TOKEN on the server."
                  : view.encryptionAvailable
                    ? "Stored encrypted and never shown again. From Zero Trust → Networks → Tunnels → your tunnel → Install connector."
                    : "Storing a token needs SECRET_KEY on the server; or set CONNECT_TUNNEL_TOKEN instead."}
              </p>
            </div>
          </div>
        )}

        {askPassword && (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="connect-password">Your password</Label>
            <PasswordInput
              id="connect-password"
              value={password}
              autoFocus
              autoComplete="current-password"
              onChange={(event) => setPassword(event.target.value)}
            />
          </div>
        )}
        <div className="flex items-center gap-3">
          <Button type="submit" disabled={busy || !dirty}>
            {busy && <Loader2Icon className="animate-spin" />}
            Save
          </Button>
          <Outcome error={error} done={done} />
        </div>
      </form>
    </SettingsSection>
  )
}

function ApprovalSection({ view, put }: { view: ConnectView; put: (view: ConnectView) => void }) {
  const { busy, error, done, run } = useOutcome()
  const { save } = useGuardedSave(put)
  const on = view.settings.requireDeviceApproval

  return (
    <SettingsSection
      icon={ShieldCheckIcon}
      title="Approve new devices"
      description="A new device that signs in waits, showing a short code, until one of the account's devices approves it under Account → Devices. Devices paired with a QR code are approved already."
      action={
        <Switch
          checked={on}
          disabled={busy}
          aria-label="Require approval for new devices"
          onCheckedChange={(checked) =>
            void run(async () => {
              await save({ requireDeviceApproval: checked })
              return checked ? "New devices now wait for approval." : "New devices are let straight in."
            })
          }
        />
      }
    >
      <div className="flex flex-col gap-3 p-4">
        <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Which sign-ins wait">
          {SCOPES.map((option) => (
            <Button
              key={option.value}
              type="button"
              size="sm"
              role="radio"
              aria-checked={view.settings.approvalScope === option.value}
              variant={view.settings.approvalScope === option.value ? "secondary" : "outline"}
              disabled={busy || !on}
              onClick={() =>
                void run(async () => {
                  await save({ approvalScope: option.value })
                  return "Saved."
                })
              }
            >
              {option.label}
            </Button>
          ))}
        </div>
        <p className="text-muted-foreground text-xs">
          An account with no other signed-in device is let in, since nobody could approve it.
        </p>
        <Outcome error={error} done={done} />
      </div>
    </SettingsSection>
  )
}

function RiskSection() {
  return (
    <SettingsSection icon={TriangleAlertIcon} title="Before you turn it on" description="What remote access changes.">
      <ul className="text-muted-foreground flex list-disc flex-col gap-1.5 p-4 pl-8 text-sm">
        <li>
          Anyone who can sign in from the internet gets what the account gets here, including terminals and agents that
          run on this machine. Use strong passwords, and turn on approval for new devices.
        </li>
        <li>Cloudflare ends the TLS connection at its edge, so traffic is readable to Cloudflare.</li>
        <li>Preview addresses of running apps are not reachable through the tunnel.</li>
        <li>GitHub sign-in returns to the server&apos;s usual address; through the tunnel, sign in with a password or pair the device.</li>
      </ul>
    </SettingsSection>
  )
}
