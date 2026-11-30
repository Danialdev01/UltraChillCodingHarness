"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ChevronsUpDownIcon,
  LogOutIcon,
  PaletteIcon,
  PencilIcon,
  Settings2Icon,
  Trash2Icon,
} from "lucide-react";

import { ConfirmDialog } from "@/components/confirm-dialog";
import { ManageWorkspaceDialog, NewWorkspaceDialog, WorkspaceList } from "@/components/on-demand";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { WorkspaceAvatar } from "@/components/workspace-avatar";
import type { Workspace } from "@/lib/session";
import { bootstrapQuery } from "@/lib/queries/bootstrap";
import { fetchWorkspaceSessions } from "@/lib/queries/workspace-sessions";
import { readRecentWorkspaces, recordRecentWorkspace } from "@/lib/recent-workspaces";
import { useToast } from "@/lib/realtime";
import { workspaceSettingsPageHref } from "@/lib/sections";
import { useTransitionRouter } from "@/lib/view-transitions";
import { useMe } from "@/lib/workspace-context";
import { qk } from "@/lib/query-keys";
import { useInvalidate } from "@/lib/use-invalidate";
import { cn } from "@/lib/utils";
import { deleteWorkspace, removeMember, updateWorkspace } from "@/lib/workspace-api";

export type { Workspace };

/** Below this width the switcher is a bottom sheet rather than a popover. */
const SHEET_QUERY = "(max-width: 639px)";

/** The switcher's shortcut, as the search field shows it. */
export function switcherShortcutLabel(mac: boolean): string {
  return mac ? "⌥W" : "Alt W";
}

/**
 * Switches between workspaces and creates new ones.
 *
 * A searchable list rather than a plain menu: most people have more than ten
 * workspaces, and scrolling a menu for the right one is slower than typing
 * the first few letters of its name. Alt+W opens it from anywhere (see
 * `AppSidebar`).
 *
 * The active workspace is the one in the address, `/{ws}/…`, rather than
 * component state, so the server rendering the page and the switcher can
 * never show two different ones. Switching is going to the workspace's
 * address; the shell draws the new one at once (`useShellPathname`) and
 * falls back by itself if the navigation fails.
 */
export function WorkspaceSwitcher({
  workspaces,
  activeWorkspaceId,
  open,
  onOpenChange: setOpen,
}: {
  workspaces: Workspace[];
  activeWorkspaceId: string;
  /**
   * Held by the sidebar, so the workspace logo at the top of the rail and
   * Alt+W can open this same list -- anchored here, under the name.
   */
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const transitionRouter = useTransitionRouter();
  const queryClient = useQueryClient();
  const invalidate = useInvalidate();
  const toast = useToast();
  const me = useMe();
  const sheet = useMediaQuery(SHEET_QUERY);
  const mac = React.useSyncExternalStore(noSubscribe, isMac, () => true);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const [creating, setCreating] = React.useState<{ name?: string } | null>(null);
  /** The workspace whose Manage dialog is open. */
  const [managing, setManaging] = React.useState<Workspace | null>(null);
  /** The workspace being deleted or left, awaiting confirmation. */
  const [confirming, setConfirming] = React.useState<{ workspace: Workspace; action: "delete" | "leave" } | null>(null);
  const [recentIds, setRecentIds] = React.useState<string[]>([]);
  const [announcement, setAnnouncement] = React.useState("");

  const live = workspaces.filter((w) => !w.archived);
  const archived = workspaces.filter((w) => w.archived);
  const active = workspaces.find((w) => w.id === activeWorkspaceId) ?? live[0] ?? workspaces[0];

  // Recent follows wherever you are, however you got there; a change after
  // the first is a switch, and is announced.
  const announced = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (!active) return;
    recordRecentWorkspace(active.id);
    if (announced.current !== null && announced.current !== active.id) setAnnouncement(`Switched to ${active.name}`);
    announced.current = active.id;
  }, [active]);

  React.useEffect(() => {
    if (open) setRecentIds(readRecentWorkspaces());
  }, [open]);

  function select(workspace: { hash: string }) {
    transitionRouter.push(`/${workspace.hash}`);
  }

  /**
   * Loads what the shell draws of a workspace while its row is highlighted,
   * by pointer or arrow keys, so picking it finds the lists already here.
   */
  function preview(workspace: Workspace) {
    if (workspace.id === active?.id) return;
    transitionRouter.prefetch(`/${workspace.hash}`);
    void queryClient.prefetchQuery(bootstrapQuery(workspace.hash));
    void queryClient.prefetchQuery({
      queryKey: qk.sessions.workspace(workspace.id, true),
      queryFn: () => fetchWorkspaceSessions(workspace.id, true),
    });
  }

  /**
   * Leaving the workspace you are in moves you to the next one still in use,
   * so the page never renders against a workspace that is no longer listed.
   * With none left the server seeds a fresh one on the next read.
   */
  function leave(workspace: Workspace) {
    if (workspace.id !== active?.id) return;
    const next = live.find((w) => w.id !== workspace.id);
    transitionRouter.push(next ? `/${next.hash}` : "/");
  }

  async function setArchived(workspace: Workspace, archive: boolean) {
    try {
      await updateWorkspace(workspace.id, { archived: archive });
      if (archive) leave(workspace);
      invalidate(qk.bootstrap());
      toast({
        title: archive ? `Archived ${workspace.name}` : `Restored ${workspace.name}`,
        description: archive ? "Find it under Show archived in the workspace list." : undefined,
      });
    } catch (e) {
      toast({
        title: archive ? "Could not archive" : "Could not restore",
        description: e instanceof Error ? e.message : undefined,
        tone: "error",
      });
    }
  }

  /**
   * A row's ⋯ menu: Rename and Change icon (both in Manage), Workspace
   * settings, then Archive and Leave or Delete. Null when there is nothing
   * in it for this person.
   */
  function menuItems(workspace: Workspace, close: () => void): React.ReactNode {
    const manage = workspace.permissions.includes("workspace.manage");
    // The server only deletes an empty workspace, and somewhere has to remain to land in.
    const remove = workspace.permissions.includes("workspace.delete") && workspace.projectCount === 0 && workspaces.length > 1;
    const canLeave = workspace.shared;
    const openManage = () => {
      close();
      setOpen(false);
      setManaging(workspace);
    };
    return (
      <>
        {manage && (
          <>
            <DropdownMenuItem onClick={openManage}>
              <PencilIcon className="text-muted-foreground" />
              <span>Rename</span>
            </DropdownMenuItem>
            <DropdownMenuItem onClick={openManage}>
              <PaletteIcon className="text-muted-foreground" />
              <span>Change icon</span>
            </DropdownMenuItem>
          </>
        )}
        <DropdownMenuItem
          onClick={() => {
            close();
            setOpen(false);
            transitionRouter.push(workspaceSettingsPageHref(workspace.hash, "general"));
          }}
        >
          <Settings2Icon className="text-muted-foreground" />
          <span>Workspace settings</span>
        </DropdownMenuItem>
        {(manage || canLeave || remove) && <DropdownMenuSeparator />}
        {manage && workspace.archived && (
          <DropdownMenuItem
            onClick={() => {
              close();
              void setArchived(workspace, false);
            }}
          >
            <ArchiveRestoreIcon className="text-muted-foreground" />
            <span>Unarchive</span>
          </DropdownMenuItem>
        )}
        {manage && !workspace.archived && workspace.projectCount > 0 && (
          <DropdownMenuItem
            onClick={() => {
              close();
              void setArchived(workspace, true);
            }}
          >
            <ArchiveIcon className="text-muted-foreground" />
            <span>Archive</span>
          </DropdownMenuItem>
        )}
        {canLeave && (
          <DropdownMenuItem
            variant="destructive"
            onClick={() => {
              close();
              setOpen(false);
              setConfirming({ workspace, action: "leave" });
            }}
          >
            <LogOutIcon />
            <span>Leave workspace</span>
          </DropdownMenuItem>
        )}
        {remove && !canLeave && (
          <DropdownMenuItem
            variant="destructive"
            onClick={() => {
              close();
              setOpen(false);
              setConfirming({ workspace, action: "delete" });
            }}
          >
            <Trash2Icon />
            <span>Delete workspace</span>
          </DropdownMenuItem>
        )}
      </>
    );
  }

  const list = (
    <WorkspaceList
      live={live}
      archived={archived}
      activeId={active?.id}
      recentIds={recentIds}
      shortcut={switcherShortcutLabel(mac)}
      inputRef={inputRef}
      onSelect={(workspace, { newTab }) => {
        if (newTab) {
          window.open(`/${workspace.hash}`, "_blank", "noopener");
          return;
        }
        setOpen(false);
        if (workspace.id !== active?.id) select(workspace);
      }}
      onHighlight={preview}
      onCreate={(name) => {
        setOpen(false);
        setCreating({ name });
      }}
      onManage={() => {
        setOpen(false);
        if (active) transitionRouter.push(workspaceSettingsPageHref(active.hash, "general"));
      }}
      onClose={() => setOpen(false)}
      menuItems={menuItems}
    />
  );

  const triggerClass = cn(
    "group/ws flex min-h-[52px] w-full min-w-0 items-center gap-3 rounded-xl border px-2.5 py-2 text-left transition-colors duration-150",
    "bg-sidebar/70 border-border hover:bg-sidebar-hover active:bg-sidebar-accent backdrop-blur-[4px]",
    "aria-expanded:bg-sidebar-hover aria-expanded:border-border-strong",
    "focus-visible:ring-ucch-active focus-visible:ring-offset-sidebar outline-none focus-visible:ring-2 focus-visible:ring-offset-2",
  );
  const triggerBody = (
    <>
      {active && <WorkspaceAvatar id={active.id} name={active.name} logo={active.logo} />}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-muted-foreground text-[11px] leading-4 font-semibold tracking-[0.06em] uppercase">Workspace</span>
        <span className="text-sidebar-foreground truncate text-[15px] leading-5 font-semibold">{active?.name ?? "No workspace"}</span>
      </span>
      <ChevronsUpDownIcon
        aria-hidden
        className="text-muted-foreground group-aria-expanded/ws:text-sidebar-foreground size-4 shrink-0 transition-colors duration-150"
      />
    </>
  );
  const triggerLabel = `Switch workspace, current: ${active?.name ?? "none"}`;

  return (
    <>
      {sheet ? (
        <>
          <button
            type="button"
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-label={triggerLabel}
            aria-keyshortcuts="Alt+W"
            onClick={() => setOpen(true)}
            className={triggerClass}
          >
            {triggerBody}
          </button>
          <Sheet open={open} onOpenChange={setOpen}>
            <SheetContent
              side="bottom"
              showCloseButton={false}
              initialFocus={inputRef}
              aria-label="Switch workspace"
              className="max-h-[80vh] gap-0 rounded-t-2xl p-0"
            >
              <SheetTitle className="sr-only">Switch workspace</SheetTitle>
              <span aria-hidden className="bg-border-strong mx-auto mt-2 h-1 w-9 shrink-0 rounded-full" />
              {list}
            </SheetContent>
          </Sheet>
        </>
      ) : (
        <Popover open={open} onOpenChange={setOpen} modal="trap-focus">
          <PopoverTrigger
            render={<button type="button" aria-label={triggerLabel} aria-haspopup="dialog" aria-keyshortcuts="Alt+W" className={triggerClass} />}
          >
            {triggerBody}
          </PopoverTrigger>
          <PopoverContent
            side="bottom"
            align="start"
            sideOffset={8}
            collisionPadding={12}
            initialFocus={inputRef}
            aria-label="Switch workspace"
            className="border-border flex max-h-[min(var(--available-height),560px)] w-[340px] max-w-[calc(100vw-24px)] min-w-[300px] flex-col overflow-hidden rounded-[14px] border p-0 shadow-2xl ring-0 data-open:duration-150 motion-reduce:data-open:zoom-in-100 motion-reduce:data-[side=bottom]:slide-in-from-top-0"
          >
            {list}
          </PopoverContent>
        </Popover>
      )}

      <span className="sr-only" aria-live="polite">
        {announcement}
      </span>

      <NewWorkspaceDialog
        open={creating !== null}
        onOpenChange={(next) => !next && setCreating(null)}
        initialName={creating?.name}
        onCreated={select}
      />

      <ManageWorkspaceDialog
        workspace={managing}
        open={managing !== null}
        onOpenChange={(next) => !next && setManaging(null)}
        onSaved={() => invalidate(qk.bootstrap())}
        onArchive={(workspace, archive) => void setArchived(workspace, archive)}
        onDelete={(workspace) => setConfirming({ workspace, action: "delete" })}
      />

      <ConfirmDialog
        open={confirming !== null}
        onOpenChange={(next) => !next && setConfirming(null)}
        title={
          confirming?.action === "leave"
            ? `Leave ${confirming.workspace.name}?`
            : `Delete ${confirming?.workspace.name ?? "workspace"}?`
        }
        description={
          confirming?.action === "leave"
            ? `You lose access to its projects and sessions until ${confirming.workspace.ownerName} invites you again.`
            : "It has nothing in it. The workspace itself is removed for good."
        }
        confirmLabel={confirming?.action === "leave" ? "Leave" : "Delete"}
        onConfirm={async () => {
          if (!confirming) return;
          const { workspace, action } = confirming;
          if (action === "leave") {
            if (!me) return;
            await removeMember(workspace.id, me.userId);
          } else {
            await deleteWorkspace(workspace.id);
          }
          leave(workspace);
          invalidate(qk.bootstrap());
        }}
      />
    </>
  );
}

function useMediaQuery(query: string): boolean {
  return React.useSyncExternalStore(
    (onChange) => {
      const list = window.matchMedia(query);
      list.addEventListener("change", onChange);
      return () => list.removeEventListener("change", onChange);
    },
    () => window.matchMedia(query).matches,
    () => false,
  );
}

function noSubscribe() {
  return () => undefined;
}

function isMac() {
  return /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
}
