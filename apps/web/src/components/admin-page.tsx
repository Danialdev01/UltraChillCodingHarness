import { AdminServersSettings } from "@/components/admin-servers-settings"
import { AdminUsersSettings } from "@/components/admin-users-settings"
import { ApiKeySettings } from "@/components/api-key-settings"
import { IntegrationSettings } from "@/components/integration-settings"
import { UsageDashboard } from "@/components/usage/usage-dashboard"
import type { AdminPageId } from "@/lib/sections"
import type { WorkspaceStorage } from "@/lib/session"

/**
 * The body of one Admin page: the application's settings rather than the
 * person's -- usage and the server's limits, users, servers, integrations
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
      return <AdminServersSettings />
    case "integrations":
      return <IntegrationSettings />
    case "api":
      return <ApiKeySettings />
  }
}
