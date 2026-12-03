"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import {
  DatabaseZapIcon,
  FolderPlusIcon,
  ListChecksIcon,
  MessageSquarePlusIcon,
  SquarePenIcon,
} from "lucide-react";

import { NewDatabaseDialog, NewProjectDialog, NewSessionDialog, TaskDialog } from "@/components/on-demand";
import type { TaskDialogState } from "@/components/tasks/task-dialog";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { Project, Workspace } from "@/lib/session";
import { createTask, type TaskInput } from "@/lib/tasks-api";
import { useIsMac } from "@/lib/use-is-mac";
import { useNewSession } from "@/lib/use-new-session";
import { cn } from "@/lib/utils";
import { projectHashFromPath, projectPageHref } from "@/lib/sections";
import { useTransitionRouter } from "@/lib/view-transitions";
import { useWorkspaceHash } from "@/lib/workspace-context";
import { useAccountAccess } from "@/lib/account-access";

/**
 * One-tap creation for the things you add most often.
 *
 * "New task" opens the same dialog as a Tasks board, with no project picked:
 * the dialog asks which one, and saving lands on that project's board.
 * Unavailable actions are rendered disabled with a tooltip saying so, rather
 * than omitted or wired to a no-op -- a button that looks live and silently
 * does nothing is the worst of the three options.
 */
export function QuickActions({
  workspaceId,
  projects,
  sessionWorkspace = false,
  permissions,
}: {
  workspaceId: string;
  projects: readonly Project[];
  /** A session workspace starts sessions where others start projects. */
  sessionWorkspace?: boolean;
  /** What the caller's role in the workspace allows. */
  permissions: Workspace["permissions"];
}) {
  // A session is a project with a thread in it, so starting one needs both.
  const canCreateProject = permissions.includes("project.create");
  // Chat access (Settings → Admin → Users) covers starting sessions as well as writing in them.
  const chat = useAccountAccess().chat;
  const canStartSession = canCreateProject && permissions.includes("session.create") && chat;
  const canWrite = permissions.includes("project.write");
  const session = useNewSession(workspaceId);
  const [creating, setCreating] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [taskDialog, setTaskDialog] = useState<TaskDialogState>(null);
  const [saving, setSaving] = useState(false);
  const [newSessionFor, setNewSessionFor] = useState<Project | null>(null);
  const router = useTransitionRouter();
  const ws = useWorkspaceHash();
  const openProjectHash = projectHashFromPath(usePathname());
  const mac = useIsMac();

  const taskUnavailable = !canWrite
    ? "Your role in this workspace is read-only"
    : projects.length > 0
      ? undefined
      : sessionWorkspace
        ? "Start a session to add a task"
        : "Create a project to add a task";

  // Alt+T (⌥T) opens "New task" from anywhere, as in Linear, except inside a
  // text field. Matched by physical key: on a Mac, Option+T types "†".
  useEffect(() => {
    if (taskUnavailable) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.code !== "KeyT" || !event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
      const target = event.target as HTMLElement | null;
      if (target?.tagName === "INPUT" || target?.tagName === "TEXTAREA" || target?.isContentEditable) return;
      event.preventDefault();
      setTaskDialog((open) => open ?? { mode: "create" });
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [taskUnavailable]);

  async function saveTask(input: TaskInput, projectHash: string) {
    setSaving(true);
    try {
      await createTask(projectHash, input);
      setTaskDialog(null);
      router.push(projectPageHref(ws, projectHash, "tasks"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <div
        className={cn(
          "border-sidebar-border divide-sidebar-border grid divide-x border-t",
          sessionWorkspace ? "grid-cols-3" : "grid-cols-4",
        )}
      >
        <Action
          icon={ListChecksIcon}
          label="New task"
          shortcut={mac ? "⌥T" : "Alt T"}
          onClick={() => setTaskDialog({ mode: "create" })}
          unavailable={taskUnavailable}
        />
        {sessionWorkspace ? (
          <Action
            icon={MessageSquarePlusIcon}
            label={session.pending ? "Starting a session…" : "New session"}
            onClick={session.start}
            unavailable={canStartSession ? undefined : "Your role cannot start sessions here"}
          />
        ) : (
          <Action
            icon={FolderPlusIcon}
            label="New project"
            onClick={() => setCreating(true)}
            unavailable={canCreateProject ? undefined : "Your role cannot create projects here"}
          />
        )}
        <Action
          icon={DatabaseZapIcon}
          label="New database connection"
          onClick={() => setConnecting(true)}
          unavailable={permissions.includes("workspace.manage") ? undefined : "Only an admin can add connections"}
        />
        {!sessionWorkspace && (
          <Action
            icon={SquarePenIcon}
            label="New session"
            onClick={() =>
              setNewSessionFor(projects.find((p) => p.hash === openProjectHash) ?? projects[0] ?? null)
            }
            unavailable={
              !canStartSession
                ? "Your role cannot start sessions here"
                : projects.length > 0
                  ? undefined
                  : "Create a project to start a session"
            }
          />
        )}
      </div>

      {/* Outside the grid: the dialogs render no element of their own, and a
          stray child in the grid is a trap for the next change. */}
      <NewProjectDialog workspaceId={workspaceId} open={creating} onOpenChange={setCreating} />
      <NewDatabaseDialog workspaceId={workspaceId} open={connecting} onOpenChange={setConnecting} />
      {newSessionFor && (
        <NewSessionDialog
          project={newSessionFor}
          projects={projects}
          open
          onOpenChange={(open) => !open && setNewSessionFor(null)}
        />
      )}
      <TaskDialog
        state={taskDialog}
        projects={projects}
        busy={saving}
        onClose={() => setTaskDialog(null)}
        onSave={saveTask}
      />
    </>
  );
}

function Action({
  icon: Icon,
  label,
  shortcut,
  onClick,
  unavailable,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  /** Shown beside the label in the tooltip. */
  shortcut?: string;
  onClick?: () => void;
  unavailable?: string;
}) {
  const disabled = Boolean(unavailable);

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            onClick={onClick}
            disabled={disabled}
            aria-label={label}
            className={cn(
              "text-muted-foreground focus-visible:ring-focus-ring flex items-center justify-center py-1.5 transition-colors duration-150 focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset",
              disabled
                ? "cursor-not-allowed opacity-40"
                : "hover:bg-sidebar-accent hover:text-sidebar-foreground",
            )}
          />
        }
      >
        <Icon className="size-4" />
      </TooltipTrigger>
      <TooltipContent side="bottom">
        {unavailable ?? (
          <>
            {label}
            {shortcut && <kbd className="ml-1 font-mono text-[10.5px]">{shortcut}</kbd>}
          </>
        )}
      </TooltipContent>
    </Tooltip>
  );
}
