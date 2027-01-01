"use client"

import * as React from "react"

import { useDb } from "@/components/database/db-context"
import { SqlConsole, type RunSql } from "@/components/database/sql-console"
import { runSql } from "@/lib/database-api"

/**
 * The console on the open database. Anything that changes the schema is
 * reflected in the tables column by re-reading the list afterwards; cheaper
 * than parsing SQL to find out whether it did.
 */
export function SqlTab({ initial }: { initial?: string }) {
  const { ref, db, engine, reloadTables } = useDb()
  const run = React.useCallback<RunSql>((sql, opts) => runSql(ref, sql, opts), [ref])
  return <SqlConsole initial={initial} engine={engine} scope={`${ref.connectionId}/${db}`} onRun={run} onRan={() => void reloadTables()} />
}
