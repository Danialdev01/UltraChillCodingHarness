"use client";

import * as React from "react";
import { CheckIcon, ChevronRightIcon, MoreHorizontalIcon, PlusIcon, SearchIcon, SettingsIcon, XIcon } from "lucide-react";

import { DropdownMenu, DropdownMenuContent } from "@/components/ui/dropdown-menu";
import { WorkspaceAvatar } from "@/components/workspace-avatar";
import type { Workspace } from "@/lib/session";
import { cn } from "@/lib/utils";
import { countLabel } from "@/lib/workspace-api";

/** Recent is only worth its rows once there are more workspaces than it would show. */
const RECENT_MIN_TOTAL = 5;
const RECENT_COUNT = 3;

interface Entry {
  /** Unique across sections: a workspace can be in Recent and in All. */
  key: string;
  workspace: Workspace;
  archived: boolean;
}

/**
 * The body of `WorkspaceSwitcher`'s popover (or bottom sheet): search, the
 * Recent and All sections, and the footer. Its own chunk (`on-demand.tsx`),
 * loaded when the switcher first opens. The switcher keeps the state that
 * outlives an opening and the actions; this keeps the query, the highlight
 * and the row menu.
 *
 * A combobox: focus stays in the search field, and the arrow keys move a
 * highlight through the list (`aria-activedescendant`), so typing and
 * choosing never fight over focus.
 */
export function WorkspaceList({
  live,
  archived,
  activeId,
  recentIds,
  shortcut,
  inputRef,
  onSelect,
  onHighlight,
  onCreate,
  onManage,
  onClose,
  menuItems,
}: {
  live: Workspace[];
  archived: Workspace[];
  activeId: string | undefined;
  /** Workspace ids, newest first. */
  recentIds: readonly string[];
  /** The switcher's own shortcut, shown in the search field. */
  shortcut: string;
  /** The search field, which the popover focuses when it opens. */
  inputRef: React.RefObject<HTMLInputElement | null>;
  onSelect: (workspace: Workspace, options: { newTab: boolean }) => void;
  /** A row became the highlighted one, by pointer or keyboard. */
  onHighlight: (workspace: Workspace) => void;
  /** "New workspace", with what was typed when nothing matched it. */
  onCreate: (name?: string) => void;
  /** The footer's settings button. */
  onManage: () => void;
  onClose: () => void;
  /** A row's ⋯ menu items, or null when there is nothing in it for this person. */
  menuItems: (workspace: Workspace, close: () => void) => React.ReactNode;
}) {
  const listId = React.useId();
  const inputId = React.useId();
  const [query, setQuery] = React.useState("");
  const [showArchived, setShowArchived] = React.useState(false);
  const [highlight, setHighlight] = React.useState<string | null>(null);
  const [menu, setMenu] = React.useState<{ key: string; workspace: Workspace; anchor: HTMLElement } | null>(null);
  const rows = React.useRef(new Map<string, HTMLDivElement>());
  const root = React.useRef<HTMLDivElement>(null);

  // This list is its own chunk and arrives after the popover has opened, so
  // the popover's own initial focus finds no field yet: take it here.
  React.useEffect(() => {
    inputRef.current?.focus();
  }, [inputRef]);

  /** Tab and Shift+Tab go round the switcher's controls and never out of it. */
  function trapTab(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Tab" || !root.current) return;
    const stops = [...root.current.querySelectorAll<HTMLElement>("input, button, [role=listbox]")].filter(
      (node) => !node.hasAttribute("disabled") && !node.hidden && node.tabIndex >= 0,
    );
    if (stops.length === 0) return;
    const at = stops.indexOf(document.activeElement as HTMLElement);
    const next = stops[(at + (event.shiftKey ? -1 : 1) + stops.length) % stops.length]!;
    event.preventDefault();
    next.focus();
  }

  const needle = query.trim().toLowerCase();
  const matches = (w: Workspace) => !needle || w.name.toLowerCase().includes(needle);

  // Alphabetical, and the current workspace stays where it falls: rows never
  // jump around between openings.
  const all = React.useMemo(
    () => [...live].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" })),
    [live],
  );
  const recent = React.useMemo(() => {
    if (needle || live.length < RECENT_MIN_TOTAL) return [];
    const byId = new Map(live.map((w) => [w.id, w]));
    return recentIds
      .map((id) => byId.get(id))
      .filter((w): w is Workspace => w !== undefined)
      .slice(0, RECENT_COUNT);
  }, [needle, live, recentIds]);
  const shownAll = all.filter(matches);
  const shownArchived = showArchived ? archived.filter(matches) : [];

  const entries: Entry[] = [
    ...recent.map((workspace) => ({ key: `recent-${workspace.id}`, workspace, archived: false })),
    ...shownAll.map((workspace) => ({ key: `all-${workspace.id}`, workspace, archived: false })),
    ...shownArchived.map((workspace) => ({ key: `archived-${workspace.id}`, workspace, archived: true })),
  ];
  const highlighted = entries.find((entry) => entry.key === highlight) ?? null;

  // On open, the current workspace; after each keystroke, the first match.
  const opened = React.useRef(false);
  React.useEffect(() => {
    const first = opened.current
      ? entries[0]
      : (entries.find((entry) => entry.workspace.id === activeId) ?? entries[0]);
    opened.current = true;
    setHighlight(first?.key ?? null);
    // Only when the query changes: a list that updates under the highlight
    // keeps it where it is.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needle]);

  React.useEffect(() => {
    if (!highlighted) return;
    rows.current.get(highlighted.key)?.scrollIntoView({ block: "nearest" });
    if (!highlighted.archived) onHighlight(highlighted.workspace);
    // The workspace, not the callback, is what changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [highlighted?.key]);

  function move(to: number) {
    if (entries.length === 0) return;
    const index = ((to % entries.length) + entries.length) % entries.length;
    setHighlight(entries[index]!.key);
  }

  function choose(entry: Entry, newTab: boolean) {
    // An archived workspace is not somewhere to go: its menu restores it.
    if (entry.archived) return openMenu(entry);
    onSelect(entry.workspace, { newTab });
  }

  function openMenu(entry: Entry) {
    const anchor = rows.current.get(entry.key);
    if (anchor && menuItems(entry.workspace, () => undefined) !== null) setMenu({ key: entry.key, workspace: entry.workspace, anchor });
  }

  /**
   * The keys of the search field and of the list, which share a highlight:
   * the list is a Tab stop of its own, so it can be scrolled and walked
   * without the field, but a letter typed there goes back to the field.
   */
  function onKeyDown(event: React.KeyboardEvent<HTMLElement>) {
    const at = highlighted ? entries.indexOf(highlighted) : -1;
    const field = event.currentTarget instanceof HTMLInputElement ? event.currentTarget : null;
    const caretAtEnd = !field || (field.selectionStart === field.value.length && field.selectionEnd === field.value.length);
    if (!field && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      // Focus moves before the key is typed, so the letter lands in the field.
      inputRef.current?.focus();
      return;
    }
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        return move(at + 1);
      case "ArrowUp":
        event.preventDefault();
        return move(at < 0 ? -1 : at - 1);
      case "Home":
      case "End":
        // In the field with text, these move the caret as anywhere else.
        if (field && query) return;
        event.preventDefault();
        return move(event.key === "Home" ? 0 : -1);
      case "Enter":
        event.preventDefault();
        if (highlighted) return choose(highlighted, event.metaKey || event.ctrlKey);
        if (needle) onCreate(query.trim());
        return;
      case "ArrowRight":
        if (!caretAtEnd || !highlighted) return;
        event.preventDefault();
        return openMenu(highlighted);
      case "F10":
        if (!event.shiftKey || !highlighted) return;
        event.preventDefault();
        return openMenu(highlighted);
      case "Escape":
        // First clears the query; with nothing typed, closes the switcher.
        event.preventDefault();
        event.stopPropagation();
        if (query) setQuery("");
        else onClose();
        return;
    }
  }

  function section(label: string, list: Entry[]) {
    if (list.length === 0) return null;
    return (
      <div role="group" aria-label={label}>
        <div className="text-muted-foreground px-2.5 pt-3 pb-1.5 text-[11px] leading-4 font-semibold tracking-[0.06em] uppercase first:pt-2">
          {label}
        </div>
        <div className="flex flex-col gap-0.5">
          {list.map((entry) => (
            <Row
              key={entry.key}
              id={`${listId}-${entry.key}`}
              entry={entry}
              needle={needle}
              current={entry.workspace.id === activeId}
              highlighted={entry.key === highlight}
              menuOpen={menu?.key === entry.key}
              hasMenu={menuItems(entry.workspace, () => undefined) !== null}
              register={(node) => {
                if (node) rows.current.set(entry.key, node);
                else rows.current.delete(entry.key);
              }}
              onPoint={() => setHighlight(entry.key)}
              onChoose={(newTab) => choose(entry, newTab)}
              onMenu={() => {
                setHighlight(entry.key);
                openMenu(entry);
              }}
            />
          ))}
        </div>
      </div>
    );
  }

  const recentEntries = entries.filter((entry) => entry.key.startsWith("recent-"));
  const allEntries = entries.filter((entry) => entry.key.startsWith("all-"));
  const archivedEntries = entries.filter((entry) => entry.archived);
  const nothing = entries.length === 0 && needle !== "";

  return (
    <div ref={root} onKeyDown={trapTab} className="flex max-h-[inherit] min-h-0 flex-col">
      <div className="border-border shrink-0 border-b p-2.5">
        <label htmlFor={inputId} className="sr-only">
          Find a workspace
        </label>
        <div className="relative">
          <SearchIcon aria-hidden className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2" />
          <input
            ref={inputRef}
            id={inputId}
            role="combobox"
            aria-expanded
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={highlighted ? `${listId}-${highlighted.key}` : undefined}
            autoComplete="off"
            spellCheck={false}
            placeholder="Find a workspace…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onKeyDown}
            className="bg-background border-border text-foreground placeholder:text-muted-foreground focus-visible:border-ucch-active focus-visible:ring-ucch-active/20 h-10 w-full rounded-[10px] border pr-[52px] pl-9 text-sm outline-none focus-visible:ring-[3px]"
          />
          {query ? (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
              className="text-muted-foreground hover:text-foreground hover:bg-accent focus-visible:ring-focus-ring absolute top-1/2 right-2 grid size-6 -translate-y-1/2 place-items-center rounded-md outline-none focus-visible:ring-2"
            >
              <XIcon className="size-3.5" aria-hidden />
            </button>
          ) : (
            <kbd className="text-muted-foreground border-border-strong pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 rounded-md border px-1.5 py-0.5 font-sans text-[11px] leading-[14px] font-medium">
              {shortcut}
            </kbd>
          )}
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col">
        <div
          id={listId}
          role="listbox"
          aria-label="Workspaces"
          tabIndex={0}
          // Nothing to list: the empty state below says why, and an empty
          // listbox would be announced as a list with nothing in it.
          hidden={entries.length === 0}
          aria-activedescendant={highlighted ? `${listId}-${highlighted.key}` : undefined}
          onKeyDown={onKeyDown}
          className="focus-visible:ring-focus-ring min-h-0 flex-1 overflow-y-auto overscroll-contain rounded-b-sm p-1.5 outline-none focus-visible:ring-2 focus-visible:ring-inset sm:max-h-[360px]"
        >
          {section("Recent", recentEntries)}
          {section(`All workspaces · ${needle ? shownAll.length : live.length}`, allEntries)}
          {section(`Archived · ${archived.length}`, archivedEntries)}
        </div>

        {nothing && (
          <div role="status" className="px-4 py-6 text-center">
            <p className="text-foreground text-sm">No workspace matches &ldquo;{query.trim()}&rdquo;</p>
            <p className="text-muted-foreground mt-1 text-xs">Press Enter to create &ldquo;{query.trim()}&rdquo;</p>
          </div>
        )}

        {archived.length > 0 && (
          <button
            type="button"
            aria-expanded={showArchived}
            onClick={() => setShowArchived((v) => !v)}
            className="text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-focus-ring mx-1.5 mb-1.5 flex h-8 w-[calc(100%-12px)] shrink-0 items-center gap-1.5 rounded-[10px] px-2.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset"
          >
            <ChevronRightIcon aria-hidden className={cn("size-3.5 transition-transform", showArchived && "rotate-90")} />
            {showArchived ? "Hide archived" : `Show archived (${archived.length})`}
          </button>
        )}
      </div>

      <div className="border-border flex shrink-0 gap-1 border-t p-1.5">
        <button
          type="button"
          onClick={() => onCreate()}
          className="hover:bg-accent focus-visible:ring-focus-ring text-foreground flex h-11 min-w-0 flex-1 items-center gap-2.5 rounded-[10px] px-2.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset"
        >
          <span aria-hidden className="border-border-strong text-muted-foreground grid size-8 shrink-0 place-items-center rounded-[9px] border border-dashed">
            <PlusIcon className="size-4" />
          </span>
          New workspace
        </button>
        <button
          type="button"
          aria-label="Manage workspaces"
          title="Manage workspaces"
          onClick={onManage}
          className="text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-focus-ring grid size-11 shrink-0 place-items-center rounded-[10px] outline-none focus-visible:ring-2 focus-visible:ring-inset"
        >
          <SettingsIcon className="size-[18px]" aria-hidden />
        </button>
      </div>

      {/* One menu for every row, placed against the row it was opened for. */}
      <DropdownMenu
        open={menu !== null}
        onOpenChange={(open) => {
          if (open) return;
          setMenu(null);
          // The highlight stays on the row; typing carries on where it was.
          inputRef.current?.focus();
        }}
      >
        <DropdownMenuContent
          anchor={menu?.anchor}
          side="right"
          align="start"
          sideOffset={6}
          className="w-[200px]"
        >
          {menu && menuItems(menu.workspace, () => setMenu(null))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/** One workspace: avatar, name and counts, the tick on the current one, and ⋯. */
function Row({
  id,
  entry,
  needle,
  current,
  highlighted,
  menuOpen,
  hasMenu,
  register,
  onPoint,
  onChoose,
  onMenu,
}: {
  id: string;
  entry: Entry;
  needle: string;
  current: boolean;
  highlighted: boolean;
  menuOpen: boolean;
  hasMenu: boolean;
  register: (node: HTMLDivElement | null) => void;
  onPoint: () => void;
  onChoose: (newTab: boolean) => void;
  onMenu: () => void;
}) {
  const { workspace } = entry;
  const meta = [
    countLabel(workspace),
    workspace.shared ? `shared by ${workspace.ownerName}` : null,
    entry.archived ? "archived" : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div
      ref={register}
      id={id}
      role="option"
      aria-selected={current}
      aria-keyshortcuts={hasMenu ? "Shift+F10" : undefined}
      title={workspace.name}
      // Focus stays in the search field, as a combobox's does.
      onMouseDown={(event) => event.preventDefault()}
      onMouseMove={onPoint}
      onClick={(event) => onChoose(event.metaKey || event.ctrlKey)}
      className={cn(
        "group/row flex min-h-12 cursor-pointer items-center gap-3 rounded-[10px] px-2.5 py-2 select-none",
        current ? "bg-ucch-active-bg" : "",
        highlighted && "bg-accent ring-border ring-1 ring-inset",
        !highlighted && "hover:bg-accent",
        "active:bg-muted",
      )}
    >
      <WorkspaceAvatar id={workspace.id} name={workspace.name} logo={workspace.logo} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className={cn("truncate text-sm leading-5 font-medium", entry.archived ? "text-muted-foreground" : "text-foreground")}>
          <Highlighted text={workspace.name} needle={needle} />
        </span>
        <span className="text-muted-foreground truncate text-xs leading-4">{meta}</span>
      </span>
      {current && <CheckIcon aria-hidden className="text-ucch-active size-[18px] shrink-0" />}
      {hasMenu && (
        // For the pointer; the keyboard opens the same menu with → or
        // Shift+F10. A button here would nest one control in another,
        // which a screen reader cannot announce as either.
        <span
          aria-hidden
          onMouseDown={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
          onClick={(event) => {
            event.stopPropagation();
            onMenu();
          }}
          className={cn(
            "text-muted-foreground hover:text-foreground hover:bg-muted grid size-8 shrink-0 place-items-center rounded-lg transition-opacity",
            highlighted || menuOpen ? "bg-muted opacity-100" : "opacity-0 group-hover/row:opacity-100",
          )}
        >
          <MoreHorizontalIcon className="size-4" />
        </span>
      )}
    </div>
  );
}

/** The name with the matched part in the heavier weight. */
function Highlighted({ text, needle }: { text: string; needle: string }) {
  const at = needle ? text.toLowerCase().indexOf(needle) : -1;
  if (at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <mark className="text-foreground bg-transparent font-semibold">{text.slice(at, at + needle.length)}</mark>
      {text.slice(at + needle.length)}
    </>
  );
}
