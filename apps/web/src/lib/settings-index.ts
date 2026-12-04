import type { LucideIcon } from "lucide-react";

import {
  settingsPageById,
  settingsPageHref,
  workspaceSettingsPageById,
  workspaceSettingsPageHref,
  type SettingsPageId,
  type WorkspaceSettingsPageId,
} from "@/lib/sections";

/**
 * Every settings page, in the groups the settings nav shows them in.
 *
 * Account settings (`/setting/{id}`) follow the person; workspace settings
 * (`/{ws}/workspace-settings/{id}`) belong to the workspace. The nav lists
 * only the tree it is in (`settingsGroups`); the command palette lists both.
 */
export type SettingsEntry =
  | { scope: "account"; id: SettingsPageId; keywords: string }
  | { scope: "workspace"; id: WorkspaceSettingsPageId; keywords: string };

export type SettingsScope = SettingsEntry["scope"];

export interface SettingsGroup {
  label: string | null;
  entries: readonly SettingsEntry[];
  /** Listed only to an admin of the application (`me.isServerAdmin`). */
  adminOnly?: boolean;
}

/** Who is looking: decides whether the admin-only groups are listed. */
export interface SettingsViewer {
  isServerAdmin?: boolean;
}

const ACCOUNT_GROUPS: readonly SettingsGroup[] = [
  {
    label: "Account",
    entries: [
      { scope: "account", id: "account", keywords: "profile name email avatar password github sign in devices sessions sign out logout" },
      {
        scope: "account",
        id: "preferences",
        keywords: "general default model permission mode access keybindings shortcuts vim font size editor tree chat view transcript debug diff commands widget follow-up sendprompt credits balance hide hidden eye openrouter anonrouter",
      },
      {
        scope: "account",
        id: "theme",
        keywords: "theme colour color accent hue dark light system contrast syntax presets palette",
      },
      { scope: "account", id: "api", keywords: "api keys resend secrets email" },
      { scope: "account", id: "activity", keywords: "activity log audit history" },
    ],
  },
  {
    label: "Provider",
    entries: [
      { scope: "account", id: "ai-provider", keywords: "providers ai claude codex sign in login cli token custom api keys openrouter anonrouter model keys" },
      { scope: "account", id: "git-provider", keywords: "providers git github gitlab gitea token repository account" },
    ],
  },
  {
    // The application's, not the person's: what the whole server uses.
    label: "Admin",
    adminOnly: true,
    entries: [
      {
        scope: "account",
        id: "usage",
        keywords: "usage tokens cost storage quota server resources cpu ram memory limit pause agents admin",
      },
      { scope: "account", id: "integrations", keywords: "integrations drawio draw.io diagrams.net diagram server url admin" },
      {
        scope: "account",
        id: "users",
        keywords: "users accounts people add create delete suspend password reset storage quota limit access admin rbac permissions role terminal database connections knowledge resources chat sessions",
      },
      {
        scope: "account",
        id: "servers",
        keywords: "servers nodes headless vps dokploy desktop windows join token install docker compose console shell update drain revoke disk memory load admin",
      },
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
      { scope: "workspace", id: "members", keywords: "members roles invite people permissions" },
      { scope: "workspace", id: "sharing", keywords: "sharing invite link public access" },
      { scope: "workspace", id: "placement", keywords: "placement server node move redundancy mirror second copy secondary failover switch over resync conflicts degraded" },
      { scope: "workspace", id: "backups", keywords: "backups backup export import restore schedule ucchws passphrase download retention" },
    ],
  },
  {
    label: "Agents",
    adminOnly: true,
    entries: [
      { scope: "workspace", id: "harness", keywords: "harness subscription claude codex shared login widgets interactive visual chart diagram" },
    ],
  },
];

/** The groups of one settings tree that this viewer may see. */
export function settingsGroups(scope: SettingsScope, viewer: SettingsViewer = {}): readonly SettingsGroup[] {
  const groups = scope === "account" ? ACCOUNT_GROUPS : WORKSPACE_GROUPS;
  return groups.filter((group) => !group.adminOnly || viewer.isServerAdmin);
}

/** Every settings page of both trees this viewer may see, for the command palette. */
export function settingsEntries(viewer: SettingsViewer = {}): readonly SettingsEntry[] {
  return [...settingsGroups("account", viewer), ...settingsGroups("workspace", viewer)].flatMap((group) => group.entries);
}

/** Whether a Settings page is in an admin-only group. */
export function isAdminSettingsPage(id: SettingsPageId): boolean {
  return ACCOUNT_GROUPS.some((group) => group.adminOnly && group.entries.some((entry) => entry.id === id));
}

export function settingsEntryTitle(entry: SettingsEntry): string {
  return settingsEntryPage(entry).title;
}

export function settingsEntryIcon(entry: SettingsEntry): LucideIcon {
  return settingsEntryPage(entry).icon;
}

function settingsEntryPage(entry: SettingsEntry) {
  return entry.scope === "account" ? settingsPageById(entry.id) : workspaceSettingsPageById(entry.id);
}

/** The entry's URL; a workspace page needs the workspace it is under. */
export function settingsEntryHref(entry: SettingsEntry, ws: string): string {
  return entry.scope === "account" ? settingsPageHref(entry.id) : workspaceSettingsPageHref(ws, entry.id);
}
