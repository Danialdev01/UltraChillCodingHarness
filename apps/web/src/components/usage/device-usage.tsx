"use client"

import { useQuery } from "@tanstack/react-query"
import type { UsageRange } from "@ucch/protocol"
import { deviceUsage } from "@/lib/connect-api"
import { compactNumber, formatUsd } from "@/lib/stats-format"

export function usageDays(range: UsageRange, now = new Date()) {
  return range === "month" ? now.getUTCDate() : range === "today" ? 1 : Number.parseInt(range, 10)
}

export function DeviceUsage({ range }: { range: UsageRange }) {
  const days = usageDays(range)
  const { data, error } = useQuery({
    queryKey: ["device-usage", days],
    queryFn: () => deviceUsage(days),
    staleTime: 30_000,
  })
  if (error) return <p role="alert" className="text-destructive text-sm">Device usage is unavailable. {error.message}</p>
  if (!data?.devices.length) return null
  const total = data.devices.reduce((sum, row) => sum + row.tokens, 0)
  return (
    <section className="rounded-xl border p-4">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-1">
        <h2 className="text-sm font-medium">Native usage by device</h2>
        <span className="text-muted-foreground text-xs">{compactNumber(total)} tokens since {data.since} UTC</span>
      </div>
      <ul className="divide-y">
        {data.devices.map((row) => (
          <li key={row.nodeId} className="grid grid-cols-[1fr_auto] items-baseline gap-x-3 gap-y-1 py-3 text-sm tabular-nums">
            <span className="min-w-0 truncate font-medium" title={row.name}>{row.name}</span>
            <span>{formatUsd(row.costUsd)}</span>
            <span className="text-muted-foreground text-xs">{row.requests.toLocaleString()} requests · {row.sessions.toLocaleString()} sessions</span>
            <span className="text-right text-xs">{compactNumber(row.tokens)} tokens</span>
            <div className="bg-muted col-span-2 mt-1 h-1 overflow-hidden rounded-full">
              <div className="bg-primary h-full" style={{ width: `${total ? (row.tokens / total) * 100 : 0}%` }} />
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}
