"use client"

import * as React from "react"
import type { DatabaseConnectionSummary, ServerList } from "@ucch/protocol"

import { FilterBox, Outcome, Rows, TabPage, useLoaded } from "@/components/database/parts"
import { fetchServerList } from "@/lib/database-tools-api"

/** Something the server lists about itself and this app only reads. */
export function ListTab({ connection, list, title }: { connection: DatabaseConnectionSummary; list: ServerList; title: string }) {
  const load = React.useCallback(() => fetchServerList(connection.id, list), [connection.id, list])
  const listing = useLoaded(load)
  const [filter, setFilter] = React.useState("")
  const needle = filter.trim().toLowerCase()
  const shown = (listing.data?.rows ?? []).filter((row) => !needle || row.some((cell) => cell?.toLowerCase().includes(needle)))
  return (
    <TabPage title={title} note={listing.data && listing.data.rows.length > 0 && `${shown.length} of ${listing.data.rows.length}`} onRefresh={() => void listing.reload()} busy={listing.busy} actions={<FilterBox value={filter} onChange={setFilter} label="Filter" />}>
      <Outcome of={listing}>
        {(data) => (
          <>
            {data.note && <p className="text-muted-foreground text-sm">{data.note}</p>}
            {(data.rows.length > 0 || !data.note) && (
              <Rows
                empty="Nothing to list."
                head={data.columns}
                rows={shown.map((row, i) => ({ key: `${i}-${row[0]}`, cells: row.map((cell, n) => <span key={n} className={n === 0 ? "font-medium" : "block max-w-xl wrap-anywhere whitespace-normal"}>{cell || "—"}</span>) }))}
              />
            )}
          </>
        )}
      </Outcome>
    </TabPage>
  )
}
