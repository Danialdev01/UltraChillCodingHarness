"use client"

import * as React from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { CloudIcon, SquareIcon, TriangleAlertIcon } from "lucide-react"
import type { DelegationAccess } from "@ucch/protocol"
import { DELEGATION_ACCESS_LABELS } from "@ucch/protocol/plain"

import { InlineError } from "@/components/layout/inline-error"
import { SettingsRow, SettingsSection } from "@/components/layout/settings-section"
import { Outcome, useOutcome } from "@/components/settings-outcome"
import { Button } from "@/components/ui/button"
import { NativeSelect } from "@/components/ui/native-select"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { disallowWork, fetchComputerWork, stopWork } from "@/lib/delegation-api"
import { ACCESS_HELP, ACCESS_LEVELS } from "@/lib/delegation-text"
import { desktopBridge, shellError, useDesktopSide } from "@/lib/native-client"
import { qk } from "@/lib/query-keys"
import { useLiveResource } from "@/lib/realtime"

function useComputerWork() {
  const local = useDesktopSide() === "local"
  const client = useQueryClient()
  useLiveResource("delegation", () => void client.invalidateQueries({ queryKey: qk.delegation.computer }))
  const query = useQuery({ queryKey: qk.delegation.computer, queryFn: fetchComputerWork, enabled: local, networkMode: "always", retry: false })
  return { local, query }
}

/** Given to one folder for good, with the project (`FOREVER` in the server's `grants.ts`). */
const isKept = (grant: { expiresAt: string }) => new Date(grant.expiresAt).getFullYear() > 9_000

const limitText = (n: number) => (n === 1 ? "One task at a time" : `Up to ${n} tasks at a time`)

/**
 * On UCCH Native's "This device" (plan17 D5): whether the cloud may have work done here, for which project, and how
 * much. Off until its owner turns it on, and only here: the web cannot. The app confirms each permission in a system dialog.
 */
export function ComputerWorkSettings() {
  const { local, query } = useComputerWork()
  const { busy, error, done, run } = useOutcome()
  const [projectId, setProjectId] = React.useState("")
  const [access, setAccess] = React.useState<DelegationAccess>("strict")
  const [ask, setAsk] = React.useState(true)
  const [many, setMany] = React.useState(1)
  if (!local) return null
  const data = query.data
  const act = (label: string, work: () => Promise<unknown>) =>
    void run(async () => {
      await work()
      await query.refetch()
      return label
    })
  const allow = () =>
    void run(async () => {
      const given = await desktopBridge()!.computer.allow({ projectId: projectId || null, access, askEachTime: ask, maxConcurrent: many }).catch((error: unknown) => {
        throw new Error(shellError(error))
      })
      await query.refetch()
      return given ? "Allowed." : "Nothing was changed."
    })
  return (
    <SettingsSection
      icon={CloudIcon}
      title="Work from the cloud"
      description="Lets sessions and agents in your cloud account run on this computer, with your sign-ins and its tools. Only you can send work here. Everything is off until you allow it in this app."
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
          {data.waiting.map((work) => (
            <SettingsRow key={work.id} label={work.title} description={`Waits for you in ${work.project} · ${DELEGATION_ACCESS_LABELS[work.access]}`}>
              <Button size="sm" disabled={busy} onClick={() => void desktopBridge()!.computer.answer()}>Answer…</Button>
            </SettingsRow>
          ))}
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
                grant.remoteApproval ? "Its questions are answered in the cloud session." : "Paused: its questions are now answered in the cloud session. Allow it again below to go on.",
                ...(isKept(grant) ? ["Allowed until you remove it."] : [`${limitText(grant.maxConcurrent)}.`, `Ends on ${new Date(grant.expiresAt).toLocaleDateString()} if it is not used.`]),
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
                The agent&apos;s questions are answered in the cloud session, so someone who got into your cloud account could approve its commands. A project of this computer is worked on in its own folder; a cloud project, in a separate copy. The conversation, with any code in it, is also kept on the cloud server.
              </span>
            </p>
            <Button size="sm" variant={access === "allow_all" ? "destructive" : "default"} disabled={busy} onClick={allow}>
              Allow work from the cloud
            </Button>
          </div>
        </>
      )}
      {(error || done) && <div className="px-4 pb-3"><Outcome error={error} done={done} /></div>}
    </SettingsSection>
  )
}
