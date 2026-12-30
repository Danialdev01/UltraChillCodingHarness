"use client"

import * as React from "react"
import { useMutation, useQuery } from "@tanstack/react-query"
import { ChevronRightIcon, CloudUploadIcon, FolderGitIcon, FolderOpenIcon, LinkIcon, Loader2Icon } from "lucide-react"

import { ComputerChecks } from "@/components/computer-checks"
import { ComputerWorkPrompt, ComputerWorkSettings } from "@/components/computer-work"
import { InlineError } from "@/components/layout/inline-error"
import { SettingsRow, SettingsSection } from "@/components/layout/settings-section"
import { NativeSync } from "@/components/native-sync"
import { ImportToCloudDialog } from "@/components/on-demand"
import { ProviderSettings } from "@/components/provider-settings"
import { SessionLeaveBanner } from "@/components/session-leave-banner"
import { MoveSessionDialog } from "@/components/session-sidebar/move-session-dialog"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Skeleton } from "@/components/ui/skeleton"
import { desktopBridge, shellError, useDesktopSide, type ComputerProject, type ComputerState } from "@/lib/native-client"
import { qk } from "@/lib/query-keys"

/**
 * UCCH Native's window for this computer. The app itself shows the cloud
 * account only; here its owner says what sessions may use on this machine:
 * which projects have a folder, what work is allowed, and the sign-ins.
 */
export function ComputerPage() {
  const inside = useDesktopSide() === "local"
  const state = useQuery({
    queryKey: qk.delegation.folders,
    queryFn: () => desktopBridge()!.computer.state(),
    enabled: inside,
    networkMode: "always",
    retry: false,
    refetchInterval: 10_000,
    staleTime: 0,
  })
  const { refetch } = state
  React.useEffect(() => desktopBridge()?.on("ucch:computer-changed", () => void refetch()), [refetch])

  return (
    <main className="bg-background min-h-svh">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-8 px-4 py-6 sm:px-8">
        <header className="flex flex-col gap-1 px-1">
          <h1 className="text-lg font-semibold">This computer</h1>
          <p className="text-muted-foreground max-w-prose text-sm">
            Your projects and sessions are in the cloud. Here you decide what they may use on this computer.
          </p>
        </header>
        {state.data?.connect && <ConnectProject key={state.data.connect.hash} project={state.data.connect} folder={state.data.folder} onDone={() => void refetch()} />}
        <Projects data={state.data} error={state.error} refetch={() => void refetch()} />
        <ComputerWorkSettings />
        <ProviderSettings />
        <ComputerChecks />
      </div>
      <ComputerWorkPrompt />
    </main>
  )
}

/** The cloud project someone wants to run here. */
function ConnectProject({ project, folder, onDone }: { project: NonNullable<ComputerState["connect"]>; folder: string; onDone: () => void }) {
  const connect = useMutation({
    networkMode: "always",
    mutationFn: (how: "clone" | "folder") => desktopBridge()!.computer.connect(project.hash, how),
    onSuccess: (made) => made && onDone(),
  })
  const busy = connect.isPending
  return (
    <SettingsSection icon={LinkIcon} title={`Connect ${project.name}`} description="Sessions that run on this computer need a copy of the project here. They work in a separate copy, never in the folder itself." bare>
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={busy || !project.repo} onClick={() => connect.mutate("clone")}>
            {busy && connect.variables === "clone" ? <Loader2Icon className="animate-spin" /> : <FolderGitIcon />}
            Clone it here
          </Button>
          <Button size="sm" variant="outline" disabled={busy || !project.repo} onClick={() => connect.mutate("folder")}>
            <FolderOpenIcon />
            Use a folder I have
          </Button>
        </div>
        <p className="text-muted-foreground text-xs break-words">
          {project.repo ? `Clones into ${folder}, with the Git sign-in of this computer.` : "This project has no Git repository address. Add a remote to it in the cloud first."}
        </p>
        {connect.error && <InlineError>{shellError(connect.error)}</InlineError>}
      </div>
    </SettingsSection>
  )
}

function Projects({ data, error, refetch }: { data: ComputerState | undefined; error: unknown; refetch: () => void }) {
  const [importing, setImporting] = React.useState<ComputerProject | null>(null)
  const alone = data && !data.offline ? data.projects.filter((project) => !project.cloud) : []
  const options = useQuery({
    queryKey: ["cloud-import-options"],
    queryFn: () => desktopBridge()!.cloudImport.options(),
    enabled: alone.length > 0,
    networkMode: "always",
    retry: false,
    staleTime: 30_000,
  })
  return (
    <SettingsSection
      icon={FolderGitIcon}
      title="Projects on this computer"
      description={
        alone.length > 0
          ? "Some of these are only here, so the app no longer lists them. Import them to go on with them in the cloud. Their folders stay where they are."
          : "Cloud projects that have a folder here, so sessions can run on this computer."
      }
    >
      {error ? (
        <div className="p-4"><InlineError>{shellError(error)}</InlineError></div>
      ) : !data ? (
        <div className="flex flex-col gap-2 px-4 py-3"><Skeleton className="h-3.5 w-48" /><Skeleton className="h-3 w-72" /></div>
      ) : (
        <>
          {data.offline && <p role="status" className="text-muted-foreground px-4 py-3 text-sm">The cloud cannot be reached, so what is in it is not shown.</p>}
          {options.error && <div className="p-4"><InlineError>Your cloud account could not be asked about imports: {shellError(options.error)}</InlineError></div>}
          {options.data === null && <p className="text-muted-foreground px-4 py-3 text-sm">Your server needs an update before projects can be imported.</p>}
          {data.projects.length === 0 && (
            <p className="text-muted-foreground px-4 py-3 text-sm">None yet. In a new session, choose this computer under Where, then connect the project.</p>
          )}
          {data.projects.map((project) => (
            <div key={project.id}>
              <SettingsRow
                label={project.name}
                description={<span className="break-all">{project.path}{project.cloud ? ` · ${project.cloud.name} in the cloud` : data.offline ? "" : " · Only on this computer"}</span>}
              >
                {!project.cloud && !data.offline && (
                  <Button size="sm" variant="outline" disabled={!options.data} onClick={() => setImporting(project)}>
                    <CloudUploadIcon />
                    Import to cloud
                  </Button>
                )}
              </SettingsRow>
              <ProjectMore project={project} offline={data.offline} />
            </div>
          ))}
        </>
      )}
      {importing && options.data && (
        <ImportToCloudDialog
          project={importing}
          accounts={options.data.accounts}
          workspaces={options.data.workspaces}
          open
          onOpenChange={(open) => {
            if (open) return
            setImporting(null)
            refetch()
            // An account connected in the cloud meanwhile.
            void options.refetch()
          }}
        />
      )}
    </SettingsSection>
  )
}

/** File sync, and the chats that live only here. Asked for, so their state is looked up only then. */
function ProjectMore({ project, offline }: { project: ComputerProject; offline: boolean }) {
  const [open, setOpen] = React.useState(false)
  const [moving, setMoving] = React.useState<ComputerProject["sessions"][number] | null>(null)
  const count = project.sessions.length
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="px-4 pb-3">
      <CollapsibleTrigger className="text-muted-foreground hover:text-foreground focus-visible:ring-focus-ring flex items-center gap-1 rounded text-xs outline-none focus-visible:ring-2">
        <ChevronRightIcon className={open ? "size-3.5 rotate-90 transition-transform" : "size-3.5 transition-transform"} aria-hidden />
        {count ? `File sync and ${count === 1 ? "1 older chat" : `${count} older chats`}` : "File sync"}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="flex flex-col gap-4 pt-3 text-xs">
          <NativeSync hash={project.hash} offline={offline} />
          {count > 0 && (
            <div className="flex flex-col gap-2">
              <p className="text-muted-foreground">
                {project.cloud
                  ? "These chats are only on this computer. Move one to the cloud to go on with it."
                  : "These chats are only on this computer. Import the project first, then move them."}
              </p>
              <ul className="flex flex-col gap-2">
                {project.sessions.map((session) => (
                  <li key={session.id} className="flex flex-col gap-2">
                    <div className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-sm">{session.title}</span>
                      <Button size="sm" variant="ghost" disabled={!project.cloud || offline} onClick={() => setMoving(session)}>Move to the cloud…</Button>
                    </div>
                    <SessionLeaveBanner hash={session.hash} project={project} />
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </CollapsibleContent>
      <MoveSessionDialog session={moving && { ...moving, project: { id: project.id } }} onOpenChange={(next) => !next && setMoving(null)} />
    </Collapsible>
  )
}
