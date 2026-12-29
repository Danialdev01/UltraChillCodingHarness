"use client"

import { useQuery } from "@tanstack/react-query"
import { CloudIcon, LaptopIcon } from "lucide-react"

import { FormField, PopoverSelect } from "@/components/form-dialog"
import { fetchComputers } from "@/lib/delegation-api"
import { useDesktopSide } from "@/lib/native-client"
import { qk } from "@/lib/query-keys"

const HERE = "server"

/**
 * Whether a new session runs in the cloud or on one of the person's own
 * computers (plan17 Phase 6). Nothing is drawn for a person without one.
 */
export function ComputerSelect({ value, onChange, disabled }: { value: string | null; onChange: (id: string | null) => void; disabled?: boolean }) {
  const side = useDesktopSide()
  const query = useQuery({ queryKey: qk.delegation.computers, queryFn: fetchComputers, enabled: side !== "local" })
  const computers = query.data ?? []
  if (!computers.length) return null
  const picked = computers.find((c) => c.id === value)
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
    </FormField>
  )
}
