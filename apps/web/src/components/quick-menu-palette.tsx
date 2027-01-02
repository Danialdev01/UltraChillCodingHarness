"use client";

import {
  DatabaseIcon,
  FolderGitIcon,
  ListTodoIcon,
  LayersIcon,
  MessageSquarePlusIcon,
} from "lucide-react";

import { ProjectStackIcon } from "@/components/project-stack-icon";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from "@/components/ui/command";
import type { Project } from "@/lib/session";
import type { Workspace } from "@/components/workspace-switcher";
import { countLabel } from "@/lib/workspace-api";
import { SECTIONS, projectHref, sectionEntry } from "@/lib/sections";
import { useLocalProjects } from "@/lib/native-client";
import { useMe } from "@/lib/workspace-context";
import {
  settingsEntries,
  settingsEntryHref,
  settingsEntryIcon,
  settingsEntryTitle,
} from "@/lib/settings-index";

/**
 * The command palette `QuickMenu` opens: its own chunk (`on-demand.tsx`), so
 * cmdk and the palette's rows are not part of every page's first load. The
 * menu keeps the state and the shortcut; this only draws the list and says
 * which row was chosen.
 */
export function QuickMenuPalette({
  open,
  onOpenChange,
  projects,
  workspaces,
  activeWorkspace,
  canStartSession,
  canCreateProject,
  canConnectDatabase,
  onNewSession,
  onNewProject,
  onNewDatabase,
  onNewWorkspace,
  onGo,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projects: Project[];
  /** The workspaces that can be switched to. */
  workspaces: Workspace[];
  activeWorkspace: Workspace | undefined;
  canStartSession: boolean;
  canCreateProject: boolean;
  canConnectDatabase: boolean;
  onNewSession: () => void;
  onNewProject: () => void;
  onNewDatabase: () => void;
  /** Absent for an account that cannot create workspaces. */
  onNewWorkspace?: () => void;
  onGo: (href: string) => void;
}) {
  const sessionWorkspace = activeWorkspace?.kind === "session";
  const ws = activeWorkspace?.hash ?? "";
  const me = useMe();
  const inApp = useLocalProjects() !== undefined;

  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Quick menu"
      description="Create something, or jump to a project or section."
    >
      <CommandInput placeholder="Type a command or search…" />
      <CommandList>
        <CommandEmpty>No results.</CommandEmpty>

        <CommandGroup heading="Create">
          {sessionWorkspace ? (
            canStartSession && (
              <CommandItem onSelect={onNewSession}>
                <MessageSquarePlusIcon />
                New session
                <CommandShortcut>⇧⌘O</CommandShortcut>
              </CommandItem>
            )
          ) : (
            canCreateProject && <CommandItem onSelect={onNewProject}>
              <FolderGitIcon />
              New project
              <CommandShortcut>from a repository</CommandShortcut>
            </CommandItem>
          )}
          {canConnectDatabase && (
            <CommandItem onSelect={onNewDatabase}>
              <DatabaseIcon />
              New database connection
              <CommandShortcut>MySQL or PostgreSQL</CommandShortcut>
            </CommandItem>
          )}
          {onNewWorkspace && (
            <CommandItem onSelect={onNewWorkspace}>
              <LayersIcon />
              New workspace
            </CommandItem>
          )}
          <CommandItem value="new task idea" onSelect={() => onGo(NEW_TASK_HREF)}>
            <ListTodoIcon />
            New task
            <CommandShortcut>to your Inbox</CommandShortcut>
          </CommandItem>
        </CommandGroup>

        {projects.length > 0 && (
          <>
            <CommandSeparator />
            <CommandGroup heading={sessionWorkspace ? "Sessions" : "Projects"}>
              {projects.map((project) => (
                <CommandItem
                  key={project.id}
                  value={`project ${project.name} ${project.hash}`}
                  onSelect={() => onGo(projectHref(ws, activeWorkspace?.kind ?? "project", project.hash))}
                >
                  <ProjectStackIcon stack={project.stack} />
                  {project.name}
                  <CommandShortcut>{project.stack}</CommandShortcut>
                </CommandItem>
              ))}
            </CommandGroup>
          </>
        )}

        {workspaces.length > 1 && (
          <>
            <CommandSeparator />
            <CommandGroup heading="Switch workspace">
              {workspaces.map((workspace) => (
                <CommandItem
                  key={workspace.id}
                  value={`workspace ${workspace.name}`}
                  onSelect={() => onGo(`/${workspace.hash}`)}
                >
                  <LayersIcon />
                  {workspace.name}
                  <CommandShortcut>{countLabel(workspace)}</CommandShortcut>
                </CommandItem>
              ))}
            </CommandGroup>
          </>
        )}

        <CommandSeparator />
        <CommandGroup heading="Go to">
          {SECTIONS.filter((section) => !sessionWorkspace || section.id !== "projects").map((section) => (
            <CommandItem
              key={section.id}
              value={`go ${section.title}`}
              onSelect={() => onGo(sectionEntry(section, ws))}
            >
              <section.icon />
              {section.title}
            </CommandItem>
          ))}
        </CommandGroup>

        <CommandSeparator />
        <CommandGroup heading="Settings">
          {settingsEntries({ isServerAdmin: me?.isServerAdmin, inApp }).filter((entry) => entry.scope !== "workspace" || ws)
            .map((entry) => {
              const Icon = settingsEntryIcon(entry)
              return (
                <CommandItem
                  key={`${entry.scope}-${entry.id}`}
                  value={`settings ${settingsEntryTitle(entry)} ${entry.keywords}`}
                  onSelect={() => onGo(settingsEntryHref(entry, ws))}
                >
                  <Icon />
                  {settingsEntryTitle(entry)}
                </CommandItem>
              )
            })}
        </CommandGroup>
      </CommandList>
    </CommandDialog>
  );
}

/** The Inbox, with its capture box open. */
const NEW_TASK_HREF = "/task?new=1";
