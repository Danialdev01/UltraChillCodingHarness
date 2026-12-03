"use client"

import * as React from "react"
import { CheckIcon, Loader2Icon, ShieldAlertIcon, XIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { fetchDevices, signOutDevice, type Device } from "@/lib/account-api"
import { approveDevice } from "@/lib/connect-api"
import { useLiveResource } from "@/lib/realtime"
import { describeUserAgent } from "@/lib/user-agent"

/**
 * A new device is waiting to be let in (plan9 §E4): the server's `devices`
 * notice reaches every tab of the account, and this asks there and then,
 * wherever in the app the person is. Nothing is fetched until a notice
 * arrives, so an ordinary page load costs nothing.
 */
export function DeviceApprovalPrompt() {
  const [waiting, setWaiting] = React.useState<Device[]>([])
  const [busy, setBusy] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)

  const refresh = React.useCallback(() => {
    void fetchDevices()
      .then((devices) => setWaiting(devices.filter((device) => device.pending)))
      .catch(() => {})
  }, [])
  useLiveResource("devices", refresh)

  const device = waiting[0]
  if (!device) return null
  const described = describeUserAgent(device.userAgent)

  const act = async (work: () => Promise<void>, key: string) => {
    setBusy(key)
    setError(null)
    try {
      await work()
      refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div
      role="alertdialog"
      aria-labelledby="device-approval-title"
      className="bg-popover text-popover-foreground fixed right-4 bottom-4 z-50 flex w-80 flex-col gap-3 rounded-lg border p-4 shadow-lg"
    >
      <div className="flex items-start gap-3">
        <ShieldAlertIcon className="text-warning mt-0.5 size-5 shrink-0" />
        <div className="min-w-0">
          <p id="device-approval-title" className="text-sm font-medium">
            A new device wants to sign in
          </p>
          <p className="text-muted-foreground text-xs">
            {[described.label, device.ip].filter(Boolean).join(" · ")}
            {device.approvalCode && (
              <>
                {" "}
                · shows <span className="text-foreground font-mono">{device.approvalCode}</span>
              </>
            )}
          </p>
        </div>
      </div>
      <p className="text-muted-foreground text-xs">Approve it only if it is you, on a device showing that code.</p>
      {error && <p className="text-danger text-xs">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={busy !== null}
          onClick={() => void act(() => signOutDevice(device.id), "deny")}
        >
          {busy === "deny" ? <Loader2Icon className="animate-spin" /> : <XIcon />}
          Deny
        </Button>
        <Button size="sm" disabled={busy !== null} onClick={() => void act(() => approveDevice(device.id), "approve")}>
          {busy === "approve" ? <Loader2Icon className="animate-spin" /> : <CheckIcon />}
          Approve
        </Button>
      </div>
    </div>
  )
}
