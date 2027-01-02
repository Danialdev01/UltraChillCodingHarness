import { cn } from "@/lib/utils"
import { BOARD_STAGES, PROJECT_STAGES } from "@ucch/protocol/plain"

import { Skeleton } from "@/components/ui/skeleton"

/**
 * What each page looks like before its data arrives.
 *
 * Every `loading.tsx` under `(app)` and `shared` renders one of these, and so
 * does every component still waiting on its first fetch. They match the
 * page's real layout -- the same padding, the same card and table outlines,
 * the same composer at the foot of a project -- so the page settles into
 * place rather than jumping, and the reader can tell what is coming before it
 * has. The shell around them is already there: they only fill the page box.
 *
 * Widths inside a row are deliberately uneven. A column of identical bars
 * reads as a pattern; bars of different lengths read as text that is on its
 * way.
 */

/** `PageHeading`: an h1-sized title, a line of description, an action. */
export function PageHeadingSkeleton({ action = true }: { action?: boolean }) {
  return (
    <div className="flex items-end justify-between gap-4" aria-hidden>
      <div className="flex flex-col gap-2">
        <Skeleton className="h-6 w-40" />
        <Skeleton className="h-3.5 w-72 max-w-full opacity-70" />
      </div>
      {action && <Skeleton className="h-7 w-28 shrink-0" />}
    </div>
  )
}

/** The projects table: a header row, then a handful of rows. */
export function ProjectsTableSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <div className="rounded-lg border">
      <div className="flex items-center gap-4 border-b px-4 py-3">
        <Skeleton className="h-3 w-16" />
        <Skeleton className="h-3 w-10" />
        <Skeleton className="h-3 w-16" />
        <Skeleton className="ml-auto h-3 w-12" />
        <Skeleton className="h-3 w-16" />
      </div>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center gap-4 border-b px-4 py-3 last:border-b-0">
          <div className="flex w-56 flex-col gap-1.5">
            <Skeleton className="h-3.5" style={{ width: `${60 + ((i * 17) % 35)}%` }} />
            <Skeleton className="h-3 w-4/5 opacity-70" />
          </div>
          <Skeleton className="h-3 w-12" />
          <div className="flex items-center gap-2">
            <Skeleton className="size-2 rounded-full" />
            <Skeleton className="h-3 w-14" />
          </div>
          <Skeleton className="ml-auto h-3 w-6" />
          <Skeleton className="h-3 w-20" />
        </div>
      ))}
    </div>
  )
}

/** Code: just the table. */
export function CodeSkeleton() {
  return (
    <div className="flex flex-1 flex-col gap-4 p-4">
      <ProjectsTableSkeleton />
    </div>
  )
}

/** One of the dashboard's stat cards. */
export function StatCardSkeleton() {
  return (
    <div className="flex flex-col rounded-lg border p-4">
      <div className="flex items-center gap-2">
        <Skeleton className="size-4 rounded-sm" />
        <Skeleton className="h-3 w-16" />
      </div>
      <Skeleton className="mt-3 h-8 w-14" />
      <Skeleton className="mt-2 h-3.5 w-28" />
      <Skeleton className="mt-3 h-3 w-20 opacity-70" />
    </div>
  )
}

/** The dashboard's row of four stat cards, as `DashboardStats` lays them out. */
export function DashboardStatsSkeleton({ className }: { className?: string }) {
  return (
    <div className={cn("grid gap-4 sm:grid-cols-2 xl:grid-cols-4", className)}>
      {Array.from({ length: 4 }, (_, i) => (
        <StatCardSkeleton key={i} />
      ))}
    </div>
  )
}

/**
 * Settings: sections of rows, as `SettingsSection` draws them -- a heading
 * above a card, label and description on the left of each row, the control
 * on the right. Same frame as `PageContainer width="prose"`.
 */
export function SettingsSkeleton() {
  return (
    <div className="flex flex-1 flex-col p-4 sm:p-6" aria-hidden>
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-8">
        {[2, 3].map((rows, i) => (
          <div key={i} className="flex flex-col gap-2.5">
            <div className="flex flex-col gap-1.5 px-1">
              <Skeleton className="h-4 w-32" />
              <Skeleton className="h-3 w-72 max-w-full opacity-70" />
            </div>
            <div className="bg-card divide-y rounded-lg border">
              {Array.from({ length: rows }, (_, j) => (
                <div key={j} className="flex items-center justify-between gap-6 px-4 py-3">
                  <div className="flex flex-col gap-1.5">
                    <Skeleton className="h-3.5 w-36" />
                    <Skeleton className="h-3 w-56 max-w-full opacity-70" />
                  </div>
                  <Skeleton className="h-7 w-28 shrink-0" />
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

/**
 * The API keys page's cards, drawn at their real size: an icon tile and a
 * title, the 40px key row, and the footer strip.
 */
export function ApiKeysSkeleton({ count = 2 }: { count?: number }) {
  return (
    <div className="flex flex-col gap-4" aria-hidden>
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="bg-card overflow-hidden rounded-lg border">
          <div className="flex flex-col gap-4 p-4">
            <div className="flex items-start gap-3">
              <Skeleton className="size-8 rounded-md" />
              <div className="flex flex-col gap-2">
                <Skeleton className="h-4 w-40" />
                <Skeleton className="h-3.5 w-64 max-w-full opacity-70" />
              </div>
            </div>
            <Skeleton className="h-8 w-full" />
          </div>
          <div className="bg-muted/40 border-t px-4 py-3">
            <Skeleton className="h-3 w-72 max-w-full opacity-70" />
          </div>
        </div>
      ))}
    </div>
  )
}

/**
 * A project: an empty conversation above a composer.
 *
 * The composer is drawn at its real height so the page does not jump when the
 * live one takes its place -- it is the one thing on this page the eye is
 * already looking for.
 */
export function ProjectSkeleton() {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-hidden p-3 md:p-4">
        <div className="mx-auto flex max-w-3xl flex-col gap-4">
          <ConversationSkeleton />
        </div>
      </div>
      <div className="shrink-0 border-t p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:p-4 md:pb-[max(26px,env(safe-area-inset-bottom))]">
        <div className="mx-auto flex w-full max-w-[57.6rem] flex-col gap-2">
          <div className="border-input bg-background flex flex-col rounded-xl border">
            <Skeleton className="mx-3 mt-3 mb-1 h-5 w-40 opacity-60" />
            <div className="flex items-center gap-1 px-2 pb-2">
              <Skeleton className="size-8 rounded-full" />
              <Skeleton className="ml-auto size-8 rounded-full" />
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Skeleton className="h-7 w-36 rounded-lg" />
            <Skeleton className="h-7 w-24 rounded-lg" />
            <Skeleton className="ml-auto h-7 w-20 rounded-lg" />
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * The messages of a conversation on their way: a prompt, a reply, a prompt,
 * a reply. The chat draws it inside its own message column while the thread's
 * history replays.
 */
export function ConversationSkeleton() {
  return (
    <>
      <div className="flex justify-end">
        <Skeleton className="h-9 w-2/5 rounded-lg" />
      </div>
      <div className="flex flex-col gap-2">
        <Skeleton className="h-3.5 w-full" />
        <Skeleton className="h-3.5 w-11/12" />
        <Skeleton className="h-3.5 w-3/5" />
      </div>
      <div className="flex justify-end">
        <Skeleton className="h-9 w-1/4 rounded-lg" />
      </div>
      <div className="flex flex-col gap-2">
        <Skeleton className="h-3.5 w-10/12" />
        <Skeleton className="h-3.5 w-1/2" />
      </div>
    </>
  )
}

/**
 * Notes: the documentation's view tabs, the notes' own top bar, an empty
 * page, and the tree column at the right. The bars and the column are drawn
 * at their real sizes -- 2.75rem, 2.5rem and 15rem -- so the live ones take
 * their place without the page shifting. In a session (`embedded`) the tabs
 * and the tree are in the session's own sidebar, so only the page is drawn.
 */
export function NotesSkeleton({ embedded = false }: { embedded?: boolean }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {!embedded && (
        <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b px-2 md:px-4">
          <Skeleton className="h-8 w-72 rounded-lg" />
          <Skeleton className="size-7 rounded-md" />
        </div>
      )}
      <div className="flex min-h-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="flex h-10 items-center gap-2 border-b pr-2 pl-4">
            <div className="flex flex-1 items-center gap-2">
              <Skeleton className="h-3 w-16" />
              <Skeleton className="h-3 w-3 opacity-50" />
              <Skeleton className="h-3 w-24" />
            </div>
            <Skeleton className="size-6 rounded-md" />
            <Skeleton className="size-6 rounded-md" />
          </div>
          <div className="min-h-0 flex-1 overflow-hidden">
            <div className="mx-auto w-full max-w-3xl px-4 py-12 md:px-8">
              <Skeleton className="mb-6 h-9 w-2/5" />
              <Skeleton className="mb-3 h-4 w-full" />
              <Skeleton className="mb-3 h-4 w-11/12" />
              <Skeleton className="h-4 w-3/5" />
            </div>
          </div>
        </div>
        {!embedded && (
          <aside className="bg-sidebar/40 hidden w-60 shrink-0 flex-col border-l md:flex">
            <div className="flex h-10 items-center justify-between border-b px-3">
              <Skeleton className="h-3 w-12" />
              <Skeleton className="size-6 rounded-md" />
            </div>
            <TreeRowsSkeleton />
          </aside>
        )}
      </div>
    </div>
  )
}

/** The documentation sidebar: its header, its toolbar, then the page rows. */
export function DocsSidebarSkeleton() {
  return (
    <>
      <div className="flex h-10 shrink-0 items-center gap-2 border-b px-4">
        <Skeleton className="size-4 rounded-sm" />
        <Skeleton className="h-3 w-28" />
      </div>
      <div className="flex h-[37px] shrink-0 items-center border-b px-4">
        <Skeleton className="h-2.5 w-24" />
      </div>
      <div className="h-[22px]" />
      <TreeRowsSkeleton rows={8} dense />
    </>
  )
}

/**
 * The Git view: the toolbar's two wide buttons, the changes column with its
 * tab strip and rows, and a diff on the right. Drawn at the real widths --
 * 3rem toolbar, 20rem column -- so the live view slots in without a jump.
 */
export function GitSkeleton() {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-12 items-stretch border-b">
        {[0, 1].map((i) => (
          <div key={i} className="flex w-44 max-md:w-auto max-md:flex-1 items-center gap-3 border-r px-3">
            <Skeleton className="size-4 rounded-sm" />
            <div className="flex flex-1 flex-col gap-1.5">
              <Skeleton className="h-3" style={{ width: i === 0 ? "55%" : "70%" }} />
              <Skeleton className="h-2.5 opacity-60" style={{ width: i === 0 ? "80%" : "60%" }} />
            </div>
          </div>
        ))}
      </div>
      <div className="flex min-h-0 flex-1">
        <div className="flex w-full shrink-0 flex-col md:w-80 md:border-r">
          <div className="grid h-9 grid-cols-2 border-b">
            <div className="flex items-center justify-center">
              <Skeleton className="h-3 w-16" />
            </div>
            <div className="flex items-center justify-center">
              <Skeleton className="h-3 w-14 opacity-60" />
            </div>
          </div>
          <div className="flex items-center gap-2 border-b px-3 py-2">
            <Skeleton className="size-3.5 rounded-sm" />
            <Skeleton className="h-3 w-24" />
          </div>
          <div className="flex flex-col gap-1 px-3 py-2">
            {Array.from({ length: 6 }, (_, i) => (
              <div key={i} className="flex items-center gap-2 py-1">
                <Skeleton className="size-3.5 rounded-sm" />
                <Skeleton className="size-3.5 rounded-sm" />
                <Skeleton className="h-3" style={{ width: `${45 + ((i * 23) % 40)}%` }} />
                <Skeleton className="ml-auto size-4 rounded-sm" />
              </div>
            ))}
          </div>
          <div className="mt-auto flex flex-col gap-2 border-t p-3">
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-7 w-full" />
          </div>
        </div>
        <div className="flex min-w-0 flex-1 flex-col max-md:hidden">
          <div className="flex h-8 items-center gap-2 border-b px-3">
            <Skeleton className="size-3.5 rounded-sm" />
            <Skeleton className="h-3 w-40" />
          </div>
          <div className="flex flex-col gap-1.5 p-3">
            {Array.from({ length: 12 }, (_, i) => (
              <div key={i} className="flex items-center gap-3">
                <Skeleton className="h-3 w-6 opacity-50" />
                <Skeleton className="h-3 w-6 opacity-50" />
                <Skeleton className="h-3" style={{ width: `${20 + ((i * 37) % 55)}%` }} />
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * A database view: the tab strip across the top and a table of rows below
 * it. This is what a page under the database layout shows while it loads,
 * inside the shell the layout already drew.
 */
export function DatabaseViewSkeleton() {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex h-10 items-center gap-4 border-b px-4">
        {[14, 8, 12, 12, 20].map((w, i) => (
          <Skeleton key={i} className="h-3" style={{ width: `${w * 4}px` }} />
        ))}
      </div>
      <div className="flex flex-col gap-3 p-4">
        <div className="flex items-center gap-2">
          <Skeleton className="h-8 w-40" />
          <Skeleton className="ml-auto h-8 w-24" />
        </div>
        <div className="rounded-lg border">
          <TableRowsSkeleton />
        </div>
      </div>
    </div>
  )
}

/**
 * A database before its connection is known: the view, and the tables
 * column at the right at its real 16rem so the live one takes its place
 * without the page shifting.
 */
export function DatabaseSkeleton() {
  return (
    <div className="flex min-h-0 flex-1">
      <DatabaseViewSkeleton />
      <aside className="bg-sidebar/40 hidden w-64 shrink-0 flex-col border-l md:flex">
        <div className="flex h-10 items-center justify-between border-b px-3">
          <Skeleton className="h-3 w-20" />
          <Skeleton className="size-6 rounded-md" />
        </div>
        <div className="flex flex-col gap-1 px-3 py-2">
          {Array.from({ length: 7 }, (_, i) => (
            <div key={i} className="flex items-center gap-2 py-1">
              <Skeleton className="size-3.5 rounded-sm" />
              <Skeleton className="h-3" style={{ width: `${40 + ((i * 23) % 45)}%` }} />
            </div>
          ))}
        </div>
      </aside>
    </div>
  )
}

/** The Database section's front page: its cards, its toolbar, and a server's databases. */
export function ConnectionOverviewSkeleton() {
  return (
    <div className="flex flex-col gap-6 p-4 sm:p-6">
      <DashboardStatsSkeleton className="grid-cols-2 gap-2 sm:gap-4" />
      <div className="flex items-center gap-2">
        <Skeleton className="h-7 w-52" />
        <Skeleton className="ml-auto h-7 w-32" />
      </div>
      <div className="rounded-lg border">
        <div className="flex items-center gap-3 border-b p-4">
          <Skeleton className="size-5 rounded-md" />
          <Skeleton className="h-3 w-40" />
        </div>
        <TableRowsSkeleton rows={5} />
      </div>
    </div>
  )
}

/** A connection's page: the tab strip, what the server is, and its databases. */
export function ConnectionSkeleton() {
  return (
    <div className="flex flex-1 flex-col">
      <div className="flex h-10 items-center gap-5 border-b px-4">
        {[18, 8, 12, 24, 12, 12, 14].map((w, i) => (
          <Skeleton key={i} className="h-3 shrink-0" style={{ width: `${w * 4}px` }} />
        ))}
      </div>
      <div className="flex flex-col gap-4 p-4">
        <Skeleton className="h-28 rounded-lg" />
        <div className="rounded-lg border">
          <TableRowsSkeleton />
        </div>
      </div>
    </div>
  )
}

/** The keys table alone, for the workspace to show under its own toolbar. */
export function KeysRowsSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <>
      <div className="h-10 border-b" />
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex h-11 items-center gap-6 border-b px-4">
          <Skeleton className="h-3" style={{ width: `${10 + ((i * 7) % 8)}%` }} />
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-4 w-16 rounded-md" />
          <Skeleton className="h-3 w-32" />
        </div>
      ))}
    </>
  )
}

/**
 * Rows of a tree -- the notes' pages, a file tree -- as an icon beside a
 * name, everything below the first row indented one level.
 */
export function TreeRowsSkeleton({ rows = 5, dense = false }: { rows?: number; dense?: boolean }) {
  // The file tree's compact rows: 22px each, flush, the chevron column
  // reserved before the icon -- the shape `FilesTree` draws at its default.
  if (dense)
    return (
      <div className="flex flex-col">
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className="flex h-[22px] items-center px-2" style={{ paddingLeft: i === 0 ? 8 : 16 }}>
            <span className="mr-0.5 size-4 shrink-0" />
            <Skeleton className="mr-1.5 size-4 shrink-0 rounded-sm" />
            <Skeleton className="h-2.5" style={{ width: `${45 + ((i * 23) % 40)}%` }} />
          </div>
        ))}
      </div>
    )
  return (
    <div className="flex flex-col gap-1 px-3 py-2">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center gap-2 py-1" style={{ paddingLeft: i === 0 ? 0 : 12 }}>
          <Skeleton className="size-3.5 rounded-sm" />
          <Skeleton className="h-3" style={{ width: `${45 + ((i * 23) % 40)}%` }} />
        </div>
      ))}
    </div>
  )
}

/** The items of a list or a picker's menu: one line of text each. */
export function ListRowsSkeleton({ rows = 4, className }: { rows?: number; className?: string }) {
  return (
    <div className={className ?? "flex flex-col gap-2 p-2"}>
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} className="h-3.5" style={{ width: `${40 + ((i * 23) % 45)}%` }} />
      ))}
    </div>
  )
}

/** Lines of code or text on their way: thin bars of uneven length. */
export function CodeLinesSkeleton({ rows = 14 }: { rows?: number }) {
  return (
    <div className="flex flex-col gap-1.5 p-3">
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} className="h-3" style={{ width: `${20 + ((i * 37) % 60)}%` }} />
      ))}
    </div>
  )
}

/** A page of notes before it opens: the title, then a few lines. */
export function NotePageSkeleton() {
  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-12 md:px-8">
      <Skeleton className="mb-6 h-9 w-2/5" />
      <Skeleton className="mb-3 h-4 w-full" />
      <Skeleton className="h-4 w-3/5" />
    </div>
  )
}

/** A Tasks page's header: an icon, the title, and its actions on the right. */
function TasksToolbarSkeleton() {
  return (
    <div className="flex h-11 shrink-0 items-center gap-2 border-b pr-2 pl-4">
      <Skeleton className="size-4 rounded-sm" />
      <Skeleton className="h-3.5 w-20" />
      <div className="flex-1" />
      <Skeleton className="h-7 w-24 rounded-md" />
    </div>
  )
}

/** A Tasks list (Inbox, Planned, a workspace's list): the header, then rows. */
export function TaskListSkeleton() {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <TasksToolbarSkeleton />
      <TaskRowsSkeleton />
    </div>
  )
}

/** A Tasks list's group header and rows, for a page whose header is already drawn. */
export function TaskRowsSkeleton() {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-8 items-center gap-2 border-b px-4">
        <Skeleton className="h-3 w-16" />
      </div>
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i} className="flex h-10 items-center gap-3 border-b px-4">
          <Skeleton className="size-3.5 rounded-sm" />
          <Skeleton className="h-3.5" style={{ width: `${30 + ((i * 17) % 35)}%` }} />
          <div className="flex-1" />
          <Skeleton className="hidden h-4 w-20 rounded-full sm:block" />
          <Skeleton className="size-5 rounded-full" />
        </div>
      ))}
    </div>
  )
}

/**
 * The Planned board: the header, then one column per stage with a card in
 * each. Columns use the board's own sizing so the live one lands in place.
 */
export function TasksSkeleton() {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <TasksToolbarSkeleton />
      <TaskColumnsSkeleton />
    </div>
  )
}

/** The Planned board's columns, for a page whose header is already drawn. */
export function TaskColumnsSkeleton() {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1 gap-3 overflow-x-auto p-4">
        {BOARD_STAGES.map((stage) => (
          <div key={stage} className="bg-muted/30 flex min-w-64 flex-1 basis-0 flex-col rounded-xl border">
            <div className="flex items-center gap-2 px-3 pt-3 pb-2">
              <Skeleton className="h-3.5 w-16" />
              <Skeleton className="h-3 w-3 opacity-60" />
            </div>
            <div className="flex min-h-24 flex-col gap-2 px-2 pb-2">
              <Skeleton className="h-20 rounded-lg" />
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

/** The Projects page's header: its two views, the search and the type. */
export function ProjectsToolbarSkeleton() {
  return (
    <div className="flex h-12 shrink-0 items-center gap-4 border-b px-4">
      <Skeleton className="h-4 w-16" />
      <Skeleton className="h-4 w-12" />
      <div className="flex-1" />
      <Skeleton className="h-8 w-40 rounded-md sm:w-56" />
    </div>
  )
}

/** The Projects board: one column a stage, with the board's own sizing. */
export function ProjectColumnsSkeleton() {
  return (
    <div className="flex min-h-0 flex-1 items-start gap-2.5 overflow-x-auto p-4">
      {PROJECT_STAGES.map((stage, i) => (
        <div key={stage} className="bg-muted/40 flex min-h-full w-[min(18rem,82vw)] min-w-[min(13rem,82vw)] flex-1 flex-col gap-2 rounded-lg p-2.5">
          <Skeleton className="mb-1 h-6 w-24 rounded-md" />
          {Array.from({ length: [1, 2, 3, 1, 1][i]! }, (_, j) => (
            <Skeleton key={j} className="h-20 rounded-lg" />
          ))}
        </div>
      ))}
    </div>
  )
}

/** The Projects page, until its own code is there. */
export function ProjectsPageSkeleton() {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ProjectsToolbarSkeleton />
      <ProjectColumnsSkeleton />
    </div>
  )
}

/** A public site's notes: the page tree on the left, the open page beside it. */
export function PublicNotesSkeleton() {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 max-md:flex-col">
      <aside className="bg-sidebar/40 flex shrink-0 flex-col overflow-y-auto py-2 max-md:max-h-[30%] max-md:border-b md:w-64 md:border-r">
        <ListRowsSkeleton rows={5} className="flex flex-col gap-2 px-3 py-2" />
      </aside>
      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">
        <NotePageSkeleton />
      </div>
    </div>
  )
}

/** A public site's files: the tree on the left, an empty viewer beside it. */
export function PublicDocumentsSkeleton() {
  return (
    <>
      <aside className="bg-sidebar/40 flex w-full shrink-0 flex-col overflow-y-auto py-2 md:w-64 md:border-r">
        <ListRowsSkeleton rows={8} className="flex flex-col gap-2 px-3 py-2" />
      </aside>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col max-md:hidden" />
    </>
  )
}

/** A public site's history: a column of commits, a dot beside each. */
export function PublicTimelineSkeleton() {
  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-10 md:px-8">
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i} className="mb-5 flex gap-4">
          <Skeleton className="size-3 shrink-0 rounded-full" />
          <div className="flex-1">
            <Skeleton className="mb-2 h-3.5" style={{ width: `${45 + ((i * 23) % 40)}%` }} />
            <Skeleton className="h-3 w-32" />
          </div>
        </div>
      ))}
    </div>
  )
}

/** Rows of a data table: a wide cell, a narrow one, and one at the far end. */
export function TableRowsSkeleton({ rows = 6 }: { rows?: number }) {
  return (
    <>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center gap-4 border-b px-3 py-2.5 last:border-b-0">
          <Skeleton className="h-3" style={{ width: `${20 + ((i * 17) % 30)}%` }} />
          <Skeleton className="h-3 w-12" />
          <Skeleton className="ml-auto h-3 w-16" />
        </div>
      ))}
    </>
  )
}

/**
 * The whole app shell, for the one moment there is no shell yet: a hard load
 * of a signed-in page while the server asks who is signed in. The rail and
 * panel on the left, the header bar, and a page of rows -- the same outline
 * the real shell then fills, so nothing jumps when it arrives.
 */
export function ShellSkeleton() {
  return (
    <div className="flex h-svh overflow-hidden" aria-busy="true" aria-label="Loading">
      <div className="bg-sidebar hidden shrink-0 border-r md:flex" style={{ width: "var(--ucch-sidebar-width)" }}>
        <div className="flex w-12 shrink-0 flex-col items-center gap-3 border-r py-3">
          <Skeleton className="size-7 rounded-lg" />
          {Array.from({ length: 5 }, (_, i) => (
            <Skeleton key={i} className="size-7" />
          ))}
          <Skeleton className="mt-auto size-8 rounded-full" />
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-3 p-3">
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-4 w-24" />
          <TreeRowsSkeleton rows={7} />
        </div>
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-14 shrink-0 items-center gap-2 border-b px-3 sm:h-16 sm:px-4">
          <Skeleton className="size-6" />
          <Skeleton className="h-4 w-40" />
          <Skeleton className="ml-auto h-8 w-48" />
        </div>
        <div className="flex flex-1 flex-col gap-4 p-4">
          <ListRowsSkeleton rows={6} />
        </div>
      </div>
    </div>
  )
}

/** The tab strip a tabbed page opens on: a few labels over a rule. */
function TabsBarSkeleton({ tabs = 3 }: { tabs?: number }) {
  return (
    <div className="flex h-9 items-center gap-4 border-b px-3" aria-hidden>
      {Array.from({ length: tabs }, (_, i) => (
        <Skeleton key={i} className="h-3" style={{ width: `${40 + ((i * 23) % 40)}px` }} />
      ))}
    </div>
  )
}

/** The Knowledge section's tab strip, at its real 2.75rem. */
export function KnowledgeNavSkeleton() {
  return (
    <div className="flex h-11 shrink-0 items-center gap-1 border-b px-3" aria-hidden>
      {[48, 44, 50, 104].map((w, i) => (
        <Skeleton key={i} className="h-7 rounded-md" style={{ width: w + 28 }} />
      ))}
    </div>
  )
}

/** Workspace notes: the section's tabs over the notes' own crumb, page and tree. */
export function WorkspaceNotesSkeleton() {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <KnowledgeNavSkeleton />
      <div className="flex min-h-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="flex h-10 items-center gap-2 border-b pr-2 pl-4">
            <div className="flex flex-1 items-center gap-2">
              <Skeleton className="h-3 w-16" />
              <Skeleton className="h-3 w-3 opacity-50" />
              <Skeleton className="h-3 w-24" />
            </div>
            <Skeleton className="size-6 rounded-md" />
            <Skeleton className="size-6 rounded-md" />
          </div>
          <NotePageSkeleton />
        </div>
        <aside className="bg-sidebar/40 hidden w-60 shrink-0 flex-col border-l md:flex">
          <div className="flex h-10 items-center justify-between border-b px-3">
            <Skeleton className="h-3 w-12" />
            <Skeleton className="size-6 rounded-md" />
          </div>
          <TreeRowsSkeleton />
        </aside>
      </div>
    </div>
  )
}

/** The notes graph: the tabs, then the canvas. */
export function KnowledgeGraphSkeleton() {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <KnowledgeNavSkeleton />
      <div className="flex min-h-0 flex-1 flex-col p-4">
        <Skeleton className="h-[min(72vh,680px)] w-full rounded-lg" />
      </div>
    </div>
  )
}

/** Notes search: the tabs, the search box, and rows. */
export function KnowledgeSearchSkeleton() {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <KnowledgeNavSkeleton />
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-4 py-6">
        <Skeleton className="h-10 w-full rounded-md" />
        <ListRowsSkeleton rows={4} />
      </div>
    </div>
  )
}

/** Knowledge: the heading, then a grid of base cards. */
export function KnowledgeIndexSkeleton() {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <KnowledgeNavSkeleton />
      <div className="flex flex-1 flex-col p-4 sm:p-6">
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-6">
          <PageHeadingSkeleton />
          <KnowledgeCardsSkeleton />
        </div>
      </div>
    </div>
  )
}

/** The knowledge base cards, as the index and the Manage tab draw them. */
export function KnowledgeCardsSkeleton({ cards = 3 }: { cards?: number }) {
  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3" aria-hidden>
      {Array.from({ length: cards }, (_, i) => (
        <div key={i} className="flex h-[132px] flex-col gap-2 rounded-lg border p-4">
          <Skeleton className="h-4" style={{ width: `${45 + ((i * 19) % 35)}%` }} />
          <Skeleton className="h-3 w-4/5 opacity-70" />
          <div className="mt-auto flex gap-3">
            <Skeleton className="h-3 w-14" />
            <Skeleton className="h-3 w-16" />
            <Skeleton className="h-3 w-12" />
          </div>
        </div>
      ))}
    </div>
  )
}

/** One knowledge base: its heading, the tabs, and the document rows. */
export function KnowledgeBaseSkeleton() {
  return (
    <div className="flex flex-1 flex-col p-4 sm:p-6">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6">
        <PageHeadingSkeleton />
        <div className="flex flex-col gap-4">
          <TabsBarSkeleton tabs={3} />
          <ListRowsSkeleton rows={5} />
        </div>
      </div>
    </div>
  )
}

/**
 * The Terminal page before its servers are known: the tab strip with its
 * Files and Agent buttons at their real height, and one pane's header over
 * a screen of uneven lines.
 */
export function TerminalWorkspaceSkeleton() {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex h-10 shrink-0 items-center border-b">
        <div className="flex h-full items-center gap-2 border-r px-3">
          <Skeleton className="size-3.5 rounded-sm" />
          <Skeleton className="h-3 w-24" />
        </div>
        <Skeleton className="ml-2 size-6 rounded-md" />
        <div className="ml-auto flex items-center gap-2 px-2">
          <Skeleton className="h-7 w-16 rounded-md" />
          <Skeleton className="h-7 w-16 rounded-md" />
        </div>
      </div>
      <div className="flex h-8 shrink-0 items-center gap-2 border-b px-2">
        <Skeleton className="size-2 rounded-full" />
        <Skeleton className="h-3 w-28" />
      </div>
      <div className="flex flex-col gap-2 p-3">
        {[46, 70, 32, 58, 24, 64, 40].map((w, i) => (
          <Skeleton key={i} className="h-3" style={{ width: `${w}%` }} />
        ))}
      </div>
    </div>
  )
}

/** The Browser view: the sessions column, the address bar and the page. */
export function BrowserViewSkeleton() {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 max-md:flex-col">
      <div className="flex shrink-0 flex-col gap-2 overflow-hidden p-3 pt-0 max-md:max-h-[35%] max-md:border-b md:w-64 md:border-r">
        <div className="-mx-3 flex h-10 items-center justify-between border-b px-3">
          <Skeleton className="h-3 w-16" />
          <Skeleton className="size-6 rounded-md" />
        </div>
        {[70, 55, 80].map((w, i) => (
          <div key={i} className="flex flex-col gap-1.5 py-1">
            <Skeleton className="h-3.5" style={{ width: `${w}%` }} />
            <Skeleton className="h-2.5 w-24" />
          </div>
        ))}
      </div>
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex h-10 shrink-0 items-center gap-2 border-b px-2">
          <Skeleton className="size-6 rounded-md" />
          <Skeleton className="size-6 rounded-md" />
          <Skeleton className="h-7 flex-1 rounded-md" />
          <Skeleton className="h-7 w-28 rounded-md" />
        </div>
        <div className="h-7 shrink-0 border-b" />
        <div className="flex h-10 shrink-0 items-center gap-2 border-b px-2">
          <Skeleton className="h-7 w-72 rounded-md" />
          <Skeleton className="ml-auto h-7 w-28 rounded-md" />
        </div>
        <div className="flex flex-1 items-center justify-center bg-muted p-3">
          <Skeleton className="aspect-video w-4/5 rounded-md" />
        </div>
      </div>
    </div>
  )
}

/** The Design board before tldraw and the design arrive: the toolbar over an empty artboard. */
export function DesignCanvasSkeleton() {
  return (
    <div className="relative flex min-h-0 flex-1 items-center justify-center">
      <Skeleton className="absolute top-3 left-1/2 h-10 w-96 -translate-x-1/2 rounded-xl" />
      <Skeleton className="aspect-[4/5] h-2/3 rounded-sm" />
    </div>
  )
}

/** The whole Design view: its list of designs down the left, the board beside it. */
export function DesignViewSkeleton() {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 max-md:flex-col">
      <div className="flex shrink-0 flex-col gap-2 overflow-hidden p-2 max-md:max-h-[35%] max-md:border-b md:w-56 md:border-r">
        <div className="flex h-9 items-center justify-between px-1">
          <Skeleton className="h-3.5 w-16" />
          <Skeleton className="size-6 rounded-md" />
        </div>
        <ListRowsSkeleton rows={3} className="flex flex-col gap-3 px-2 py-1" />
      </div>
      <DesignCanvasSkeleton />
    </div>
  )
}

/** First setup: a heading, four labelled fields and a button. */
export function SetupSkeleton() {
  return (
    <div className="flex flex-col gap-7" aria-busy="true">
      <div className="flex flex-col gap-3">
        <Skeleton className="size-9 rounded-md" />
        <Skeleton className="h-7 w-56" />
      </div>
      {Array.from({ length: 4 }, (_, i) => (
        <div key={i} className="flex flex-col gap-3">
          <Skeleton className="h-4 w-24" />
          <Skeleton className="h-9 w-full" />
        </div>
      ))}
      <Skeleton className="h-9 w-full" />
    </div>
  )
}
