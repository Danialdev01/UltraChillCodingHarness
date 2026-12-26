"use client";

import { useCallback, useEffect, useState } from "react";
import { SearchIcon } from "lucide-react";

import { NewDatabaseDialog, NewProjectDialog, NewWorkspaceDialog, QuickMenuPalette } from "@/components/on-demand";
import { listedWorkspaces } from "@/lib/listed-workspaces";
import type { Project } from "@/lib/session";
import type { Workspace } from "@/components/workspace-switcher";
import { useIsMac } from "@/lib/use-is-mac";
import { useNewSession } from "@/lib/use-new-session";
import { SETTINGS, workspaceSettingsPageHref } from "@/lib/sections";
import { useTransitionRouter } from "@/lib/view-transitions";
import { useMe } from "@/lib/workspace-context";
import { useAccountAccess } from "@/lib/account-access";

/**
 * The search field and the command palette behind it.
 *
 * Everything reachable from the sidebar is reachable from here, which is what
 * makes it worth having: creating things, jumping between projects, and
 * switching workspaces without opening three different menus.
 *
 * Actions whose backend does not exist yet are shown but disabled rather than
 * hidden -- a palette that silently lacks half its verbs is more confusing
 * than one that says which are not ready.
 */
export function QuickMenu({
  projects,
  workspaces,
  activeWorkspaceId,
}: {
  projects: Project[];
  workspaces: Workspace[];
  activeWorkspaceId: string;
}) {
  const router = useTransitionRouter();
  const mac = useIsMac();
  const [open, setOpen] = useState(false);
  const [creatingWorkspace, setCreatingWorkspace] = useState(false);
  // An account invited in by a link works only in what was shared with it.
  const me = useMe();
  const canCreateWorkspace = me?.canCreateWorkspaces !== false;
  // Workspace settings are a server admin's; ⌘, opens the account's for anyone else.
  const isServerAdmin = Boolean(me?.isServerAdmin);
  const access = useAccountAccess();
  const [creatingProject, setCreatingProject] = useState(false);
  const [connectingDatabase, setConnectingDatabase] = useState(false);
  const session = useNewSession(activeWorkspaceId);
  const activeWorkspace = workspaces.find((w) => w.id === activeWorkspaceId);
  // Nothing is created by hand in the skills workspace.
  const permissions = activeWorkspace && activeWorkspace.kind !== "skills" ? activeWorkspace.permissions : [];
  const canCreateProject = permissions.includes("project.create");
  // Starting a session is part of chat access: an account that may not send messages starts none.
  const canStartSession = canCreateProject && permissions.includes("session.create") && access.chat;
  // Archived workspaces are restored from the switcher, not jumped to.
  const switchable = listedWorkspaces(workspaces).filter((w) => !w.archived);

  // The palette shortcut, Alt+K (⌥K; Alt+T, a new task, is the quick actions'). Registered on the window so it works
  // wherever focus happens to be, except inside a text field.
  //
  // Beside it, the app's other global shortcuts: ⌘, opens Settings, and
  // ⇧⌘O starts a new session in a session workspace. (⌘B, the sidebar, is
  // the sidebar's own.)
  const ws = activeWorkspace?.hash ?? "";
  const sessionWorkspace = activeWorkspace?.kind === "session";
  const startSession = session.start;
  useEffect(() => {
    function onShortcut(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
      if (event.key === "," && !event.shiftKey) {
        event.preventDefault();
        router.push(ws && isServerAdmin ? workspaceSettingsPageHref(ws, "general") : SETTINGS.entry);
      } else if (event.shiftKey && event.key.toLowerCase() === "o" && sessionWorkspace && canStartSession) {
        event.preventDefault();
        startSession();
      }
    }
    window.addEventListener("keydown", onShortcut);
    return () => window.removeEventListener("keydown", onShortcut);
  }, [router, ws, isServerAdmin, sessionWorkspace, canStartSession, startSession]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      // By physical key: on a Mac, Option+K types "˚", so event.key never says "k".
      if (event.code !== "KeyK" || !event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
      const target = event.target as HTMLElement | null;
      const typing =
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.isContentEditable;
      if (typing) return;
      event.preventDefault();
      setOpen((previous) => !previous);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const run = useCallback((action: () => void) => {
    setOpen(false);
    action();
  }, []);

  return (
    <>
      {/* The top half of the sidebar's command bar: the frame around it and
          the action strip below are the sidebar's (app-sidebar.tsx). */}
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-keyshortcuts="Alt+K"
        className="text-text-subtle hover:text-muted-foreground focus-visible:ring-focus-ring flex w-full items-center gap-2 px-2.5 py-2 text-left text-[13px] transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-inset"
      >
        <SearchIcon className="size-4 shrink-0" aria-hidden />
        <span className="min-w-0 flex-1 truncate">Search or run a command</span>
        <kbd className="text-text-subtle border-border pointer-events-none shrink-0 rounded-[4px] border px-1.5 font-mono text-[10.5px] leading-4">
          {mac ? "⌥K" : "Alt K"}
        </kbd>
      </button>

      <QuickMenuPalette
        open={open}
        onOpenChange={setOpen}
        projects={projects}
        workspaces={switchable}
        activeWorkspace={activeWorkspace}
        canStartSession={canStartSession}
        canCreateProject={canCreateProject}
        canConnectDatabase={permissions.includes("workspace.manage") && access.database === "full"}
        onNewSession={() => run(session.start)}
        onNewProject={() => run(() => setCreatingProject(true))}
        onNewDatabase={() => run(() => setConnectingDatabase(true))}
        onNewWorkspace={canCreateWorkspace ? () => run(() => setCreatingWorkspace(true)) : undefined}
        onGo={(href) => run(() => router.push(href))}
      />

      <NewProjectDialog
        workspaceId={activeWorkspaceId}
        open={creatingProject}
        onOpenChange={setCreatingProject}
      />

      <NewDatabaseDialog
        workspaceId={activeWorkspaceId}
        open={connectingDatabase}
        onOpenChange={setConnectingDatabase}
      />

      <NewWorkspaceDialog
        open={creatingWorkspace}
        onOpenChange={setCreatingWorkspace}
        onCreated={(workspace) => router.push(`/${workspace.hash}`)}
      />
    </>
  );
}
