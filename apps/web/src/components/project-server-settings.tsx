"use client"

import * as React from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Loader2Icon, ServerIcon, TruckIcon } from "lucide-react"

import { SettingsRow, SettingsSection } from "@/components/layout/settings-section"
import { ListRowsSkeleton } from "@/components/page-skeletons"
import { Outcome, useOutcome } from "@/components/settings-outcome"
import { Button } from "@/components/ui/button"
import { NativeSelect } from "@/components/ui/native-select"
import { getProjectServer, getWorkChoices, moveProject } from "@/lib/project-server"
import { qk } from "@/lib/query-keys"
import type { Project } from "@/lib/session"

/** Project Settings → Server: the server this project lives on, and moving it to another. */
export function ProjectServerSettings({ project }: { project: Project }) {
  const qc = useQueryClient()
  const query = useQuery({
    queryKey: qk.placement.project(project.hash),
    queryFn: () => getProjectServer(project.hash),
    refetchInterval: (q) => {
      const phase = q.state.data?.progress?.phase
      return phase && phase !== "done" && phase !== "failed" ? 2_000 : 30_000
    },
  })
  const choices = useQuery({ queryKey: qk.placement.choices(project.id), queryFn: () => getWorkChoices({ projectId: project.id }), enabled: Boolean(query.data?.canMove), retry: false })
  const [target, setTarget] = React.useState("")
  const { busy, error, done, run } = useOutcome()
  if (query.error) return <p className="text-destructive text-sm">{query.error.message}</p>
  if (!query.data) return <ListRowsSkeleton rows={3} className="flex flex-col gap-2" />

  const { server, progress, canMove, refusal } = query.data
  const moving = Boolean(progress && progress.phase !== "done" && progress.phase !== "failed")
  const others = (choices.data?.choices ?? []).filter((c) => c.id !== server.id)
  const chosen = others.find((c) => c.id === target)
  return (
    <SettingsSection icon={ServerIcon} title="Server">
      <SettingsRow
        label="Runs on"
        description={server.online ? "Its files, terminals and agents are on this server. A session can be put on another when you start it." : "This server is offline. Chats stay readable, and work resumes when it is back."}
      >
        <span className="text-sm font-medium">{server.name}</span>
        {!server.online && <span className="text-destructive text-xs">offline</span>}
      </SettingsRow>
      {progress && (
        <SettingsRow label={moving ? "Moving" : progress.phase === "failed" ? "Last move failed" : "Last move"}>
          <span className={`flex items-center gap-1.5 text-sm ${progress.phase === "failed" ? "text-destructive" : "text-muted-foreground"}`} role="status">
            {moving && <Loader2Icon className="size-3.5 animate-spin" aria-hidden />}
            {progress.message}
          </span>
        </SettingsRow>
      )}
      {canMove && (
        <SettingsRow
          label="Move to another server"
          htmlFor="project-move"
          description={
            refusal ??
            chosen?.blocked ??
            (choices.data && others.length === 0
              ? "This is the only server. An admin can add one under Settings → Admin → Servers."
              : "Copies the code, uncommitted changes and session branches, waits for running agents, closes terminals, then switches. The old copy is removed a day later. Sessions on other servers stay where they are.")
          }
        >
          <NativeSelect id="project-move" value={target} onChange={setTarget} disabled={moving || Boolean(refusal) || others.length === 0}>
            <option value="">Choose a server</option>
            {others.map((c) => (
              <option key={c.id} value={c.id} disabled={Boolean(c.blocked)}>
                {c.name}
                {c.online ? "" : " (offline)"}
              </option>
            ))}
          </NativeSelect>
          <Button
            disabled={moving || busy || !chosen || Boolean(chosen.blocked) || Boolean(refusal)}
            onClick={() =>
              void run(async () => {
                await moveProject(project.hash, target)
                setTarget("")
                await qc.invalidateQueries({ queryKey: qk.placement.all })
                return "The move started."
              })
            }
          >
            <TruckIcon />
            Move
          </Button>
        </SettingsRow>
      )}
      <Outcome error={error} done={done} />
    </SettingsSection>
  )
}
