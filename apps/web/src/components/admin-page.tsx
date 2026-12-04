import { AdminServersSettings } from "@/components/admin-servers-settings"
import { AdminUsersSettings } from "@/components/admin-users-settings"
import { ApiKeySettings } from "@/components/api-key-settings"
import { IntegrationSettings } from "@/components/integration-settings"
import { UsageDashboard } from "@/components/usage/usage-dashboard"
import type { AdminPageId } from "@/lib/sections"
import type { Workspace, WorkspaceStorage } from "@/lib/session"

/**
 * The body of one Admin page: the application's settings rather than the
 * person's -- usage and the server's limits, users, servers, integrations
 * and the server's keys. Which page is read off the URL, as Settings' are.
 */
export function AdminPage({
  page,
  workspace,
  storage,
}: {
  page: AdminPageId
  /** The last workspace open: the one Usage reports on. */
  workspace: Workspace | null
  /** Only fetched for the Usage page; null elsewhere. */
  storage: WorkspaceStorage | null
}) {
  switch (page) {
    case "usage":
      // Cost, agent health and the server's capacity and limits, which live
      // only here.
      return workspace ? (
        <UsageDashboard
          workspace={{ id: workspace.id, hash: workspace.hash, kind: workspace.kind, name: workspace.name }}
          storage={storage}
        />
      ) : (
        <p className="text-muted-foreground text-sm">There is no workspace to report on yet.</p>
      )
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
