"use client"

import * as React from "react"
import { InlineError } from "@/components/layout/inline-error"
import { useQuery } from "@tanstack/react-query"
import {
  CheckIcon,
  KeyRoundIcon,
  Loader2Icon,
  LogOutIcon,
  MailIcon,
  MonitorIcon,
  MonitorSmartphoneIcon,
  QrCodeIcon,
  SmartphoneIcon,
  TabletIcon,
  TrashIcon,
  UserRoundIcon,
} from "lucide-react"

import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { PasswordInput } from "@/components/ui/password-input"
import { Label } from "@/components/ui/label"
import { Skeleton } from "@/components/ui/skeleton"
import {
  fetchAccount,
  fetchDevices,
  signOutDevice,
  signOutOtherDevices,
  updateAvatar,
  updateEmail,
  updateName,
  updatePassword,
  type Account,
  type Device,
} from "@/lib/account-api"
import { relativeTime } from "@/lib/stats-format"
import { describeUserAgent, type DeviceKind } from "@/lib/user-agent"
import { Outcome, useOutcome } from "@/components/settings-outcome"
import { fileToAvatar } from "@/lib/avatar-image"
import { qk } from "@/lib/query-keys"
import { useInvalidate } from "@/lib/use-invalidate"
import { SettingsSection } from "@/components/layout/settings-section"
import { PairDeviceDialog } from "@/components/pair-device-dialog"
import { DesktopDevicesSection } from "@/components/desktop-devices-section"
import { approveDevice } from "@/lib/connect-api"

/**
 * The account tab: who you are, how you sign in, and what you look like.
 *
 * Four independent forms rather than one. Each edits a different thing,
 * each fails for different reasons, and each is finished at a different
 * moment -- one Save across all three would report "saved" while the email
 * was refused, or block a picture on an unrelated password mistake.
 */
export function AccountSettings() {
  const invalidate = useInvalidate()
  const [account, setAccount] = React.useState<Account | null>(null)
  const [loadError, setLoadError] = React.useState<string | null>(null)

  const load = React.useCallback(() => {
    fetchAccount()
      .then(setAccount)
      .catch((e: unknown) => setLoadError(e instanceof Error ? e.message : String(e)))
  }, [])
  React.useEffect(() => load(), [load])

  /** The sidebar renders the same profile, so it has to be told too. */
  const refresh = React.useCallback(() => {
    load()
    invalidate(qk.bootstrap())
  }, [load, invalidate])

  if (loadError) {
    return (
      <InlineError>{loadError}</InlineError>
    )
  }
  if (!account) return <AccountSkeleton />

  return (
    <>
      <ProfilePicture account={account} onSaved={refresh} />
      <UsernameSection account={account} onSaved={refresh} />
      <EmailSection account={account} onSaved={refresh} />
      <PasswordSection account={account} onSaved={refresh} />
      <DevicesSection />
      <DesktopDevicesSection />
    </>
  )
}

/**
 * The page before the account arrives: the picture's section with its round
 * avatar, then the three form sections, each a title, a line and a field.
 */
function AccountSkeleton() {
  return (
    <>
      <section className="bg-card rounded-lg border p-4">
        <Skeleton className="h-4 w-32" />
        <Skeleton className="mt-3 h-3.5 w-3/4 max-w-prose" />
        <div className="mt-4 flex items-center gap-4">
          <Skeleton className="size-16 rounded-full" />
          <Skeleton className="h-8 w-28" />
        </div>
      </section>
      {[0, 1, 2].map((i) => (
        <section key={i} className="bg-card rounded-lg border p-4">
          <Skeleton className="h-4" style={{ width: `${20 + i * 6}%` }} />
          <Skeleton className="mt-3 h-3.5 w-2/3 max-w-prose" />
          <Skeleton className="mt-4 h-9 w-full max-w-md" />
        </section>
      ))}
    </>
  )
}

function initials(account: Account): string {
  const source = account.name || account.login || account.email || "?"
  return source
    .split(/[\s@._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]!.toUpperCase())
    .join("")
}

function ProfilePicture({ account, onSaved }: { account: Account; onSaved: () => void }) {
  const { busy, error, done, run } = useOutcome()
  const picker = React.useRef<HTMLInputElement>(null)

  return (
    <SettingsSection icon={UserRoundIcon} title="Profile picture" description={<>Shown beside your name in the sidebar. Cropped to a square and shrunk to{" "}
        {256}px before it is saved, so a photograph straight from a phone is fine.</>} bare>

      <div className="mt-4 flex flex-wrap items-center gap-4">
        <Avatar className="size-16">
          <AvatarImage src={account.avatarUrl ?? undefined} alt="" />
          <AvatarFallback className="text-lg">{initials(account)}</AvatarFallback>
        </Avatar>

        <div className="flex flex-wrap gap-2">
          <input
            ref={picker}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0]
              // Cleared straight away so choosing the same file twice still
              // fires `change`.
              event.target.value = ""
              if (!file) return
              void run(async () => {
                await updateAvatar(await fileToAvatar(file))
                onSaved()
                return "Picture updated."
              })
            }}
          />
          <Button variant="outline" onClick={() => picker.current?.click()} disabled={busy}>
            {busy && <Loader2Icon className="animate-spin" />}
            {account.avatarUrl ? "Replace" : "Upload"}
          </Button>

          {account.avatarUrl && (
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await updateAvatar(null)
                  onSaved()
                  return "Picture removed."
                })
              }
            >
              <TrashIcon />
              Remove
            </Button>
          )}
        </div>
      </div>

      <Outcome error={error} done={done} />
    </SettingsSection>
  )
}

function UsernameSection({ account, onSaved }: { account: Account; onSaved: () => void }) {
  const { busy, error, done, run } = useOutcome()
  const [name, setName] = React.useState(account.name ?? "")

  // Resynced when the account is reloaded, so a save elsewhere -- or the
  // reload after this one -- is reflected rather than sitting behind a
  // stale draft.
  React.useEffect(() => setName(account.name ?? ""), [account.name])
  const changed = name.trim() !== (account.name ?? "")

  return (
    <SettingsSection icon={UserRoundIcon} title="Username" description={<>What you are called in the sidebar and on anything you own. It is not
        how you sign in, so changing it costs nothing and needs no password.</>} bare>

      <form
        className="mt-4 flex max-w-xl flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault()
          void run(async () => {
            const stored = await updateName(name.trim())
            onSaved()
            return stored ? "Username updated." : "Username cleared."
          })
        }}
      >
        <div className="grid gap-1.5">
          <Label htmlFor="account-name">Username</Label>
          <Input
            id="account-name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            autoComplete="nickname"
            maxLength={80}
            // The sign-in identifier, which this is not -- shown so an empty
            // field reads as "you will be called this" rather than as a gap.
            placeholder={account.login ?? "Your name"}
            disabled={busy}
          />
          {!name.trim() && (
            <p className="text-muted-foreground text-xs">
              Left empty, you are shown as {account.login ?? "your account id"}.
            </p>
          )}
        </div>

        <div>
          <Button type="submit" disabled={busy || !changed}>
            {busy && <Loader2Icon className="animate-spin" />}
            Save username
          </Button>
        </div>
      </form>

      <Outcome error={error} done={done} />
    </SettingsSection>
  )
}

function EmailSection({ account, onSaved }: { account: Account; onSaved: () => void }) {
  const { busy, error, done, run } = useOutcome()
  const [email, setEmail] = React.useState(account.email ?? "")
  const [password, setPassword] = React.useState("")

  React.useEffect(() => setEmail(account.email ?? ""), [account.email])
  const changed = email.trim() !== (account.email ?? "")

  return (
    <SettingsSection icon={MailIcon} title="Email" description={<>{account.hasPassword
          ? "The address you sign in with. Changing it needs your current password."
          : "Your address. This account signs in through GitHub, so no password is needed to change it."}</>} bare>

      <form
        className="mt-4 flex max-w-xl flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault()
          void run(async () => {
            await updateEmail(email.trim(), password || null)
            setPassword("")
            onSaved()
            return "Email updated."
          })
        }}
      >
        <div className="grid gap-1.5">
          <Label htmlFor="account-email">Email address</Label>
          <Input
            id="account-email"
            type="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            autoComplete="email"
            placeholder="you@example.com"
            disabled={busy}
          />
        </div>

        {account.hasPassword && (
          <div className="grid gap-1.5">
            <Label htmlFor="account-email-password">Current password</Label>
            <PasswordInput
              id="account-email-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete="current-password"
              disabled={busy}
            />
          </div>
        )}

        <div>
          <Button
            type="submit"
            disabled={busy || !changed || !email.trim() || (account.hasPassword && !password)}
          >
            {busy && <Loader2Icon className="animate-spin" />}
            Change email
          </Button>
        </div>
      </form>

      <Outcome error={error} done={done} />
    </SettingsSection>
  )
}

function PasswordSection({ account, onSaved }: { account: Account; onSaved: () => void }) {
  const { busy, error, done, run } = useOutcome()
  const [current, setCurrent] = React.useState("")
  const [next, setNext] = React.useState("")
  const [confirm, setConfirm] = React.useState("")

  // Checked here as well as on the server so the mistake is caught before a
  // round trip -- and it is the one mistake the server cannot catch, since
  // it is only ever sent one of the two.
  const mismatch = confirm.length > 0 && next !== confirm
  const tooShort = next.length > 0 && next.length < 8

  return (
    <SettingsSection icon={KeyRoundIcon} title={<>{account.hasPassword ? "Password" : "Set a password"}</>} description={<>{account.hasPassword
          ? "Changing your password signs out every other device. This one stays signed in."
          : "This account signs in through GitHub. Setting a password adds a second way in; it does not remove the first."}</>} bare>

      <form
        className="mt-4 flex max-w-xl flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault()
          void run(async () => {
            await updatePassword(current || null, next)
            setCurrent("")
            setNext("")
            setConfirm("")
            onSaved()
            return account.hasPassword
              ? "Password changed. Other devices have been signed out."
              : "Password set."
          })
        }}
      >
        {account.hasPassword && (
          <div className="grid gap-1.5">
            <Label htmlFor="account-current-password">Current password</Label>
            <PasswordInput
              id="account-current-password"
              value={current}
              onChange={(event) => setCurrent(event.target.value)}
              autoComplete="current-password"
              disabled={busy}
            />
          </div>
        )}

        <div className="grid gap-1.5">
          <Label htmlFor="account-new-password">New password</Label>
          <PasswordInput
            id="account-new-password"
            value={next}
            onChange={(event) => setNext(event.target.value)}
            autoComplete="new-password"
            aria-invalid={tooShort}
            disabled={busy}
          />
          <p className="text-muted-foreground text-xs">
            At least 8 characters. Length is the only rule: a passphrase beats a short password
            with punctuation in it.
          </p>
        </div>

        <div className="grid gap-1.5">
          <Label htmlFor="account-confirm-password">Repeat new password</Label>
          <PasswordInput
            id="account-confirm-password"
            value={confirm}
            onChange={(event) => setConfirm(event.target.value)}
            autoComplete="new-password"
            aria-invalid={mismatch}
            disabled={busy}
          />
          {mismatch && <p className="text-destructive text-xs">These two do not match.</p>}
        </div>

        <div>
          <Button
            type="submit"
            disabled={
              busy ||
              next.length < 8 ||
              next !== confirm ||
              (account.hasPassword && !current)
            }
          >
            {busy && <Loader2Icon className="animate-spin" />}
            {account.hasPassword ? "Change password" : "Set password"}
          </Button>
        </div>
      </form>

      <Outcome error={error} done={done} />
    </SettingsSection>
  )
}

const DEVICE_ICONS: Record<DeviceKind, React.ComponentType<{ className?: string }>> = {
  desktop: MonitorIcon,
  mobile: SmartphoneIcon,
  tablet: TabletIcon,
  unknown: MonitorSmartphoneIcon,
}

/**
 * Every browser signed in to this account, and a way to sign any of them
 * out. Loads on its own so the forms above are not held up by it.
 *
 * Also where another device is paired (a QR code, plan9 §D), and where a new
 * device the approval gate holds back is let in or turned away (§E). A new
 * one appears here live: the server's `devices` notice refetches the list.
 */
function DevicesSection() {
  const { busy, error, done, run } = useOutcome()
  const query = useQuery({ queryKey: qk.devices.all, queryFn: fetchDevices })
  const devices = query.data ?? null
  const loadError = query.error ? (query.error instanceof Error ? query.error.message : String(query.error)) : null
  const { refetch } = query
  const load = React.useCallback(async () => {
    await refetch()
  }, [refetch])
  /** The row whose sign-out is in flight, for its own spinner. */
  const [pending, setPending] = React.useState<string | null>(null)
  const [pairing, setPairing] = React.useState(false)

  const others = devices?.filter((device) => !device.current && !device.pending).length ?? 0

  return (
    <SettingsSection
      icon={MonitorSmartphoneIcon}
      title="Devices"
      description="Every browser signed in to this account. Signing one out ends its session at once; it has to sign in again to come back."
      action={
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => setPairing(true)}>
            <QrCodeIcon />
            Pair a device
          </Button>
          {others > 0 && (
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  setPending("others")
                  try {
                    const count = await signOutOtherDevices()
                    await load()
                    return count === 1 ? "Signed out 1 other device." : `Signed out ${count} other devices.`
                  } finally {
                    setPending(null)
                  }
                })
              }
            >
              {pending === "others" ? <Loader2Icon className="animate-spin" /> : <LogOutIcon />}
              Sign out all others
            </Button>
          )}
        </div>
      }
    >
      <PairDeviceDialog open={pairing} onOpenChange={setPairing} onPaired={() => void load()} />
      {loadError ? (
        <div className="p-4">
          <InlineError>{loadError}</InlineError>
        </div>
      ) : !devices ? (
        [0, 1].map((i) => (
          <div key={i} className="flex items-center gap-3 px-4 py-3">
            <Skeleton className="size-8 rounded-md" />
            <div className="flex-1">
              <Skeleton className="h-3.5 w-40" />
              <Skeleton className="mt-1.5 h-3 w-56" />
            </div>
          </div>
        ))
      ) : devices.length === 0 ? (
        <p className="text-muted-foreground px-4 py-3 text-sm">No signed-in devices.</p>
      ) : (
        devices.map((device) => {
          const described = describeUserAgent(device.userAgent)
          const Icon = DEVICE_ICONS[described.kind]
          return (
            <div key={device.id} className="flex items-center gap-3 px-4 py-3">
              <div className="bg-muted text-muted-foreground flex size-8 shrink-0 items-center justify-center rounded-md">
                <Icon className="size-4" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
                  <span className="truncate">{described.label}</span>
                  {device.current && <Badge tone="active">This device</Badge>}
                  {device.pending && <Badge tone="warning">Waiting for approval</Badge>}
                  {device.via === "connect" && <Badge tone="outline">via remote access</Badge>}
                  {device.via === "pairing" && <Badge tone="outline">via pairing</Badge>}
                </div>
                <p className="text-muted-foreground truncate text-xs">
                  {device.pending && device.approvalCode
                    ? [`shows code ${device.approvalCode}`, device.ip].filter(Boolean).join(" · ")
                    : [
                        device.ip,
                        device.current ? "Active now" : `Active ${relativeTime(device.lastSeenAt)}`,
                        `signed in ${new Date(device.createdAt).toLocaleDateString(undefined, { dateStyle: "medium" })}`,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                </p>
              </div>
              {device.pending && (
                <Button
                  size="sm"
                  disabled={busy}
                  aria-label={`Approve ${described.label}`}
                  onClick={() =>
                    void run(async () => {
                      setPending(`approve:${device.id}`)
                      try {
                        await approveDevice(device.id)
                        await load()
                        return `Approved ${described.label}.`
                      } finally {
                        setPending(null)
                      }
                    })
                  }
                >
                  {pending === `approve:${device.id}` ? <Loader2Icon className="animate-spin" /> : <CheckIcon />}
                  Approve
                </Button>
              )}
              {!device.current && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  aria-label={`${device.pending ? "Deny" : "Sign out"} ${described.label}`}
                  onClick={() =>
                    void run(async () => {
                      setPending(device.id)
                      try {
                        await signOutDevice(device.id)
                        await load()
                        return device.pending ? `Turned ${described.label} away.` : `Signed out ${described.label}.`
                      } finally {
                        setPending(null)
                      }
                    })
                  }
                >
                  {pending === device.id ? <Loader2Icon className="animate-spin" /> : <LogOutIcon />}
                  {device.pending ? "Deny" : "Sign out"}
                </Button>
              )}
            </div>
          )
        })
      )}
      {(error || done) && (
        <div className="px-4 pb-3">
          <Outcome error={error} done={done} />
        </div>
      )}
    </SettingsSection>
  )
}
