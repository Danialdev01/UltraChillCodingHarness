import * as React from "react"
import { cookies } from "next/headers"
import { redirect } from "next/navigation"

import { AppHeader } from "@/components/app-header"
import { AppSidebar } from "@/components/app-sidebar"
import { FilesPanelProvider } from "@/components/files-panel"
import { FirstWorkspaceGate } from "@/components/first-workspace-gate"
import { RealtimeProvider } from "@/lib/realtime"
import { RequestedSession } from "@/components/requested-session"
import { RightSidebar } from "@/components/right-sidebar"
import { RouteWarmup } from "@/components/route-warmup"
import { ViewerProvider } from "@/components/viewer"
import { MAIN_CONTENT_ID, SkipLink } from "@/components/skip-link"
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar"
import { WorkspacePage } from "@/components/workspace-page"
import { UploadProgress } from "@/components/upload-progress"
import { UpdateToast } from "@/components/update-toast"
import { LastLocation } from "@/lib/last-location"
import { BootstrapSeed } from "@/lib/queries/bootstrap"
import { QueryProvider } from "@/lib/query-client"
import { getBootstrap, devicePending } from "@/lib/session"
import { ComputerWorkPrompt } from "@/components/computer-work"
import { DeviceApprovalPrompt } from "@/components/device-approval-prompt"
import { ActiveWorkspaceProvider } from "@/lib/workspace-context"
import { ResourcesPanelProvider } from "@/lib/resources-panel"

/**
 * The authenticated chrome every page inside the app renders into: the
 * two-column sidebar, the header, and the session/workspace resolution they
 * both depend on.
 *
 * Rendered by the `(app)` layout rather than by each page, and that is what
 * makes a page switch instant: a layout is kept across navigations, so
 * moving between sections neither refetches the session, the workspaces and
 * the projects nor re-renders the sidebar -- only the page inside changes,
 * and it shows its skeleton (`loading.tsx`) the moment the URL does. Anything
 * here that depends on *which* page is open reads the URL on the client
 * (`AppHeader`, `AppSidebar`) rather than being told by the page.
 *
 * Gated here so an unauthenticated visitor never receives the shell at all,
 * rather than receiving it and having it blank itself out on the client.
 */
export async function AppShell({ children }: { children: React.ReactNode }) {
  const jar = await cookies()

  // One request for everything below: the session, the workspaces, which is
  // open (the address's, else the cookie's last) and its projects and
  // connections. The page inside shares it -- `getBootstrap` is cached for
  // the request -- so a page that asks for its workspace costs nothing more.
  const boot = await getBootstrap()
  // No bootstrap: signed out, or a new device still waiting for approval.
  if (!boot) redirect((await devicePending()) ? "/approve-device" : "/login")
  const session = boot.me

  // SidebarProvider writes `sidebar_state` on toggle but does not read it
  // back, so without this a collapsed sidebar silently re-expands on reload.
  // Absent cookie means expanded, which is the intended default.
  const defaultOpen = jar.get("sidebar_state")?.value !== "false"

  return (
    <SidebarProvider
      defaultOpen={defaultOpen}
      // The app is exactly one screen tall and never scrolls as a document.
      // Without this the shell is `min-h-svh` and grows with its content, so
      // a long conversation pushed the composer off the bottom of the window
      // and took the file tree's height with it -- both of them scrolled away
      // together, and there was nothing to scroll *inside*.
      className="h-svh overflow-hidden"
      // Sourced from the :root token so the portalled workspace-switcher
      // dropdown can size itself to the same width. See globals.css.
      style={{ "--sidebar-width": "var(--ucch-sidebar-width)" } as React.CSSProperties}
    >
      <SkipLink />
      <QueryProvider userId={session.userId} buildId={boot.buildId}>
      <BootstrapSeed data={boot} />
      <LastLocation />
      <ActiveWorkspaceProvider boot={boot}>
        {/* Loads the recent projects' lists once the page is idle, so later clicks find them loaded. */}
        <RouteWarmup />
        {/* "New version available", when a deploy lands while this tab is open. */}
        <UpdateToast />
        {/* How far the files dropped in the chat, the file tree or Resources have got. */}
        <UploadProgress />
        <RealtimeProvider>
          {/* A new device of this account waiting for approval (plan9 §E4). */}
          <DeviceApprovalPrompt />
          <ComputerWorkPrompt />
          {/* A session asked for by address, from UCCH Native's other page. */}
          <React.Suspense fallback={null}>
            <RequestedSession />
          </React.Suspense>
          <ViewerProvider name={session.name ?? session.login ?? "User"}>
            <FilesPanelProvider>
              <ResourcesPanelProvider>
              <AppSidebar />
              {/* overflow-clip, not hidden: a hidden box can still be scrolled by focus
                  or scrollIntoView, which shifted the whole page and left it blank below.
                  The page scrolls inside .ucch-page; <main> itself never should. */}
              <SidebarInset className="min-h-0 overflow-clip">
                <AppHeader />
                {/* The right-hand column -- the file tree or the search results -- is
                    a flex sibling of the page rather than an overlay, so opening it
                    narrows the content instead of covering it; and it lives inside
                    the inset, below the header, so the header stays one unbroken bar
                    across the app. */}
                <div className="flex min-h-0 flex-1">
                  {/* The page scrolls here rather than the window: a chat keeps its
                      composer pinned by bounding its own message list, and a page
                      that is simply long -- the dashboard, a section -- scrolls
                      within the same box. */}
                  <div
                    id={MAIN_CONTENT_ID}
                    tabIndex={-1}
                    className="ucch-page flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto has-[[data-session-stage=active]]:overflow-hidden focus-visible:outline-none"
                  >
                    <WorkspacePage>
                      <FirstWorkspaceGate>{children}</FirstWorkspaceGate>
                    </WorkspacePage>
                  </div>
                  <RightSidebar />
                </div>
              </SidebarInset>
              </ResourcesPanelProvider>
            </FilesPanelProvider>
          </ViewerProvider>
        </RealtimeProvider>
      </ActiveWorkspaceProvider>
      </QueryProvider>
    </SidebarProvider>
  )
}
