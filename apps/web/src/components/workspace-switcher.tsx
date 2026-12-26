"use client";

import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ChevronsUpDownIcon,
  MoreHorizontalIcon,
  Settings2Icon,
  Trash2Icon,
} from "lucide-react";

import { FULL, saveData } from "@/components/prefetch";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { ManageWorkspaceDialog, NewWorkspaceDialog, WorkspaceList } from "@/components/on-demand";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { listedWorkspaces } from "@/lib/listed-workspaces";
import type { Workspace } from "@/lib/session";
import { RAIL_OVERLAP_PX } from "@/lib/sidebar-metrics";
import { bootstrapQuery } from "@/lib/queries/bootstrap";
import { fetchWorkspaceSessions } from "@/lib/queries/workspace-sessions";
import { useToast } from "@/lib/realtime";
import { useTransitionRouter } from "@/lib/view-transitions";
import { useMe } from "@/lib/workspace-context";
import { qk } from "@/lib/query-keys";
import { useInvalidate } from "@/lib/use-invalidate";
import { deleteWorkspace, updateWorkspace } from "@/lib/workspace-api";

export type { Workspace };

/**
 * Switches between workspaces and creates new ones.
 *
 * A searchable list rather than a plain menu: most people have more than ten
 * workspaces, and scrolling a menu for the right one is slower than typing
 * the first few letters of its name.
 *
 * The active workspace is the one in the address, `/{ws}/…`, rather than
 * component state, so the server rendering the page and the switcher can
 * never show two different ones. Switching is going to the workspace's
 * address.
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
   * Held by the sidebar, so the workspace logo at the top of the rail can
   * open this same list -- anchored here, under the name.
   */
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const transitionRouter = useTransitionRouter();
  const queryClient = useQueryClient();
  const invalidate = useInvalidate();
  const toast = useToast();
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  // An account invited in by a link works only in what was shared with it.
  const canCreate = useMe()?.canCreateWorkspaces !== false;
  const [showArchived, setShowArchived] = useState(false);
  /** The workspace whose Manage dialog is open. */
  const [managing, setManaging] = useState<Workspace | null>(null);
  /** The empty workspace whose deletion is being confirmed. */
  const [deleting, setDeleting] = useState<Workspace | null>(null);

  // Each row's running-sessions tag comes from the bootstrap read, which
  // may be minutes old: read it again whenever the list opens.
  useEffect(() => {
    if (open) invalidate(qk.bootstrap());
  }, [open, invalidate]);

  // The skills workspace names itself while open, and is never a row.
  const listed = listedWorkspaces(workspaces);
  const live = listed.filter((w) => !w.archived);
  const archived = listed.filter((w) => w.archived);
  const active =
    workspaces.find((w) => w.id === activeWorkspaceId && w.kind === "skills") ??
    live.find((w) => w.id === activeWorkspaceId) ??
    live[0] ??
    listed[0];

  function select(workspace: { hash: string }) {
    transitionRouter.push(`/${workspace.hash}`);
  }

  /**
   * Loads what the shell draws of a workspace while its row is highlighted,
   * by pointer or arrow keys, so picking it finds the lists already here.
   */
  function preview(workspace: Workspace) {
    setHighlighted(workspace.id === active?.id ? null : workspace.hash);
    if (workspace.id === active?.id) return;
    transitionRouter.prefetch(`/${workspace.hash}`);
    void queryClient.prefetchQuery(bootstrapQuery(workspace.hash));
    void queryClient.prefetchQuery({
      queryKey: qk.sessions.workspace(workspace.id, true),
      queryFn: () => fetchWorkspaceSessions(workspace.id, true),
    });
  }

  // Only warm the full dashboard for a deliberate highlight. Keep the shell
  // prefetch above for quick clicks, and cancel when the picker closes.
  useEffect(() => {
    if (!open) {
      setHighlighted(null);
      return;
    }
    if (!highlighted || saveData()) return;
    const timer = setTimeout(() => transitionRouter.prefetch(`/${highlighted}`, { kind: FULL }), 100);
    return () => clearTimeout(timer);
  }, [open, highlighted, transitionRouter]);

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
        description: archive ? "Find it under Archived in the workspace list." : undefined,
      });
    } catch (e) {
      toast({
        title: archive ? "Could not archive" : "Could not restore",
        description: e instanceof Error ? e.message : undefined,
        tone: "error",
      });
    }
  }

  /** The 3-dot menu on a row: Manage, then Archive -- or Delete when empty. */
  function rowMenu(workspace: Workspace) {
    const empty = workspace.projectCount === 0;
    // Somewhere has to remain to land in.
    const onlyOne = listed.length <= 1;
    const manage = workspace.permissions.includes("workspace.manage");
    const remove = workspace.permissions.includes("workspace.delete");
    // A member who can change nothing has nothing to open the menu for.
    if (!manage) return null;
    return (
      <DropdownMenu>
        <DropdownMenuTrigger
          // Inside a list item that selects on click: the menu's own clicks
          // must not reach it, or opening the menu would switch workspace.
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
          className="text-muted-foreground hover:bg-background/60 hover:text-foreground aria-expanded:bg-background/60 grid size-6 shrink-0 place-items-center rounded-md opacity-0 transition-opacity group-hover/command-item:opacity-100 group-data-selected/command-item:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100"
        >
          <MoreHorizontalIcon className="size-4" />
          <span className="sr-only">More options for {workspace.name}</span>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          className="w-44"
          side="right"
          align="start"
          // Portalled in the DOM but not in React, whose events still bubble
          // to the row: a click on Manage would select the workspace too,
          // and Enter would reach the list's own keyboard handling.
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
        >
          <DropdownMenuItem
            onClick={() => {
              setOpen(false);
              setManaging(workspace);
            }}
          >
            <Settings2Icon className="text-muted-foreground" />
            <span>Manage</span>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          {workspace.archived && (
            <DropdownMenuItem onClick={() => void setArchived(workspace, false)}>
              <ArchiveRestoreIcon className="text-muted-foreground" />
              <span>Unarchive</span>
            </DropdownMenuItem>
          )}
          {!workspace.archived && !empty && (
            <DropdownMenuItem onClick={() => void setArchived(workspace, true)}>
              <ArchiveIcon className="text-muted-foreground" />
              <span>Archive</span>
            </DropdownMenuItem>
          )}
          {empty && remove && (
            <DropdownMenuItem
              variant="destructive"
              disabled={onlyOne}
              onClick={() => {
                setOpen(false);
                setDeleting(workspace);
              }}
            >
              <Trash2Icon />
              <span>Delete</span>
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            // See-through rather than a solid hover, so the sky behind it
            // stays visible: the chevron brightens, the name stays put.
            <button
              type="button"
              role="combobox"
              aria-expanded={open}
              aria-label={`Workspace: ${active?.name ?? "none"}. Switch workspace`}
              className="group/ws focus-visible:ring-focus-ring -mx-1 flex min-w-0 flex-col items-start rounded-md px-1 text-left transition-colors duration-150 outline-none focus-visible:ring-2"
            />
          }
        >
          {/* The only uppercase text in the sidebar. */}
          <span className="text-text-subtle text-[10.5px] leading-4 tracking-[0.08em] uppercase">Workspace</span>
          <span className="flex min-w-0 max-w-full items-center gap-1.5">
            <span className="text-sidebar-foreground truncate text-[15px] leading-5 font-semibold">
              {active?.name ?? "No workspace"}
            </span>
            <PlacementBadge state={active?.placementState} />
            <ChevronsUpDownIcon
              aria-hidden
              className="text-text-subtle group-hover/ws:text-sidebar-foreground group-aria-expanded/ws:text-sidebar-foreground size-3.5 shrink-0 transition-colors duration-150"
            />
          </span>
        </PopoverTrigger>

            {/* Overshot left so it clamps flush to the sidebar's edge rather
                than sitting inset by the header's padding, and widened to the
                whole sidebar to match. Unlike the dropdown menu, a popover
                answers alignment overflow by flipping start to end, which
                would put the overshoot on the right instead -- so it is told
                to shift, which is what clamps it. The panel is portalled to
                <body>, so the sidebar's overflow-hidden does not clip it --
                and for the same reason its width comes from the :root token
                rather than the provider's inline --sidebar-width, which does
                not inherit across a portal. */}
            <PopoverContent
              side="bottom"
              align="start"
              alignOffset={-RAIL_OVERLAP_PX}
              collisionAvoidance={{ align: "shift" }}
              collisionPadding={0}
              sideOffset={4}
              className="w-(--ucch-sidebar-width) max-w-[100vw] min-w-56 p-0"
            >
              <WorkspaceList
                live={live}
                archived={archived}
                activeId={active?.id}
                showArchived={showArchived}
                onToggleArchived={() => setShowArchived((v) => !v)}
                onSelect={(workspace) => {
                  setOpen(false);
                  select(workspace);
                }}
                onHighlight={preview}
                onAdd={
                  canCreate
                    ? () => {
                        setOpen(false);
                        setCreating(true);
                      }
                    : undefined
                }
                rowMenu={rowMenu}
              />
            </PopoverContent>
      </Popover>

      {canCreate && <NewWorkspaceDialog open={creating} onOpenChange={setCreating} onCreated={select} />}

      <ManageWorkspaceDialog
        workspace={managing}
        open={managing !== null}
        onOpenChange={(next) => !next && setManaging(null)}
        onSaved={() => invalidate(qk.bootstrap())}
        onArchive={(workspace, archive) => void setArchived(workspace, archive)}
        onDelete={setDeleting}
      />

      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(next) => !next && setDeleting(null)}
        title={`Delete ${deleting?.name ?? "workspace"}?`}
        description="It has nothing in it. The workspace itself is removed for good."
        onConfirm={async () => {
          if (!deleting) return;
          await deleteWorkspace(deleting.id);
          leave(deleting);
          invalidate(qk.bootstrap());
        }}
      />
    </>
  );
}

const PLACEMENT_BADGES: Record<string, { label: string; title: string; tone: "warning" | "danger" }> = {
  degraded: { label: "degraded", title: "Its second copy is out of date or offline", tone: "warning" },
  moving: { label: "moving", title: "Moving to another server", tone: "warning" },
  failing_over: { label: "failing over", title: "Switching to its second server", tone: "warning" },
  offline: { label: "offline", title: "Its server is offline", tone: "danger" },
};

/** Where the workspace lives is not as it should be (plan10 G2): shown beside its name. */
function PlacementBadge({ state }: { state: string | undefined }) {
  const badge = state ? PLACEMENT_BADGES[state] : undefined;
  if (!badge) return null;
  return (
    <span
      title={badge.title}
      className={`shrink-0 rounded px-1 text-[10px] leading-4 font-medium ${badge.tone === "danger" ? "bg-destructive/15 text-destructive" : "bg-warning-soft text-warning"}`}
    >
      {badge.label}
    </span>
  );
}
