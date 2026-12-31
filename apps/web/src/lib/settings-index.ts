import type { LucideIcon } from "lucide-react";

import {
  adminPageById,
  adminPageHref,
  settingsPageById,
  settingsPageHref,
  workspaceSettingsPageById,
  workspaceSettingsPageHref,
  type AdminPageId,
  type SettingsPageId,
  type WorkspaceSettingsPageId,
} from "@/lib/sections";

/**
 * Every settings page, in the groups the settings nav shows them in.
 *
 * Account settings (`/setting/{id}`) follow the person; workspace settings
 * (`/{ws}/workspace-settings/{id}`) belong to the workspace; Admin
 * (`/admin/{id}`) is the application's, for an admin of it. The nav lists
 * only the tree it is in (`settingsGroups`); the command palette lists all.
 */
export type SettingsEntry =
  | { scope: "account"; id: SettingsPageId; keywords: string }
  | { scope: "workspace"; id: WorkspaceSettingsPageId; keywords: string }
  | { scope: "admin"; id: AdminPageId; keywords: string };

export type SettingsScope = SettingsEntry["scope"];

export interface SettingsGroup {
  label: string | null;
  entries: readonly SettingsEntry[];
  /** Listed only to an admin of the application (`me.isServerAdmin`). */
  adminOnly?: boolean;
  /** Listed only in UCCH Native. */
  inAppOnly?: boolean;
}

/** Who is looking: decides whether the admin-only groups are listed. */
export interface SettingsViewer {
  isServerAdmin?: boolean;
  /** In UCCH Native, new enough to show this computer's page. */
  inApp?: boolean;
}

const ACCOUNT_GROUPS: readonly SettingsGroup[] = [
  {
    label: "Account",
    entries: [
      { scope: "account", id: "account", keywords: "profile name email avatar password github sign in devices sessions sign out logout" },
      { scope: "account", id: "skills", keywords: "skills skill instructions SKILL.md prompts enable disable usage used import folder trigger audit approve permission auto commands" },
      {
        scope: "account",
        id: "preferences",
        keywords: "general default model permission mode access auto handoff handover compact compaction context window threshold percent keybindings shortcuts vim chat view transcript debug diff commands widget follow-up sendprompt summary agent commit message brain ai generate credits balance hide hidden eye openrouter anonrouter",
      },
      {
        scope: "account",
        id: "appearance",
        keywords: "appearance theme colour color accent hue dark light system contrast syntax presets palette font size editor line height tree file sidebar glass blur opacity translucent composer chat input",
      },
      { scope: "account", id: "activity", keywords: "activity log audit history" },
      { scope: "account", id: "usage", keywords: "my usage ai tokens cost requests models codex claude openrouter anonrouter" },
    ],
  },
  {
    label: "This computer",
    inAppOnly: true,
    entries: [
      { scope: "account", id: "this-device", keywords: "this device computer native desktop local projects folders permission allow work sync sign in connection check doctor" },
    ],
  },
  {
    label: "Provider",
    entries: [
      { scope: "account", id: "ai-provider", keywords: "providers ai claude codex sign in login cli token custom api keys openrouter anonrouter model keys" },
      { scope: "account", id: "git-provider", keywords: "providers git github gitlab gitea token repository account" },
      { scope: "account", id: "api-access", keywords: "api access keys personal access token bearer rest integration developer crud url endpoint webhook webhooks events stream openapi" },
    ],
  },
];

// The application's, not the person's: what the whole server uses. Only for
// an admin of it.
const ADMIN_GROUPS: readonly SettingsGroup[] = [
  {
    label: "Server",
    adminOnly: true,
    entries: [
      {
        scope: "admin",
        id: "usage",
        keywords: "usage tokens cost storage quota server resources cpu ram memory limit pause agents admin",
      },
      {
        scope: "admin",
        id: "users",
        keywords: "users accounts people add create delete suspend password reset storage quota limit access admin rbac permissions role terminal database connections knowledge resources chat sessions",
      },
      {
        scope: "admin",
        id: "servers",
        keywords: "servers nodes headless vps dokploy desktop windows join token install docker compose console shell update drain revoke disk memory load admin",
      },
    ],
  },
  {
    label: "Connections",
    adminOnly: true,
    entries: [
      { scope: "admin", id: "integrations", keywords: "server address domain subdomain url hostname dns integrations drawio draw.io diagrams.net diagram admin" },
      { scope: "admin", id: "api", keywords: "api keys resend secrets email admin" },
    ],
  },
];

// A server admin's: anyone else is not shown workspace settings at all.
const WORKSPACE_GROUPS: readonly SettingsGroup[] = [
  {
    label: "Workspace",
    adminOnly: true,
    entries: [
      {
        scope: "workspace",
        id: "general",
        keywords: "terminal terminals limit per project browser tabs per session settled sessions delete data",
      },
      { scope: "workspace", id: "members", keywords: "members roles invite people permissions invite link join link sharing" },
      { scope: "workspace", id: "sharing", keywords: "sharing shared files file links public access revoke" },
      { scope: "workspace", id: "placement", keywords: "placement server node move redundancy mirror second copy secondary failover switch over resync conflicts degraded" },
      { scope: "workspace", id: "backups", keywords: "backups backup export import restore schedule ucchws passphrase download retention" },
    ],
  },
  {
    label: "Agents",
    adminOnly: true,
    entries: [
      { scope: "workspace", id: "harness", keywords: "harness agents handoff memory code index widgets interactive visual chart diagram" },
    ],
  },
];

/** The groups of one settings tree that this viewer may see. */
export function settingsGroups(scope: SettingsScope, viewer: SettingsViewer = {}): readonly SettingsGroup[] {
  const groups = scope === "account" ? ACCOUNT_GROUPS : scope === "admin" ? ADMIN_GROUPS : WORKSPACE_GROUPS;
  return groups.filter((group) => (!group.adminOnly || viewer.isServerAdmin) && (!group.inAppOnly || viewer.inApp));
}

/** Every settings page of both trees this viewer may see, for the command palette. */
export function settingsEntries(viewer: SettingsViewer = {}): readonly SettingsEntry[] {
  return [
    ...settingsGroups("account", viewer),
    ...settingsGroups("admin", viewer),
    ...settingsGroups("workspace", viewer),
  ].flatMap((group) => group.entries);
}

export function settingsEntryTitle(entry: SettingsEntry): string {
  return settingsEntryPage(entry).title;
}

export function settingsEntryIcon(entry: SettingsEntry): LucideIcon {
  return settingsEntryPage(entry).icon;
}

function settingsEntryPage(entry: SettingsEntry) {
  if (entry.scope === "account") return settingsPageById(entry.id);
  if (entry.scope === "admin") return adminPageById(entry.id);
  return workspaceSettingsPageById(entry.id);
}

/** The entry's URL; a workspace page needs the workspace it is under. */
export function settingsEntryHref(entry: SettingsEntry, ws: string): string {
  if (entry.scope === "account") return settingsPageHref(entry.id);
  if (entry.scope === "admin") return adminPageHref(entry.id);
  return workspaceSettingsPageHref(ws, entry.id);
}
