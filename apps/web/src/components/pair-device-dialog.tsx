"use client"

import * as React from "react"
import { CheckIcon, CopyIcon, Loader2Icon, QrCodeIcon, TriangleAlertIcon } from "lucide-react"
import type { PairingAccess } from "@ucch/protocol"

import { InlineError } from "@/components/layout/inline-error"
import { QrCode } from "@/components/qr-code"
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
import { PasswordInput } from "@/components/ui/password-input"
import { reauthenticate } from "@/lib/api-keys"
import { cancelPairing, createPairing, fetchPairing, needsReauth, type Pairing } from "@/lib/connect-api"
import { cn } from "@/lib/utils"

const ACCESS: { value: PairingAccess; label: string; description: string }[] = [
  { value: "full", label: "Full access", description: "Everything this device can do." },
  { value: "read", label: "Read only", description: "Look, but change nothing." },
]

/** Seconds left until `iso`, never below zero. */
function secondsUntil(iso: string): number {
  return Math.max(0, Math.round((new Date(iso).getTime() - Date.now()) / 1000))
}

/**
 * Pairing a device (plan9 §D): a one-time link, shown as a QR code, that
 * signs another phone or computer in to this account. It works once and for
 * five minutes. While it is open, the dialog waits for it to be used.
 */
export function PairDeviceDialog({
  open,
  onOpenChange,
  onPaired,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onPaired: () => void
}) {
  const [access, setAccess] = React.useState<PairingAccess>("full")
  const [label, setLabel] = React.useState("")
  const [password, setPassword] = React.useState("")
  const [askPassword, setAskPassword] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [pairing, setPairing] = React.useState<Pairing | null>(null)
  const [paired, setPaired] = React.useState(false)
  const [left, setLeft] = React.useState(0)
  const [copied, setCopied] = React.useState(false)

  // Each opening starts over.
  React.useEffect(() => {
    if (!open) return
    setAccess("full")
    setLabel("")
    setPassword("")
    setAskPassword(false)
    setError(null)
    setPairing(null)
    setPaired(false)
  }, [open])

  // The countdown, and waiting for the link to be used.
  React.useEffect(() => {
    if (!pairing || paired) return
    setLeft(secondsUntil(pairing.expiresAt))
    const tick = setInterval(() => setLeft(secondsUntil(pairing.expiresAt)), 1000)
    const poll = setInterval(() => {
      void fetchPairing(pairing.id)
        .then((state) => {
          if (state.usedAt) {
            setPaired(true)
            onPaired()
          }
        })
        .catch(() => {})
    }, 2000)
    return () => {
      clearInterval(tick)
      clearInterval(poll)
    }
  }, [pairing, paired, onPaired])

  async function make() {
    setBusy(true)
    setError(null)
    try {
      if (askPassword) {
        const result = await reauthenticate(password)
        if (!result.ok) {
          setError(result.error)
          return
        }
      }
      setPairing(await createPairing(access, label.trim() || undefined))
    } catch (e) {
      if (needsReauth(e)) {
        setAskPassword(true)
        setError(null)
      } else {
        setError(e instanceof Error ? e.message : String(e))
      }
    } finally {
      setBusy(false)
    }
  }

  function close(next: boolean) {
    // An unused link is cancelled rather than left to expire.
    if (!next && pairing && !paired && left > 0) void cancelPairing(pairing.id).catch(() => {})
    onOpenChange(next)
  }

  const expired = pairing !== null && !paired && left === 0
  const minutes = Math.floor(left / 60)
  const seconds = String(left % 60).padStart(2, "0")

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Pair a device</DialogTitle>
          <DialogDescription>
            {pairing
              ? "Scan the code with the other device's camera, or open the link on it."
              : "Make a one-time link that signs another phone or computer in to this account."}
          </DialogDescription>
        </DialogHeader>

        {!pairing ? (
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault()
              void make()
            }}
          >
            <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Access">
              {ACCESS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={access === option.value}
                  onClick={() => setAccess(option.value)}
                  className={cn(
                    "focus-visible:ring-ring rounded-md border p-3 text-left outline-none focus-visible:ring-2",
                    access === option.value ? "border-primary bg-accent" : "border-border hover:bg-muted",
                  )}
                >
                  <span className="block text-sm font-medium">{option.label}</span>
                  <span className="text-muted-foreground block text-xs">{option.description}</span>
                </button>
              ))}
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="pair-label">Name (optional)</Label>
              <Input
                id="pair-label"
                value={label}
                maxLength={64}
                placeholder="My phone"
                onChange={(event) => setLabel(event.target.value)}
              />
            </div>
            {askPassword && (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="pair-password">Your password</Label>
                <PasswordInput
                  id="pair-password"
                  value={password}
                  autoFocus
                  autoComplete="current-password"
                  onChange={(event) => setPassword(event.target.value)}
                />
                <p className="text-muted-foreground text-xs">A full-access link needs your password once more.</p>
              </div>
            )}
            {error && <InlineError>{error}</InlineError>}
            <DialogFooter>
              <Button type="submit" disabled={busy || (askPassword && !password)}>
                {busy ? <Loader2Icon className="animate-spin" /> : <QrCodeIcon />}
                Make link
              </Button>
            </DialogFooter>
          </form>
        ) : paired ? (
          <div className="flex flex-col items-center gap-3 py-6 text-center">
            <div className="bg-success-soft text-success flex size-10 items-center justify-center rounded-full">
              <CheckIcon className="size-5" />
            </div>
            <p className="text-sm font-medium">Paired. The other device is signed in.</p>
            <Button variant="outline" onClick={() => onOpenChange(false)}>
              Done
            </Button>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-4">
            {expired ? (
              // A dead code is not drawn at all: a camera would still read it.
              <div className="bg-muted text-muted-foreground flex size-56 items-center justify-center rounded-md text-sm">
                Expired
              </div>
            ) : (
              <QrCode value={pairing.url} label="QR code of the pairing link" className="size-56" />
            )}
            {!pairing.reachableRemotely && (
              <p className="text-warning flex items-start gap-2 text-xs">
                <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
                This link points at a local address, so it only works on this machine or network. Turn on remote access
                under Settings → Admin → Remote access to pair from anywhere.
              </p>
            )}
            <div className="flex w-full gap-2">
              <Input readOnly value={pairing.url} aria-label="Pairing link" className="font-mono text-xs" />
              <Button
                variant="outline"
                size="icon"
                aria-label="Copy link"
                onClick={() =>
                  void navigator.clipboard.writeText(pairing.url).then(() => {
                    setCopied(true)
                    setTimeout(() => setCopied(false), 1500)
                  })
                }
              >
                {copied ? <CheckIcon /> : <CopyIcon />}
              </Button>
            </div>
            <p className="text-muted-foreground text-xs" aria-live="polite">
              {expired
                ? "This link has expired."
                : `${pairing.access === "full" ? "Full access" : "Read only"} · works once · expires in ${minutes}:${seconds}`}
            </p>
            <DialogFooter className="w-full">
              {expired ? (
                <Button onClick={() => setPairing(null)}>Make a new link</Button>
              ) : (
                <Button variant="outline" onClick={() => close(false)}>
                  Cancel link
                </Button>
              )}
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
