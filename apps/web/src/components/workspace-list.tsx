"use client";

import type { ReactNode } from "react";
import { ChevronRightIcon, PlusIcon } from "lucide-react";

import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command";
import { LogoTile } from "@/components/sidebar/workspace-logo";
import type { Workspace } from "@/lib/session";
import { countLabel } from "@/lib/workspace-api";

/**
 * The searchable list inside `WorkspaceSwitcher`'s popover: its own chunk
 * (`on-demand.tsx`), so cmdk is not part of every page's first load. The
 * switcher keeps the state and the actions; this draws the rows.
 */
export function WorkspaceList({
  live,
  archived,
  activeId,
  showArchived,
  onToggleArchived,
  onSelect,
  onHighlight,
  onAdd,
  rowMenu,
}: {
  live: Workspace[];
  archived: Workspace[];
  activeId: string | undefined;
  showArchived: boolean;
  onToggleArchived: () => void;
  onSelect: (workspace: Workspace) => void;
  /** A row became the highlighted one, by pointer or keyboard. */
  onHighlight: (workspace: Workspace) => void;
  /** Absent for an account that cannot create workspaces: no Add row. */
  onAdd?: () => void;
  /** The 3-dot menu at the end of a row, or null when there is nothing in it. */
  rowMenu: (workspace: Workspace) => ReactNode;
}) {
  return (
    <Command
      onValueChange={(value) => {
        const workspace = live.find((w) => value.endsWith(w.id));
        if (workspace) onHighlight(workspace);
      }}
    >
      <CommandInput placeholder="Search workspaces…" />
      <CommandList>
        <CommandEmpty>No workspace matches that.</CommandEmpty>
        <CommandGroup>
          {live.map((workspace) => (
            <CommandItem
              key={workspace.id}
              // The name is what gets matched on; the id is appended
              // so two same-named workspaces stay distinct rows.
              value={`${workspace.name} ${workspace.id}`}
              keywords={[workspace.slug]}
              // The row's own tick, which `CommandItem` renders and
              // this is the switch for.
              data-checked={workspace.id === activeId}
              onSelect={() => onSelect(workspace)}
            >
              <LogoTile
                name={workspace.name}
                logo={workspace.logo}
                background={workspace.logoBackground}
                className="size-7 rounded-md text-[10px]"
              />
              <div className="grid min-w-0 flex-1 leading-tight">
                <span className="truncate">{workspace.name}</span>
                <span className="text-muted-foreground truncate text-xs">
                  {countLabel(workspace)}
                  {workspace.shared && ` · shared by ${workspace.ownerName} · ${workspace.role}`}
                </span>
              </div>
              <RunningTag count={workspace.runningCount} />
              {rowMenu(workspace)}
            </CommandItem>
          ))}
        </CommandGroup>

        {archived.length > 0 && (
          <>
            <CommandSeparator />
            <CommandGroup>
              <CommandItem
                value="__archived"
                // A fold, not a workspace: shown whatever was typed,
                // and it never takes the tick.
                forceMount
                aria-expanded={showArchived}
                onSelect={onToggleArchived}
                className="text-muted-foreground text-xs"
              >
                <ChevronRightIcon
                  className={showArchived ? "rotate-90 transition-transform" : "transition-transform"}
                />
                Archived ({archived.length})
              </CommandItem>
              {showArchived &&
                archived.map((workspace) => (
                  <CommandItem
                    key={workspace.id}
                    value={`${workspace.name} ${workspace.id}`}
                    keywords={[workspace.slug, "archived"]}
                    // An archived workspace is not somewhere to go;
                    // its menu restores it first.
                    onSelect={() => undefined}
                    className="text-muted-foreground"
                  >
                    <LogoTile
                      name={workspace.name}
                      logo={workspace.logo}
                      background={workspace.logoBackground}
                      className="size-7 rounded-md text-[10px]"
                    />
                    <div className="grid min-w-0 flex-1 leading-tight">
                      <span className="truncate">{workspace.name}</span>
                      <span className="text-muted-foreground truncate text-xs">
                        {countLabel(workspace)} · archived
                      </span>
                    </div>
                    {rowMenu(workspace)}
                  </CommandItem>
                ))}
            </CommandGroup>
          </>
        )}

        {onAdd && (
          <>
            <CommandSeparator />

            <CommandGroup>
              <CommandItem
                value="__add-workspace"
                // Always shown, whatever was typed: creating one is the
                // answer when the search finds nothing.
                forceMount
                onSelect={onAdd}
              >
                <PlusIcon />
                Add workspace
              </CommandItem>
            </CommandGroup>
          </>
        )}
      </CommandList>
    </Command>
  );
}

/** A small pill with how many sessions are running there; nothing when none are. */
function RunningTag({ count }: { count: number | undefined }) {
  if (!count) return null;
  return (
    <span
      className="bg-ucch-active-bg text-ucch-active inline-flex h-5 shrink-0 items-center gap-1 rounded-full px-1.5 text-[10.5px] leading-none font-medium tabular-nums"
      title={`${count} session${count === 1 ? "" : "s"} running`}
    >
      <span aria-hidden className="bg-ucch-active size-1.5 rounded-full" />
      {count}
      <span className="sr-only"> running</span>
    </span>
  );
}
