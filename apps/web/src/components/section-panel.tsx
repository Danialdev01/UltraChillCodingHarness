"use client"

import * as React from "react"
import { useQueryClient } from "@tanstack/react-query"
import {
  ArrowLeftIcon,
  LayersIcon,
  PlusIcon,
} from "lucide-react"

import { ConnectionsPanel } from "@/components/database/connections-panel"
import { SshHostsPanel } from "@/components/terminal/ssh-hosts-panel"
import { KnowledgePanel } from "@/components/knowledge/knowledge-panel"
import { SessionSidebar } from "@/components/session-sidebar/session-sidebar"
import {
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar"
import {
  HOME,
  SETTINGS,
  ADMIN,
  TASKS,
  WORKSPACE_SETTINGS,
  type Section,
} from "@/lib/sections"
import { prefetchProject } from "@/lib/preload"
import { useAgentActivity } from "@/lib/realtime"
import { listedWorkspaces } from "@/lib/listed-workspaces"
import type { Project, Workspace } from "@/lib/session"
import { settingsPageHref } from "@/lib/sections"
import { countLabel } from "@/lib/workspace-api"
import type { DatabaseConnectionSummary } from "@ucch/protocol"
import { TransitionLink } from "@/lib/view-transitions"
import { useProjectHref } from "@/lib/workspace-context"
import { NewSessionDialog } from "@/components/on-demand"
import { ProjectStackIcon } from "@/components/project-stack-icon"
import { ListRowsSkeleton } from "@/components/page-skeletons"
import { SettingsNav } from "@/components/settings-nav"
import { TasksNav } from "@/components/tasks/tasks-nav"
import { LogoTile } from "@/components/sidebar/workspace-logo"

/**
 * The contents of the sidebar's second column, for the section the current
 * page belongs to.
 *
 * Dashboard (the Home icon) lists the workspace's projects: the panel is how
 * you get to one, and a sidebar column that holds a sentence you have already
 * read is a column doing nothing. Settings lists its pages, each a route of its own,
 * with the lit row read off the URL. The remaining sections show their own one-line
 * description rather than fake rows, so the shell never implies a feature
 * that does not exist yet.
 */
/**
 * The sections whose panel is the project list rather than a description.
 *
 * A set rather than a field on `Section` because it is a fact about this
 * panel, not about the sections themselves -- `sections.ts` is also read by
 * the rail and the pages, neither of which cares.
 */
const LISTS_PROJECTS: ReadonlySet<string> = new Set(["dashboard"])

export function SectionPanel({
  section,
  projects,
  connections = [],
  workspaces = [],
  workspaceId = "",
  sessionWorkspace = false,
  activeProjectHash,
  compact = false,
  loading = false,
  onNavigate,
}: {
  section: Section
  projects: Project[]
  /** The workspace's saved database servers, for the Database section. */
  connections?: DatabaseConnectionSummary[]
  /** Every workspace the caller belongs to, for the root page's list. */
  workspaces?: Workspace[]
  workspaceId?: string
  /** The workspace holds sessions: flat cards, no pages to unfold. */
  sessionWorkspace?: boolean
  activeProjectHash?: string
  /**
   * Drops the per-row action menu and the delete dialog.
   *
   * For the collapsed rail's hover flyout, which is dismissed the moment the
   * pointer leaves it: a menu opened inside one would be torn down on the way
   * to it, and a confirmation dialog even more so. The flyout is for going
   * somewhere; managing a project is what the panel is for.
   */
  compact?: boolean
  /** The workspace's lists are still on their way. */
  loading?: boolean
  /** Called when a row is followed, so a flyout can close itself. */
  onNavigate?: () => void
}) {
  const queryClient = useQueryClient()
  const agentStatusOf = useAgentActivity()
  const hrefOf = useProjectHref()

  // The project a session is being started in. One dialog for the whole
  // list rather than one per row: only ever one is open.
  const [newSessionFor, setNewSessionFor] = React.useState<Project | null>(null)

  // The full panel lists sessions, by themselves or under their projects
  // (`SessionSidebar`). The collapsed rail's flyout keeps the plain project
  // list below: it is for going somewhere, not for managing sessions.
  const activeWorkspace = workspaces.find((w) => w.id === workspaceId)
  // The skills workspace has its one chat: no lists, and the way back.
  if (LISTS_PROJECTS.has(section.id) && activeWorkspace?.kind === "skills") {
    return (
      <SidebarGroup className="px-0">
        {!compact && <SidebarGroupLabel className="px-4">Skills chat</SidebarGroupLabel>}
        <SidebarGroupContent>
          <p className="text-muted-foreground px-4 py-2 text-sm text-pretty">
            Ask here for a new skill, or a change to one. Each is checked before sessions can use it.
          </p>
          <SidebarMenu className="px-2">
            <SidebarMenuItem>
              <SidebarMenuButton onClick={onNavigate} render={<TransitionLink href={settingsPageHref("skills")} />}>
                <ArrowLeftIcon />
                <span>Back to Skills</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarGroupContent>
      </SidebarGroup>
    )
  }

  if (LISTS_PROJECTS.has(section.id) && !compact && activeWorkspace) {
    return (
      <SessionSidebar
        workspace={activeWorkspace}
        projects={projects}
        activeProjectHash={activeProjectHash}
        onNavigate={onNavigate}
      />
    )
  }

  if (LISTS_PROJECTS.has(section.id)) {
    return (
      <SidebarGroup className="px-0">
        {!compact && <SidebarGroupLabel className="px-4">Projects</SidebarGroupLabel>}
        <SidebarGroupContent>
          {projects.length === 0 ? (
            <p className="text-muted-foreground px-4 py-2 text-sm">
              No projects in this workspace yet. Use the New project button above to clone a repository or start
              an empty one.
            </p>
          ) : (
            // The row rhythm is the menu's gap rather than padding on each
            // item, so the row box and its button stay the same height --
            // which is what keeps the absolutely positioned action centred.
            <SidebarMenu className="gap-0.5 px-2">
              {projects.map((project) => {
                const isActive = project.hash === activeProjectHash
                const agent = agentStatusOf(project)
                return (
                  <SidebarMenuItem key={project.id}>
                    <SidebarMenuButton
                      // Room for the action at the right edge.
                      className={compact ? undefined : "pr-8"}
                      isActive={isActive}
                      onClick={() => onNavigate?.()}
                      // Only the first few projects' lists are loaded at
                      // boot; the rest are fetched on the way to a click.
                      // A session workspace's rows have no lists.
                      onPointerEnter={sessionWorkspace ? undefined : () => prefetchProject(queryClient, project.hash)}
                      render={<TransitionLink href={hrefOf(project.hash)} />}
                    >
                      <ProjectStackIcon stack={project.stack} />
                      <span className="truncate">{project.name}</span>
                      {/* Every session in the project at once: blue while
                          one works, red when the last to end failed or hit a
                          limit, green for a moment after one finishes. */}
                      {agent !== "idle" && (
                        <>
                          <span className="ucch-status-dot" data-status={agent} aria-hidden />
                          <span className="sr-only">
                            {agent === "working"
                              ? "(agent working)"
                              : agent === "error"
                                ? "(agent error)"
                                : "(agent done)"}
                          </span>
                        </>
                      )}
                    </SidebarMenuButton>
                    {!compact && (
                      <SidebarMenuAction
                        title={`New session in ${project.name}`}
                        onClick={() => setNewSessionFor(project)}
                      >
                        <PlusIcon />
                        <span className="sr-only">New session in {project.name}</span>
                      </SidebarMenuAction>
                    )}
                  </SidebarMenuItem>
                )
              })}
            </SidebarMenu>
          )}
        </SidebarGroupContent>

        {!compact && newSessionFor && (
          <NewSessionDialog
            project={newSessionFor}
            open
            onOpenChange={(open) => !open && setNewSessionFor(null)}
          />
        )}
      </SidebarGroup>
    )
  }

  if (section.id === HOME.id) {
    const live = listedWorkspaces(workspaces).filter((w) => !w.archived)
    return (
      <SidebarGroup className="px-0">
        {!compact && <SidebarGroupLabel className="px-4">{section.title}</SidebarGroupLabel>}
        <SidebarGroupContent>
          {live.length === 0 ? (
            <p className="text-muted-foreground px-4 py-2 text-sm">{section.blurb}</p>
          ) : (
            <SidebarMenu className="gap-0.5 px-2">
              {live.map((workspace) => (
                <SidebarMenuItem key={workspace.id}>
                  <SidebarMenuButton
                    size="lg"
                    isActive={workspace.id === workspaceId}
                    onClick={onNavigate}
                    // A link, so a workspace can be opened in a new tab like
                    // every other row; the shell follows the address to it.
                    render={<TransitionLink href={`/${workspace.hash}`} />}
                  >
                    {workspace.logo ? (
                      <LogoTile
                        name={workspace.name}
                        logo={workspace.logo}
                        background={workspace.logoBackground}
                        className="size-6 rounded"
                      />
                    ) : (
                      <LayersIcon />
                    )}
                    <div className="grid min-w-0 flex-1 text-left text-sm leading-tight">
                      <span className="truncate font-medium">{workspace.name}</span>
                      <span className="text-muted-foreground truncate text-xs">
                        {countLabel(workspace)}
                      </span>
                    </div>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          )}
        </SidebarGroupContent>
      </SidebarGroup>
    )
  }

  if (section.id === "database") {
    if (loading) return <ListRowsSkeleton className="px-4 py-2" />
    return (
      <ConnectionsPanel
        connections={connections}
        workspaceId={workspaceId}
        compact={compact}
        onNavigate={onNavigate}
      />
    )
  }

  if (section.id === "terminal" && workspaceId) {
    return <SshHostsPanel workspaceId={workspaceId} compact={compact} onNavigate={onNavigate} />
  }

  if (section.id === "knowledge" && workspaceId) {
    return (
      <KnowledgePanel
        workspaceId={workspaceId}
        canWrite={activeWorkspace?.permissions.includes("project.write") ?? false}
        compact={compact}
        onNavigate={onNavigate}
      />
    )
  }

  if (section.id === TASKS.id) return <TasksNav onNavigate={onNavigate} />

  if (section.id === WORKSPACE_SETTINGS.id || section.id === SETTINGS.id || section.id === ADMIN.id) {
    // Keyed, so a search typed in one tree does not filter the other.
    const scope = section.id === SETTINGS.id ? "account" : section.id === ADMIN.id ? "admin" : "workspace"
    return <SettingsNav key={scope} scope={scope} onNavigate={onNavigate} compact={compact} />
  }

  return (
    <SidebarGroup className="px-0">
      {/* The flyout puts the section's name in its own header, so repeating
          it here would label the same thing twice. */}
      {!compact && <SidebarGroupLabel className="px-4">{section.title}</SidebarGroupLabel>}
      <SidebarGroupContent>
        <p className="text-muted-foreground px-4 py-2 text-sm">
          {section.blurb}
        </p>
      </SidebarGroupContent>
    </SidebarGroup>
  )
}
