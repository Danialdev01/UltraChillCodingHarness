import { AccountSettings } from "@/components/account-settings"
import { ActivityFeed } from "@/components/activity/activity-feed"
import { AgentPermissionSettings } from "@/components/agent-permission-settings"
import { ApiKeySettings } from "@/components/api-key-settings"
import { ChatViewSettings, CreditsVisibilitySettings, WidgetPromptSettings } from "@/components/chat-view-settings"
import { DefaultSettings } from "@/components/default-settings"
import { FontSizeSettings, LineHeightSettings, TreeFontSizeSettings } from "@/components/font-size-settings"
import { KeybindingSettings } from "@/components/keybinding-settings"
import { GitProviderSettings } from "@/components/git-provider-settings"
import { AdminUsersSettings } from "@/components/admin-users-settings"
import { AdminServersSettings } from "@/components/admin-servers-settings"
import { IntegrationSettings } from "@/components/integration-settings"
import { ProviderSettings } from "@/components/provider-settings"
import { SyntaxSettings } from "@/components/syntax-settings"
import { ThemePresets } from "@/components/theme-presets"
import { ThemeSettings } from "@/components/theme-settings"
import { UsageDashboard } from "@/components/usage/usage-dashboard"
import type { Workspace, WorkspaceStorage } from "@/lib/session"
import type { SettingsPageId } from "@/lib/sections"

/**
 * The body of one Settings page.
 *
 * Which page is a matter of the URL: the sidebar's Settings panel lists them
 * as rows, and the lit one is read off the address bar the same way the rail
 * reads its section -- so there is no tab state to remember, and a link to
 * `/setting/api` lands on API keys (Resend) by itself; model-provider keys
 * and git tokens are under `/setting/ai-provider` and
 * `/setting/git-provider`.
 */
export function SettingsPage({
  page,
  workspace,
  storage,
  projects,
}: {
  page: SettingsPageId
  /** The last workspace open: the one Usage reports on. */
  workspace: Workspace | null
  /** Only fetched for the Usage page; null elsewhere. */
  storage: WorkspaceStorage | null
  /** The active workspace's projects: a sign-in terminal needs one to publish on. */
  projects: { id: string; name: string }[]
}) {
  switch (page) {
    case "account":
      return <AccountSettings />
    case "preferences":
      return (
        <div className="flex flex-col gap-8">
          <DefaultSettings />
          <AgentPermissionSettings />
          <ChatViewSettings />
          <WidgetPromptSettings />
          <CreditsVisibilitySettings />
          <KeybindingSettings />
          <FontSizeSettings />
          <LineHeightSettings />
          <TreeFontSizeSettings />
        </div>
      )
    case "api":
      return <ApiKeySettings />
    case "ai-provider":
      return <ProviderSettings projects={projects} />
    case "git-provider":
      return <GitProviderSettings />
    case "usage":
      // Settings → Admin: cost, agent health and the server's capacity and
      // limits, which live only here.
      return workspace ? (
        <UsageDashboard
          workspace={{ id: workspace.id, hash: workspace.hash, kind: workspace.kind, name: workspace.name }}
          storage={storage}
        />
      ) : (
        <p className="text-muted-foreground text-sm">There is no workspace to report on yet.</p>
      )
    case "integrations":
      return <IntegrationSettings />
    case "users":
      return <AdminUsersSettings />
    case "servers":
      return <AdminServersSettings />
    case "activity":
      // Framed like the project's Activity tab: the feed's toolbar is a
      // full-bleed bar, which needs an edge to sit against.
      return (
        <div className="bg-card flex max-h-[calc(100svh-10rem)] min-h-80 flex-col overflow-hidden rounded-lg border">
          <ActivityFeed source={{ kind: "account" }} />
        </div>
      )
    case "theme":
      return (
        <div className="flex flex-col gap-8">
          <ThemeSettings />
          <SyntaxSettings />
          <ThemePresets />
        </div>
      )
  }
}
