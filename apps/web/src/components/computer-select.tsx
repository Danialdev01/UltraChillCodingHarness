"use client"

import { useQuery } from "@tanstack/react-query"
import { CloudIcon, LaptopIcon } from "lucide-react"

import { FormField, PopoverSelect } from "@/components/form-dialog"
import { Button } from "@/components/ui/button"
import { fetchComputers } from "@/lib/delegation-api"
import { peerBridge, useDesktopSide } from "@/lib/native-client"
import { qk } from "@/lib/query-keys"

const HERE = "server"

/**
 * Whether a new session runs in the cloud or on one of the person's own
 * computers (plan17 Phase 6). Nothing is drawn for a person without one. In
 * the app on that computer, what is still missing there is one click away.
 */
export function ComputerSelect({ project, value, onChange, disabled }: { project: string; value: string | null; onChange: (id: string | null) => void; disabled?: boolean }) {
  const side = useDesktopSide()
  const query = useQuery({ queryKey: qk.delegation.computers, queryFn: fetchComputers })
  const here = useQuery({
    queryKey: qk.delegation.here(project),
    queryFn: async () => (await peerBridge()?.computerFor?.(project)) ?? null,
    enabled: side !== null && value !== null,
    retry: false,
    // Set up in another window meanwhile.
    refetchInterval: 3_000,
    staleTime: 0,
  }).data
  const computers = query.data ?? []
  if (!computers.length) return null
  const picked = computers.find((c) => c.id === value)
  const missing = here && here.nodeId === value && !(here.connected && here.allowed) ? here : null
  return (
    <FormField
      label="Where"
      labelId="new-session-where-label"
      error={picked && !picked.delegates ? `UCCH on ${picked.name} needs an update first.` : null}
      helper={picked ? (picked.online ? `You may have to allow it on ${picked.name}.` : `${picked.name} is away. The session starts when it is back.`) : undefined}
    >
      <PopoverSelect
        value={value ?? HERE}
        options={[{ value: HERE, label: "In the cloud" }, ...computers.map((c) => ({ value: c.id, label: `${c.name}${c.online ? "" : " (away)"}` }))]}
        onChange={(next) => onChange(next === HERE ? null : next)}
        heading="Where it runs"
        icon={value ? LaptopIcon : CloudIcon}
        disabled={disabled ?? false}
        labelledBy="new-session-where-label"
      />
      {missing && (
        <div className="bg-muted/50 mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border px-3 py-2 text-xs">
          <p className="min-w-0 flex-1 basis-48">
            {missing.connected ? "This computer does not take work for this project yet." : "This project has no folder on this computer yet."}
          </p>
          <Button type="button" size="sm" variant="outline" onClick={() => void peerBridge()?.openComputer?.(project)}>
            {missing.connected ? "Allow work here" : "Connect this project"}
          </Button>
        </div>
      )}
    </FormField>
  )
}
