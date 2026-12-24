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
  BellIcon,
  CircleUserRoundIcon,
  CloudIcon,
  CreditCardIcon,
  DownloadIcon,
  EllipsisVerticalIcon,
  LogOutIcon,
  ShieldIcon,
} from "lucide-react"

import { desktopBridge, useDesktopSide } from "@/lib/native-client"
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
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label="Open account menu"
          title={collapsed ? (user.email ? `${user.name} · ${user.email}` : user.name) : undefined}
          className={cn(
            "text-sidebar-foreground hover:bg-sidebar-accent data-popup-open:bg-sidebar-accent focus-visible:ring-focus-ring flex w-full items-center gap-2 rounded-lg p-2 text-left outline-none transition-colors duration-150 focus-visible:ring-2",
            collapsed && "mx-auto size-10 justify-center p-0",
          )}
        >
          <UserAvatar user={user} />
          {!collapsed && (
            <>
              <UserLines user={user} />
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
            {/* TODO: no notifications page exists yet; wire this up once one does. */}
            <DropdownMenuItem disabled>
              <BellIcon />
              Notifications
            </DropdownMenuItem>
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

function UserLines({ user }: { user: SidebarUser }) {
  return (
    <div className="grid min-w-0 flex-1 text-left leading-tight">
      <span className="truncate text-sm font-medium">{user.name}</span>
      {user.email && <span className="text-muted-foreground truncate text-xs">{user.email}</span>}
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
