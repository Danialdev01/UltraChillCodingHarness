"use client"

import * as React from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { CheckIcon, CloudIcon, Loader2Icon, SquareIcon, TriangleAlertIcon, XIcon } from "lucide-react"
import type { DelegationAccess } from "@ucch/protocol"
import { DELEGATION_ACCESS_LABELS } from "@ucch/protocol/plain"

import { InlineError } from "@/components/layout/inline-error"
import { SettingsRow, SettingsSection } from "@/components/layout/settings-section"
import { Outcome, useOutcome } from "@/components/settings-outcome"
import { Button } from "@/components/ui/button"
import { NativeSelect } from "@/components/ui/native-select"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { allowWork, answerWork, disallowWork, fetchComputerWork, stopWork, type HostedWork } from "@/lib/delegation-api"
import { ACCESS_HELP, ACCESS_LEVELS } from "@/lib/delegation-text"
import { useDesktopSide } from "@/lib/native-client"
import { qk } from "@/lib/query-keys"
import { useLiveResource } from "@/lib/realtime"
import { formatBytes } from "@/lib/stats-format"

function useComputerWork() {
  const local = useDesktopSide() === "local"
  const query = useQuery({ queryKey: qk.delegation.computer, queryFn: fetchComputerWork, enabled: local, networkMode: "always", retry: false })
  return { local, query }
}

const limitText = (n: number) => (n === 1 ? "One task at a time" : `Up to ${n} tasks at a time`)

/**
 * Settings → Account on this computer's page of UCCH Native (plan17 D5):
 * whether the cloud may have work done here, for which project, and how
 * much. Off until its owner turns it on, and only here: the web cannot.
 */
export function ComputerWorkSettings() {
  const { local, query } = useComputerWork()
  const { busy, error, done, run } = useOutcome()
  const [projectId, setProjectId] = React.useState("")
  const [access, setAccess] = React.useState<DelegationAccess>("strict")
  const [ask, setAsk] = React.useState(true)
  const [remote, setRemote] = React.useState(false)
  const [many, setMany] = React.useState(1)
  if (!local) return null
  const data = query.data
  const act = (label: string, work: () => Promise<unknown>) =>
    void run(async () => {
      await work()
      await query.refetch()
      return label
    })
  return (
    <SettingsSection
      icon={CloudIcon}
      title="Work from the cloud"
      description="Lets sessions and agents in your cloud account run on this computer, with your sign-ins and its tools. Only you can send work here. Everything is off until you allow it, and this page is the only place to do that."
    >
      {query.error ? (
        <div className="p-4"><InlineError>{query.error instanceof Error ? query.error.message : String(query.error)}</InlineError></div>
      ) : !data ? (
        <div className="flex flex-col gap-2 px-4 py-3"><Skeleton className="h-3.5 w-48" /><Skeleton className="h-3 w-72" /></div>
      ) : !data.enabled ? (
        <SettingsRow label="Turned off" description="This installation does not take work from the cloud." />
      ) : !data.signedIn ? (
        <SettingsRow label="Not signed in" description="Sign in to your cloud account first." />
      ) : (
        <>
          {data.running.map((work) => (
            <SettingsRow key={work.id} label={work.title} description={`Running now in ${work.project} · ${DELEGATION_ACCESS_LABELS[work.access]}`}>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => act("Stopped.", () => stopWork(work.id))}><SquareIcon />Stop</Button>
            </SettingsRow>
          ))}
          {data.grants.map((grant) => (
            <SettingsRow
              key={grant.id}
              label={grant.projectName ?? "All projects on this computer"}
              description={[
                `${DELEGATION_ACCESS_LABELS[grant.access]}: ${ACCESS_HELP[grant.access]}`,
                grant.askEachTime ? "Each task asks before it starts." : "Tasks start without asking.",
                grant.remoteApproval ? "Its questions can be answered from the web." : "Its questions are answered here.",
                `${limitText(grant.maxConcurrent)}.`,
                `Ends on ${new Date(grant.expiresAt).toLocaleDateString()} if it is not used.`,
              ].join(" ")}
            >
              <Button size="sm" variant="outline" disabled={busy} onClick={() => act("Taken away. What ran under it was stopped.", () => disallowWork(grant.id))}>Remove</Button>
            </SettingsRow>
          ))}
          <SettingsRow label="Project" htmlFor="work-project" description="Allowing a project again replaces what it allowed before.">
            <NativeSelect id="work-project" value={projectId} disabled={busy} onChange={setProjectId}>
              <option value="">All projects on this computer</option>
              {data.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </NativeSelect>
          </SettingsRow>
          <SettingsRow label="What it may do" htmlFor="work-access" description={ACCESS_HELP[access]}>
            <NativeSelect id="work-access" value={access} disabled={busy} onChange={(level) => setAccess(level as DelegationAccess)}>
              {ACCESS_LEVELS.map((level) => <option key={level.value} value={level.value}>{level.label}</option>)}
            </NativeSelect>
          </SettingsRow>
          <SettingsRow label="Ask before each task" htmlFor="work-ask" description="A request nobody answers ends after 10 minutes.">
            <Switch id="work-ask" checked={ask} disabled={busy} onCheckedChange={setAsk} />
          </SettingsRow>
          <SettingsRow label="Answer its questions from the web" htmlFor="work-remote" description="Someone who got into your cloud account could then approve their own commands.">
            <Switch id="work-remote" checked={remote} disabled={busy} onCheckedChange={setRemote} />
          </SettingsRow>
          <SettingsRow label="Tasks at a time" htmlFor="work-many">
            <NativeSelect id="work-many" value={String(many)} disabled={busy} onChange={(n) => setMany(Number(n))}>
              {[1, 2, 3, 4].map((n) => <option key={n} value={n}>{n}</option>)}
            </NativeSelect>
          </SettingsRow>
          <div className="flex flex-col items-start gap-3 px-4 py-3">
            <p className="text-muted-foreground flex max-w-prose gap-2 text-xs">
              <TriangleAlertIcon className="text-warning mt-0.5 size-3.5 shrink-0" aria-hidden />
              <span>
                {access === "allow_all"
                  ? `Full access means an agent runs any command as you, on this whole computer${ask ? "" : ", without asking anyone"}. `
                  : "This is not a sandbox. The limit depends on the agent program, and its commands run as you and can read your files. "}
                Work happens in a separate copy of the project, never in your own folder. The conversation, with any code in it, is also kept on the cloud server.
              </span>
            </p>
            <Button size="sm" variant={access === "allow_all" ? "destructive" : "default"} disabled={busy} onClick={() => act("Allowed.", () => allowWork({ projectId: projectId || null, access, askEachTime: ask, remoteApproval: remote, maxConcurrent: many }))}>
              Allow work from the cloud
            </Button>
          </div>
        </>
      )}
      {(error || done) && <div className="px-4 pb-3"><Outcome error={error} done={done} /></div>}
    </SettingsSection>
  )
}

/** The cloud asks for work on this computer: shown wherever its owner is in the app. */
export function ComputerWorkPrompt() {
  const { local, query } = useComputerWork()
  const client = useQueryClient()
  const [busy, setBusy] = React.useState<boolean | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  useLiveResource("delegation", () => void client.invalidateQueries({ queryKey: qk.delegation.computer }))
  const work: HostedWork | undefined = query.data?.waiting[0]
  if (!local || !work) return null
  const moves = work.kind === "move"
  const answer = async (allow: boolean) => {
    setBusy(allow)
    setError(null)
    try {
      await answerWork(work.id, allow)
      await query.refetch()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }
  return (
    <div role="alertdialog" aria-labelledby="computer-work-title" aria-describedby="computer-work-detail" className="bg-popover text-popover-foreground fixed right-4 bottom-4 z-50 flex w-96 max-w-[calc(100vw-2rem)] flex-col gap-3 rounded-lg border p-4 shadow-lg">
      <div className="flex items-start gap-3">
        <CloudIcon className="text-warning mt-0.5 size-5 shrink-0" aria-hidden />
        <div className="min-w-0">
          <p id="computer-work-title" className="text-sm font-medium">{moves ? "Move this session to your computer?" : "Run this on your computer?"}</p>
          <p className="mt-0.5 text-sm break-words">{work.title}</p>
        </div>
      </div>
      <dl id="computer-work-detail" className="text-muted-foreground grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
        <dt>From</dt><dd className="text-foreground break-words">your account on {work.from ?? "the cloud server"}</dd>
        <dt>Project</dt><dd className="text-foreground break-words">{work.project}</dd>
        {!moves && <><dt>May do</dt><dd className="text-foreground">{DELEGATION_ACCESS_LABELS[work.access]}. {ACCESS_HELP[work.access]}</dd></>}
        <dt>Receives</dt><dd className="text-foreground">{work.bytes ? `${formatBytes(work.bytes)} of ${moves ? "commits, conversation and files" : "commits"}` : "nothing new"}</dd>
      </dl>
      <p className="text-muted-foreground text-xs">{moves
          ? "It becomes a session of your own here, in its own copy of the project, with your usual permission settings. The cloud keeps a read-only copy."
          : "It works in its own copy of the project, as your user. The cloud server keeps the conversation."}</p>
      {error && <p role="alert" className="text-danger text-xs">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => void answer(false)}>{busy === false ? <Loader2Icon className="animate-spin" /> : <XIcon />}Refuse</Button>
        <Button size="sm" disabled={busy !== null} onClick={() => void answer(true)}>{busy === true ? <Loader2Icon className="animate-spin" /> : <CheckIcon />}Allow</Button>
      </div>
    </div>
  )
}
