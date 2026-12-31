"use client"

import * as React from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ArrowLeftIcon, ChevronRightIcon, CloudUploadIcon, FolderGitIcon, LaptopIcon, Loader2Icon } from "lucide-react"

import { ComputerChecks } from "@/components/computer-checks"
import { ComputerWorkSettings } from "@/components/computer-work"
import { InlineError } from "@/components/layout/inline-error"
import { SettingsRow, SettingsSection } from "@/components/layout/settings-section"
import { NativeSync } from "@/components/native-sync"
import { ImportToCloudDialog } from "@/components/on-demand"
import { ProviderSettings } from "@/components/provider-settings"
import { SessionLeaveBanner } from "@/components/session-leave-banner"
import { MoveSessionDialog } from "@/components/session-sidebar/move-session-dialog"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { NativeSelect } from "@/components/ui/native-select"
import { Skeleton } from "@/components/ui/skeleton"
import { desktopBridge, shellError, useDesktopSide, type ComputerProject, type ComputerState } from "@/lib/native-client"
import { qk } from "@/lib/query-keys"

/**
 * UCCH Native's own page, which the app draws in Settings → This device.
 * Its owner says here what sessions may use on this machine: which projects
 * have a folder, what work is allowed, and the sign-ins. The site around it
 * cannot read it or press anything on it.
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
  const client = useQueryClient()
  React.useEffect(() => desktopBridge()?.on("ucch:computer-changed", () => {
    void refetch()
    void client.invalidateQueries({ queryKey: qk.delegation.computer })
  }), [refetch, client])
  // As light or dark as the page around it.
  React.useEffect(() => desktopBridge()?.on("ucch:device-theme", (mode) => {
    if (mode !== "light" && mode !== "dark") return
    document.documentElement.setAttribute("data-theme-mode", mode)
    document.documentElement.classList.toggle("dark", mode === "dark")
  }), [])

  return (
    <main className="bg-background min-h-svh">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-8 px-4 py-6 sm:px-8">
        <header className="flex flex-col gap-1 px-1">
          {state.data?.full && (
            <Button size="sm" variant="ghost" className="-ml-2 self-start" onClick={() => void desktopBridge()!.computer.back()}>
              <ArrowLeftIcon />
              Back
            </Button>
          )}
          <h1 className="text-lg font-semibold">This device</h1>
          <p className="text-muted-foreground max-w-prose text-sm">
            What your account may use on this computer. Only you, in this app, can allow more.
          </p>
        </header>
        <Projects data={state.data} error={state.error} refetch={() => void refetch()} />
        <ComputerWorkSettings />
        <ProviderSettings />
        <ComputerChecks />
      </div>
    </main>
  )
}

/** Projects that are only here, to tick and add to the account. The app asks about each one's folder. */
function AddProjects({ projects, workspaces, onDone }: { projects: ComputerProject[]; workspaces: ComputerState["workspaces"]; onDone: () => void }) {
  const [ticked, setTicked] = React.useState<ReadonlySet<string>>(new Set())
  const [chosen, setChosen] = React.useState("")
  const workspaceId = chosen || workspaces[0]?.id || ""
  const [notes, setNotes] = React.useState<string[]>([])
  const add = useMutation({
    networkMode: "always",
    mutationFn: async () => {
      const said: string[] = []
      for (const project of projects.filter((p) => ticked.has(p.hash))) {
        try {
          const made = await desktopBridge()!.computer.add(project.hash, workspaceId)
          if (!made) said.push(`${project.name} was not added.`)
          else said.push(...made.notes.map((note) => `${project.name}: ${note}`))
        } catch (error) {
          said.push(`${project.name}: ${shellError(error)}`)
        }
      }
      return said
    },
    onSuccess: (said) => {
      setNotes(said)
      setTicked(new Set())
      onDone()
    },
  })
  return (
    <SettingsSection
      icon={LaptopIcon}
      title="Only on this computer"
      description="Tick the projects to show in your account, with their chats. Their folders stay where they are, and sessions work directly in them. You are asked to allow each one."
    >
      {projects.map((project) => (
        <label key={project.id} className="flex cursor-pointer items-start gap-3 px-4 py-3">
          <input
            type="checkbox"
            checked={ticked.has(project.hash)}
            disabled={add.isPending}
            onChange={({ target: { checked } }) => setTicked((now) => {
              const next = new Set(now)
              if (checked) next.add(project.hash)
              else next.delete(project.hash)
              return next
            })}
            className="accent-primary mt-0.5 size-4 shrink-0"
          />
          <span className="min-w-0 text-sm">
            <span className="block font-medium">{project.name}</span>
            <span className="text-muted-foreground block text-xs break-all">
              {project.path}
              {project.sessions.length > 0 && ` · ${project.sessions.length === 1 ? "1 chat" : `${project.sessions.length} chats`}`}
            </span>
          </span>
        </label>
      ))}
      <div className="flex flex-wrap items-center gap-2 px-4 py-3">
        {workspaces.length > 1 && <label htmlFor="add-workspace" className="text-sm">Workspace</label>}
        {workspaces.length > 1 && (
          <NativeSelect id="add-workspace" value={workspaceId} disabled={add.isPending} onChange={setChosen}>
            {workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </NativeSelect>
        )}
        <Button size="sm" disabled={add.isPending || ticked.size === 0 || !workspaceId} onClick={() => add.mutate()}>
          {add.isPending && <Loader2Icon className="animate-spin" />}
          Add to your account
        </Button>
        {!workspaceId && <p className="text-muted-foreground text-xs">There is no workspace you can add projects to.</p>}
      </div>
      {notes.length > 0 && <div className="flex flex-col gap-1 px-4 pb-3">{notes.map((note) => <InlineError key={note}>{note}</InlineError>)}</div>}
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
    <>
    {data && alone.length > 0 && <AddProjects projects={alone} workspaces={data.workspaces} onDone={refetch} />}
    <SettingsSection icon={FolderGitIcon} title="Projects on this computer" description="Every project with a folder here, so sessions can run on this computer.">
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
            <p className="text-muted-foreground px-4 py-3 text-sm">None yet. Start one with New project, under This device.</p>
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
    </>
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
                  : "These chats are only on this computer. Add the project to your account above to go on with them there."}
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
