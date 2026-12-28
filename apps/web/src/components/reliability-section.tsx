"use client"

import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { ActivityIcon } from "lucide-react"

import { InlineError } from "@/components/layout/inline-error"
import { SettingsSection } from "@/components/layout/settings-section"
import { ListRowsSkeleton } from "@/components/page-skeletons"
import { qk } from "@/lib/query-keys"
import { describeChange, describeFailures, describeRecoveryTime, getReliability, type ReliabilityPeriod } from "@/lib/reliability"

const ROWS: { label: string; value: (period: ReliabilityPeriod) => React.ReactNode }[] = [
  { label: "Turns", value: (p) => p.turns.toLocaleString() },
  { label: "Needed a person, per 100 turns", value: (p) => (p.per100 === null ? "—" : p.per100) },
  { label: "Recovered by themselves", value: (p) => (p.retried === 0 ? "—" : `${p.recovered} of ${p.retried}`) },
  { label: "Typical recovery time", value: (p) => describeRecoveryTime(p.medianRecoveryMs) },
  { label: "Failures", value: (p) => describeFailures(p.failures) },
  { label: "Server crashes", value: (p) => p.crashes },
]

/** How often agents needed a person, now and before failures were retried by themselves. */
export function ReliabilitySection() {
  const query = useQuery({ queryKey: qk.reliability(), queryFn: getReliability, refetchInterval: 5 * 60_000 })
  const view = query.data
  const columns = view
    ? [
        { label: "Last 24 hours", period: view.day },
        { label: "Last 14 days", period: view.fortnight },
        ...(view.before ? [{ label: "14 days before retries", period: view.before }] : []),
      ]
    : []
  return (
    <SettingsSection
      icon={ActivityIcon}
      title="Reliability"
      description="How often agents failed or got stuck and needed a person. Usage limits are listed but do not count."
    >
      {query.error ? (
        <InlineError>{query.error instanceof Error ? query.error.message : String(query.error)}</InlineError>
      ) : !view ? (
        <ListRowsSkeleton rows={6} />
      ) : (
        <div className="flex flex-col gap-3">
          <p className="text-sm">{describeChange(view)}</p>
          <div className="overflow-x-auto">
            <table className="w-full min-w-lg text-sm">
              <thead className="text-muted-foreground text-left text-xs">
                <tr className="border-b">
                  <th className="py-2 pr-2 font-medium">
                    <span className="sr-only">Figure</span>
                  </th>
                  {columns.map((column) => (
                    <th key={column.label} className="px-2 py-2 font-medium">
                      {column.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {ROWS.map((row) => (
                  <tr key={row.label} className="border-b align-top last:border-b-0">
                    <th scope="row" className="text-muted-foreground py-2 pr-2 text-left font-normal">
                      {row.label}
                    </th>
                    {columns.map((column) => (
                      <td key={column.label} className="px-2 py-2 tabular-nums">
                        {row.value(column.period)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </SettingsSection>
  )
}
