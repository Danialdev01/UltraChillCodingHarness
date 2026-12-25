"use client"

import { useSyncExternalStore } from "react"
import {
  Avatar,
  AvatarFallback,
  AvatarImage,
} from "@/components/ui/avatar"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { useSidebar } from "@/components/ui/sidebar"
import {
  CircleUserRoundIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CloudIcon,
  CreditCardIcon,
  DownloadIcon,
  EllipsisVerticalIcon,
  LogOutIcon,
  RefreshCwIcon,
  ShieldIcon,
} from "lucide-react"

import { desktopBridge, useAppUpdates, useDesktopSide, type UpdateStatus } from "@/lib/native-client"
import { canInstall, clearPageCache, promptInstall, subscribeInstall } from "@/lib/pwa"
import { clearUserCache } from "@/lib/query-client"
import { ADMIN, settingsPageHref } from "@/lib/sections"
import { cn } from "@/lib/utils"
import { TransitionLink } from "@/lib/view-transitions"
import { useMe } from "@/lib/workspace-context"

export interface SidebarUser {
  name: string
  email: string
  /** Absent when no picture is set; the initials stand in for it. */
  avatar?: string
}

/**
 * The account, as a full-width bar under both sidebar columns: avatar, name
 * and email, opening the account menu upwards.
 *
 * Collapsed to the rail, only the avatar is left, centred at the rail's
 * width, and the menu opens to its right instead -- above it there is only
 * the usage gauge to cover. The width change rides the sidebar's own
 * transition; the text is simply hidden, not animated separately.
 */
export function SidebarUserFooter({ user }: { user: SidebarUser }) {
  const { state, isMobile } = useSidebar()
  // The phone drawer is always the full panel, whatever the desktop state.
  const collapsed = state === "collapsed" && !isMobile
  // Offered only while the browser says the app can be installed: never in
  // an installed window, and not in browsers without the prompt at all.
  const installable = useSyncExternalStore(subscribeInstall, canInstall, () => false)
  // On this computer's page of UCCH Native the account is still the cloud's: its pages open there.
  const desktop = useDesktopSide() === "local"
  // An admin of the application gets Admin where Billing would be.
  const isServerAdmin = useMe()?.isServerAdmin ?? false
  const updates = useAppUpdates()
  // With the menu closed the bar carries the update, so its progress is never out of sight.
  const updateNote = updates && updates.status.state !== "idle" ? updateText(updates.status) : null
  const accountTitle = user.email ? `${user.name} · ${user.email}` : user.name

  async function onLogout() {
    // The session cookie is HttpOnly, so it can only be cleared by the server.
    await fetch("/api/auth/logout", { method: "POST", credentials: "include" })
    await clearUserCache()
    await clearPageCache()
    // A full load: nothing of this account's router state or cache survives.
    window.location.replace("/login")
  }

  return (
    <div className={cn("border-sidebar-border shrink-0 border-t p-2", collapsed && "px-0")}>
      <DropdownMenu
        onOpenChange={(open) => {
          // An outcome that has been read makes way for the email again.
          if (!open && updates && ["current", "updated", "error"].includes(updates.status.state)) updates.clear()
        }}
      >
        <DropdownMenuTrigger
          aria-label="Open account menu"
          title={collapsed ? (updateNote ?? accountTitle) : undefined}
          className={cn(
            "text-sidebar-foreground hover:bg-sidebar-accent data-popup-open:bg-sidebar-accent focus-visible:ring-focus-ring flex w-full items-center gap-2 rounded-lg p-2 text-left outline-none transition-colors duration-150 focus-visible:ring-2",
            collapsed && "mx-auto size-10 justify-center p-0",
          )}
        >
          <UserAvatar user={user} />
          {!collapsed && (
            <>
              <UserLines user={user} note={updateNote} />
              <EllipsisVerticalIcon className="text-muted-foreground ml-auto size-4 shrink-0" aria-hidden />
            </>
          )}
        </DropdownMenuTrigger>
        <DropdownMenuContent
          // Base UI sizes the popup to its trigger (--anchor-width); the floor
          // keeps it readable from the avatar alone, collapsed.
          className="min-w-56 rounded-lg"
          side={collapsed ? "right" : "top"}
          align={collapsed ? "end" : "start"}
          sideOffset={8}
        >
          <DropdownMenuGroup>
            <DropdownMenuLabel className="p-0 font-normal">
              <div className="flex items-center gap-2 px-1 py-1.5 text-left">
                <UserAvatar user={user} />
                <UserLines user={user} />
              </div>
            </DropdownMenuLabel>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            {/* A link rather than a click handler: the account page has an
                address, so it should open in a new tab like any other. */}
            {desktop ? (
              <DropdownMenuItem onClick={() => void desktopBridge()?.openAccount?.(settingsPageHref("account"))}>
                <CircleUserRoundIcon />
                Account
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem render={<TransitionLink href={settingsPageHref("account")} />}>
                <CircleUserRoundIcon />
                Account
              </DropdownMenuItem>
            )}
            {desktop ? null : isServerAdmin ? (
              <DropdownMenuItem render={<TransitionLink href={ADMIN.entry} />}>
                <ShieldIcon />
                Admin settings
              </DropdownMenuItem>
            ) : (
              // TODO: no billing page exists yet; wire this up once one does.
              <DropdownMenuItem disabled>
                <CreditCardIcon />
                Billing
              </DropdownMenuItem>
            )}
            {updates && <UpdateItem status={updates.status} onRun={updates.run} />}
            {installable && (
              <DropdownMenuItem onClick={() => void promptInstall()}>
                <DownloadIcon />
                Install app
              </DropdownMenuItem>
            )}
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          {desktop ? (
            // Signing out is the cloud's to do; doing it there hides this computer's projects.
            <DropdownMenuItem onClick={() => void desktopBridge()?.openAccount?.()}>
              <CloudIcon />
              Go to the cloud
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem onClick={onLogout}>
              <LogOutIcon />
              Log out
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

function UserAvatar({ user }: { user: SidebarUser }) {
  return (
    <Avatar className="size-8 rounded-lg after:rounded-lg">
      <AvatarImage src={user.avatar} alt="" className="rounded-lg" />
      <AvatarFallback className="bg-accent-soft text-accent-strong rounded-lg text-[11px] font-semibold">
        {initials(user.name)}
      </AvatarFallback>
    </Avatar>
  )
}

/** What the update is doing, in one line. */
function updateText(status: Exclude<UpdateStatus, { state: "idle" }>): string {
  switch (status.state) {
    case "checking": return "Checking for updates…"
    case "current": return `Up to date · ${status.version}`
    case "downloading": return `Downloading update · ${status.percent}%`
    case "installing": return "Installing update…"
    case "waiting": return "Update installs when the agent finishes"
    case "updated": return `Updated to ${status.version}`
    case "restart": return `Restart to install ${status.version}`
    case "error": return status.message
  }
}

/** Checks for an app update and shows how it goes. The menu stays open: the answer appears in place. */
function UpdateItem({ status, onRun }: { status: UpdateStatus; onRun: () => void }) {
  const { state } = status
  const busy = state === "checking" || state === "downloading" || state === "installing"
  const Icon = state === "current" || state === "updated" ? CircleCheckIcon : state === "error" ? CircleAlertIcon : RefreshCwIcon
  return (
    <DropdownMenuItem closeOnClick={false} aria-disabled={busy} onClick={() => !busy && onRun()} className="items-start">
      <Icon className={cn("mt-0.5", busy && "motion-safe:animate-spin")} />
      <span className="grid min-w-0 flex-1 gap-0.5">
        {state === "restart" ? "Restart to update" : "Check updates"}
        <span role="status" className="text-muted-foreground max-w-56 text-xs empty:hidden">
          {state === "idle" ? null : updateText(status)}
        </span>
        {state === "downloading" && (
          <span
            role="progressbar"
            aria-label="Update download"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={status.percent}
            className="bg-border my-1 h-1 overflow-hidden rounded-full"
          >
            <span className="bg-primary block h-full rounded-full" style={{ width: `${status.percent}%` }} />
          </span>
        )}
      </span>
    </DropdownMenuItem>
  )
}

function UserLines({ user, note }: { user: SidebarUser; note?: string | null }) {
  const second = note ?? user.email
  return (
    <div className="grid min-w-0 flex-1 text-left leading-tight">
      <span className="truncate text-sm font-medium">{user.name}</span>
      {second && <span className="text-muted-foreground truncate text-xs">{second}</span>}
    </div>
  )
}

/** "Danial Irfan" -> "DI": the first letters of the first two words. */
function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return "?"
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase()
  return (parts[0]![0]! + parts[1]![0]!).toUpperCase()
}
