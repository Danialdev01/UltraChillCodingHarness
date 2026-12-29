import { AdminServersSettings } from "@/components/admin-servers-settings"
import { ServerHostCards } from "@/components/usage/server-host-cards"
import { AdminUsersSettings } from "@/components/admin-users-settings"
import { ApiKeySettings } from "@/components/api-key-settings"
import { IntegrationSettings } from "@/components/integration-settings"
import { ServerAddressSettings } from "@/components/server-address-settings"
import { UsageDashboard } from "@/components/usage/usage-dashboard"
import type { AdminPageId } from "@/lib/sections"
import type { WorkspaceStorage } from "@/lib/session"

/**
 * The body of one Admin page: the application's settings rather than the
 * person's -- usage and the server's limits, users, servers (with Docker
 * and the live-metrics URL), integrations
 * and the server's keys. Which page is read off the URL, as Settings' are.
 */
export function AdminPage({
  page,
  storage,
}: {
  page: AdminPageId
  /** Only fetched for the Usage page; null elsewhere. */
  storage: WorkspaceStorage | null
}) {
  switch (page) {
    case "usage":
      // Cost, agent health and the server's capacity and limits, which live
      // only here.
      return <UsageDashboard storage={storage} />
    case "users":
      return <AdminUsersSettings />
    case "servers":
      // The fleet, then this server's own Docker host and live-metrics URL.
      return (
        <div className="flex flex-col gap-8">
          <AdminServersSettings />
          <ServerHostCards />
        </div>
      )
    case "integrations":
      return (
        <div className="flex flex-col gap-8">
          <ServerAddressSettings />
          <IntegrationSettings />
        </div>
      )
    case "api":
      return <ApiKeySettings />
  }
}
