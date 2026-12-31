"use client"

import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { CloudIcon, CpuIcon, LaptopIcon, Loader2Icon, RefreshCwIcon } from "lucide-react"
import type { ProviderId } from "@/lib/providers-api"

import { FormField, PopoverSelect } from "@/components/form-dialog"
import { HarnessIcon } from "@/components/harness-icon"
import { OnlineDot } from "@/components/place-badge"
import { Button } from "@/components/ui/button"
import { fetchComputers, type Computer } from "@/lib/delegation-api"
import { getHarness } from "@/lib/harnesses"
import { peerBridge, shellError, updateText, useAppUpdates, useDesktopSide } from "@/lib/native-client"
import { qk } from "@/lib/query-keys"

const HERE = "server"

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

/**
 * Whether a new session runs in the cloud or on one of the person's own
 * computers (plan17 Phase 6). Nothing is drawn for a person without one.
 * `only`: the project's folder is on that computer, so there is nothing to
 * choose. In the app on that computer, what is still missing there is asked
 * for in system dialogs.
 */
export function ComputerSelect({
  project,
  value,
  onChange,
  only,
  disabled,
}: {
  project: string
  value: string | null
  onChange: (id: string | null) => void
  only?: { id: string; name: string } | null
  disabled?: boolean
}) {
  const side = useDesktopSide()
  const query = useComputers()
  const hereQuery = useQuery({
    queryKey: qk.delegation.here(project),
    queryFn: async () => (await peerBridge()?.computerFor?.(project)) ?? null,
    enabled: side !== null && value !== null,
    retry: false,
    // Changed on This device meanwhile.
    refetchInterval: 10_000,
    staleTime: 0,
  })
  const here = hereQuery.data
  const [connecting, setConnecting] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const computers = query.data ?? []
  if (!only && !computers.length) return null
  const picked = computers.find((c) => c.id === value)
  const missing = here && here.nodeId === value && !(here.connected && here.allowed) ? here : null
  const connect = async () => {
    const bridge = peerBridge()
    setConnecting(true)
    setError(null)
    try {
      await bridge?.projects?.connect(project)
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
  const mark = (computer: Computer) => <OnlineDot online={computer.online} />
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
          : undefined
      }
    >
      <PopoverSelect
        value={value ?? HERE}
        options={
          only
            ? [{ value: only.id, label: picked?.name ?? only.name, ...(picked ? { mark: mark(picked) } : {}) }]
            : [{ value: HERE, label: "In the cloud" }, ...computers.map((c) => ({ value: c.id, label: c.name, mark: mark(c), ...(c.online ? {} : { hint: "offline" }) }))]
        }
        onChange={(next) => onChange(next === HERE ? null : next)}
        heading="Where it runs"
        icon={value ? LaptopIcon : CloudIcon}
        disabled={(disabled ?? false) || Boolean(only)}
        labelledBy="new-session-where-label"
      />
      {outdated && <UpdateComputer computer={picked} />}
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
function UpdateComputer({ computer }: { computer: Computer }) {
  const updates = useAppUpdates()
  const { data: device } = useQuery({
    queryKey: qk.delegation.device,
    queryFn: async () => (await peerBridge()?.projects?.device()) ?? null,
    enabled: updates !== null,
    retry: false,
  })
  const here = updates !== null && device?.nodeId === computer.id ? updates : null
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
