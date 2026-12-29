import { AccountSettings } from "@/components/account-settings"
import { ApiAccessSettings } from "@/components/api-access-settings"
import { ActivityFeed } from "@/components/activity/activity-feed"
import { AgentPermissionSettings } from "@/components/agent-permission-settings"
import { ComposerGlassSettings } from "@/components/composer-glass-settings"
import { ContextHandoffSettings } from "@/components/context-handoff-settings"
import { ChatViewSettings, CreditsVisibilitySettings, WidgetPromptSettings } from "@/components/chat-view-settings"
import { DefaultSettings } from "@/components/default-settings"
import { CloudSetting } from "@/components/cloud-setting"
import { ComputerChecks } from "@/components/computer-checks"
import { ComputerWorkSettings } from "@/components/computer-work"
import { SessionBranchSettings } from "@/components/session-branch-settings"
import { FontSizeSettings, LineHeightSettings, MobileFontSizeSettings, TreeFontSizeSettings } from "@/components/font-size-settings"
import { KeybindingSettings } from "@/components/keybinding-settings"
import { MyUsage } from "@/components/usage/my-usage"
import { GitProviderSettings } from "@/components/git-provider-settings"
import { ProviderSettings } from "@/components/provider-settings"
import { SkillsPage } from "@/components/skills/skills-page"
import { SkillUsageSettings } from "@/components/skills/skill-usage-settings"
import { SummaryAgentSettings } from "@/components/summary-agent-settings"
import { SyntaxSettings } from "@/components/syntax-settings"
import { ThemePresets } from "@/components/theme-presets"
import { ThemeSettings } from "@/components/theme-settings"
import { TypographySettings } from "@/components/typography-settings"
import { WritingAssistSettings } from "@/components/writing-assist-settings"
import { settingsPageHref, type SettingsPageId } from "@/lib/sections"

/**
 * The body of one Settings page.
 *
 * Which page is a matter of the URL: the sidebar's Settings panel lists them
 * as rows, and the lit one is read off the address bar the same way the rail
 * reads its section -- so there is no tab state to remember. Model-provider
 * keys and git tokens are under `/setting/ai-provider` and
 * `/setting/git-provider`; the application's own pages are under Admin
 * (`AdminPage`).
 */
export function SettingsPage({ page }: { page: SettingsPageId }) {
  switch (page) {
    case "account":
      return (
        <div className="flex flex-col gap-8">
          <CloudSetting title="Account" path={settingsPageHref("account")}>
            <AccountSettings />
          </CloudSetting>
          <ComputerWorkSettings />
          <ComputerChecks />
        </div>
      )
    case "skills":
      return <SkillsPage />
    case "preferences":
      return (
        <div className="flex flex-col gap-8">
          <CloudSetting title="Sessions and default model" path={settingsPageHref("preferences")}>
            <DefaultSettings />
            <SessionBranchSettings />
          </CloudSetting>
          <AgentPermissionSettings />
          <ContextHandoffSettings />
          <SkillUsageSettings />
          <SummaryAgentSettings />
          <ChatViewSettings />
          <WritingAssistSettings />
          <WidgetPromptSettings />
          <CreditsVisibilitySettings />
          <KeybindingSettings />
        </div>
      )
    case "ai-provider":
      return <ProviderSettings />
    case "git-provider":
      return <GitProviderSettings />
    case "api-access":
      return <ApiAccessSettings />
    case "activity":
      // Framed like the project's Activity tab: the feed's toolbar is a
      // full-bleed bar, which needs an edge to sit against.
      return (
        <div className="bg-card flex max-h-[calc(100svh-10rem)] min-h-80 flex-col overflow-hidden rounded-lg border">
          <ActivityFeed source={{ kind: "account" }} />
        </div>
      )
    case "usage":
      return <MyUsage />
    case "appearance":
      return (
        <div className="flex flex-col gap-8">
          <ThemeSettings />
          <SyntaxSettings />
          <ThemePresets />
          <TypographySettings />
          <MobileFontSizeSettings />
          <FontSizeSettings />
          <LineHeightSettings />
          <TreeFontSizeSettings />
          <ComposerGlassSettings />
        </div>
      )
  }
}
