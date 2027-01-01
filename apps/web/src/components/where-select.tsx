"use client"

import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { CloudIcon, CpuIcon, GaugeIcon, LaptopIcon, Loader2Icon, RefreshCwIcon, ServerIcon } from "lucide-react"
import { AUTO_SERVER } from "@ucch/protocol/plain"
import type { ProviderId } from "@/lib/providers-api"

import { FormField, PopoverSelect } from "@/components/form-dialog"
import { HarnessIcon } from "@/components/harness-icon"
import { OnlineDot } from "@/components/place-badge"
import { serverNote } from "@/components/server-select"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { fetchComputers, type Computer } from "@/lib/delegation-api"
import { getHarness } from "@/lib/harnesses"
import { peerBridge, shellError, updateText, useAppUpdates, useDesktopSide } from "@/lib/native-client"
import { getWorkChoices } from "@/lib/project-server"
import { qk } from "@/lib/query-keys"

export function useComputers() {
  return useQuery({
    queryKey: qk.delegation.computers,
    queryFn: fetchComputers,
    // One that is being updated can take work the moment it is back.
    refetchInterval: (query) => (query.state.data?.some((c) => needsUpdate(c, true)) ? 10_000 : false),
  })
}

/** Its UCCH is too old to run sessions from here; `inFolder`, in the project's own folder. */
export function needsUpdate(computer: Computer, inFolder: boolean): boolean {
  return !computer.delegates || (inFolder && computer.places === false)
}

/** Where a new session runs: on one of the person's computers, or on a server (null: the project's own). */
export interface Place {
  computerId: string | null
  serverId: string | null
}

/**
 * Where a new session runs, as one list: the person's own computers, then the
 * servers with the room they have. What cannot be picked says why. `only`:
 * the project's folder is on that computer, so there is nothing to choose.
 * In the app on a computer, what is still missing there is asked for in
 * system dialogs. `serversOnly`: why no computer can take it, if none can.
 */
export function WhereSelect({
  project,
  value,
  onChange,
  only,
  serversOnly,
  disabled,
}: {
  project: { id: string; hash: string }
  value: Place
  onChange: (place: Place) => void
  only?: { id: string; name: string } | null
  serversOnly?: string | null
  disabled?: boolean
}) {
  const side = useDesktopSide()
  const query = useComputers()
  const { computerId, serverId } = value
  const hereQuery = useQuery({
    queryKey: qk.delegation.here(project.hash),
    queryFn: async () => (await peerBridge()?.computerFor?.(project.hash)) ?? null,
    enabled: side !== null && computerId !== null,
    retry: false,
    // Changed on This device meanwhile.
    refetchInterval: 10_000,
    staleTime: 0,
  })
  const serversQuery = useQuery({
    queryKey: qk.placement.choices(project.id),
    queryFn: () => getWorkChoices({ projectId: project.id }),
    enabled: !only,
    // The room they have is read each time this opens.
    staleTime: 0,
    gcTime: 0,
    retry: false,
  })
  const here = hereQuery.data
  const [connecting, setConnecting] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const computers = query.data ?? []
  const picked = computers.find((c) => c.id === computerId)
  const missing = here && here.nodeId === computerId && !(here.connected && here.allowed) ? here : null
  const connect = async () => {
    const bridge = peerBridge()
    setConnecting(true)
    setError(null)
    try {
      await bridge?.projects?.connect(project.hash)
      await hereQuery.refetch()
    } catch (e) {
      setError(shellError(e))
    } finally {
      setConnecting(false)
    }
  }
  const outdated = picked !== undefined && needsUpdate(picked, Boolean(only))
  const problem = picked
    ? outdated
      ? `UCCH on ${picked.name} is too old to run sessions from here.`
      : null
    : only && query.data
      ? `This project's folder is on ${only.name}. Only its owner can start sessions there.`
      : null
  const mark = (computer: Computer) => (
    <>
      <OnlineDot online={computer.online} className="size-2" />
      <LaptopIcon className="size-3.5 shrink-0 text-(--fd-text-muted)" aria-hidden />
    </>
  )

  const home = serversQuery.data?.current ?? null
  const servers = serversQuery.data?.choices ?? []
  const others = servers.some((s) => !s.blocked && s.id !== home)
  const options = only
    ? [{ value: `computer:${only.id}`, label: picked?.name ?? only.name, ...(picked ? { mark: mark(picked) } : {}) }]
    : [
        ...(computers.length
          ? computers.map((c) => {
              const note = !c.online ? "Offline" : needsUpdate(c, false) ? "Needs a newer UCCH. Open UCCH there and check for updates." : (serversOnly ?? null)
              return { value: `computer:${c.id}`, label: c.name, mark: mark(c), group: "Your devices", disabled: note !== null, note: note ?? "Runs there, with its own sign-ins" }
            })
          : query.isPending
            ? []
            : [
                {
                  value: "computer:none",
                  label: "This device",
                  mark: <LaptopIcon className="size-3.5 shrink-0 text-(--fd-text-muted)" aria-hidden />,
                  group: "Your devices",
                  disabled: true,
                  note: "Not connected. Open the UCCH app on it and sign in.",
                },
              ]),
        ...(others ? [{ value: `server:${AUTO_SERVER}`, label: "Automatic", mark: <GaugeIcon className="size-3.5 shrink-0 text-(--fd-text-muted)" aria-hidden />, group: "Servers", note: "The server with the most room when the session starts" }] : []),
        ...(servers.length
          ? servers.map((s) => ({
              value: `server:${s.id}`,
              label: s.name,
              mark: (
                <>
                  <OnlineDot online={s.online} className="size-2" />
                  <ServerIcon className="size-3.5 shrink-0 text-(--fd-text-muted)" aria-hidden />
                </>
              ),
              group: "Servers",
              disabled: Boolean(s.blocked) && s.id !== home,
              ...(s.id === home ? { hint: "This project's" } : {}),
              ...(serverNote(s) ? { note: serverNote(s)! } : {}),
            }))
          : serversQuery.isPending
            ? []
            : // Not told which servers there are: it goes where it always has.
              [{ value: "server:", label: "In the cloud", mark: <CloudIcon className="size-3.5 shrink-0 text-(--fd-text-muted)" aria-hidden />, group: "Servers" }]),
      ]

  const away = !only && computerId === null && serverId !== null && serverId !== home
  return (
    <FormField
      label="Where"
      labelId="new-session-where-label"
      error={problem ?? error}
      helper={
        picked
          ? picked.online
            ? only
              ? `Works directly in the project's folder on ${picked.name}.`
              : `Runs on ${picked.name}, with its sign-ins.`
            : `${picked.name} is offline. Your message waits, and the session starts when it is back.`
          : away
            ? "Works in its own copy there. Open Changes to merge its work back."
            : undefined
      }
    >
      <PopoverSelect
        value={computerId ? `computer:${computerId}` : `server:${serverId ?? home ?? ""}`}
        options={options}
        onChange={(next) => {
          const id = next.slice(next.indexOf(":") + 1)
          onChange(next.startsWith("computer:") ? { computerId: id, serverId: null } : { computerId: null, serverId: !id || id === home ? null : id })
        }}
        placeholder={serversQuery.isPending && !only ? <Skeleton className="h-3 w-28" /> : "Choose where it runs"}
        disabled={(disabled ?? false) || Boolean(only)}
        labelledBy="new-session-where-label"
      />
      {/* In the app on a computer that is too old, it is updated from here. */}
      {outdated ? <UpdateComputer computer={picked} /> : !only && computers.filter((c) => c.online && needsUpdate(c, false)).map((c) => <UpdateComputer key={c.id} computer={c} hereOnly />)}
      {missing && !outdated && (
        <div className="bg-muted/50 mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border px-3 py-2 text-xs">
          <p className="min-w-0 flex-1 basis-48">
            {missing.connected ? "This computer does not take work for this project yet." : "This project has no folder on this computer yet."}
          </p>
          <Button type="button" size="sm" variant="outline" disabled={connecting || !peerBridge()?.projects} onClick={() => void connect()}>
            {connecting && <Loader2Icon className="animate-spin" />}
            {missing.connected ? "Allow work here" : "Connect this project"}
          </Button>
        </div>
      )}
    </FormField>
  )
}

/** The way out for a computer whose UCCH is too old: update it from here in the app on it, or how to do it there. */
function UpdateComputer({ computer, hereOnly = false }: { computer: Computer; hereOnly?: boolean }) {
  const updates = useAppUpdates()
  const { data: device } = useQuery({
    queryKey: qk.delegation.device,
    queryFn: async () => (await peerBridge()?.projects?.device()) ?? null,
    enabled: updates !== null,
    retry: false,
  })
  const here = updates !== null && device?.nodeId === computer.id ? updates : null
  if (hereOnly && !here) return null
  const state = here?.status.state
  const busy = state === "checking" || state === "downloading" || state === "installing" || state === "waiting"
  return (
    <div className="bg-muted/50 mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border px-3 py-2 text-xs">
      <p role="status" className="min-w-0 flex-1 basis-48">
        {here && here.status.state !== "idle"
          ? updateText(here.status)
          : here
            ? "Update UCCH on this computer. It restarts by itself when the update is ready."
            : `On ${computer.name}, open UCCH and choose Check updates in the account menu. If it cannot update itself, run the install script there again. Or start the session in the cloud.`}
      </p>
      {here && (
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={here.run}>
          <RefreshCwIcon className={busy ? "motion-safe:animate-spin" : undefined} />
          {state === "restart" ? "Restart to update" : "Update UCCH"}
        </Button>
      )}
    </div>
  )
}

export interface ComputerPick {
  provider: string
  model: string
}

/** What is picked on that computer, kept to what it has: its first harness and model until changed. */
export function pickOn(computer: Computer | undefined, wanted: Partial<ComputerPick>): ComputerPick | null {
  const harness = computer?.harnesses?.find((h) => h.provider === wanted.provider) ?? computer?.harnesses?.[0]
  if (!harness) return null
  return { provider: harness.provider, model: (harness.models.find((m) => m.id === wanted.model) ?? harness.models[0])?.id ?? "" }
}

/** The harness and model of a session on a computer, from the sign-ins that computer has. */
export function ComputerHarnessFields({ computer, value, onChange, disabled }: { computer: Computer | undefined; value: ComputerPick | null; onChange: (next: Partial<ComputerPick>) => void; disabled?: boolean }) {
  if (!computer) return null
  if (!value) {
    return (
      <p className="text-[11.5px] leading-normal text-(--fd-text-muted)">
        {computer.online ? `No AI sign-in is known on ${computer.name}. It uses its own default, or asks you to sign in under Settings, This device.` : `The session uses the default harness of ${computer.name}.`}
      </p>
    )
  }
  const models = computer.harnesses?.find((h) => h.provider === value.provider)?.models ?? []
  return (
    <>
      <FormField label="Harness" labelId="new-session-computer-harness-label">
        <PopoverSelect
          value={value.provider}
          options={(computer.harnesses ?? []).map((h) => ({ value: h.provider, label: getHarness(h.provider).name, mark: <HarnessIcon harness={h.provider as ProviderId} size={14} /> }))}
          onChange={(provider) => onChange({ provider })}
          heading={`Signed in on ${computer.name}`}
          disabled={disabled ?? false}
          labelledBy="new-session-computer-harness-label"
        />
      </FormField>
      {models.length > 0 && (
        <FormField label="Model" labelId="new-session-computer-model-label">
          <PopoverSelect
            value={value.model}
            options={models.map((m) => ({ value: m.id, label: m.name }))}
            onChange={(model) => onChange({ provider: value.provider, model })}
            heading="Models"
            icon={CpuIcon}
            disabled={disabled ?? false}
            labelledBy="new-session-computer-model-label"
            searchable={models.length > 8}
          />
        </FormField>
      )}
    </>
  )
}
