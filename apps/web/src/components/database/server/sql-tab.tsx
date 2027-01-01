"use client"

import * as React from "react"
import type { DatabaseConnectionSummary } from "@ucch/protocol"

import { SqlConsole, type RunSql } from "@/components/database/sql-console"
import { announceDatabasesChanged } from "@/lib/database-api"
import { runServerSql } from "@/lib/database-tools-api"

/** The console with no database chosen: a statement names its own. */
export function ServerSqlTab({ connection }: { connection: DatabaseConnectionSummary }) {
  const run = React.useCallback<RunSql>((sql, opts) => runServerSql(connection.id, sql, opts), [connection.id])
  return <SqlConsole engine={connection.engine} scope={connection.id} onRun={run} onRan={() => announceDatabasesChanged(connection.id)} />
}
