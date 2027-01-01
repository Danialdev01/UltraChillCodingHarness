"use client"

import * as React from "react"
import { CheckIcon } from "lucide-react"
import type { RowPage, StatementResult } from "@ucch/protocol"

import { errorText, useDb } from "@/components/database/db-context"
import { ResultsTable } from "@/components/database/results-table"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { runSql } from "@/lib/database-api"

/** The statement behind the rows on screen and how long it took, as phpMyAdmin shows above its grid. */
export function SqlBar({ page, onEdit }: { page: RowPage; onEdit: (sql: string) => void }) {
  const { ref } = useDb()
  const [plan, setPlan] = React.useState<StatementResult | null>(null)
  const [copied, setCopied] = React.useState(false)

  async function explain() {
    const statement = `EXPLAIN ${page.sql}`
    try {
      const [result] = await runSql(ref, statement)
      if (result) setPlan(result)
    } catch (error) {
      setPlan({ statement, durationMs: 0, error: errorText(error) })
    }
  }

  return (
    <div className="bg-muted/30 flex shrink-0 items-center gap-2 border-b px-3 py-1 text-xs">
      <span className="text-muted-foreground shrink-0 tabular-nums" title="Time the server took">
        {page.durationMs} ms
      </span>
      <code className="min-w-0 flex-1 truncate font-mono text-[11px]" title={page.sql}>
        {page.sql.replace(/\s+/g, " ")}
      </code>
      <span className="flex shrink-0">
        <Button variant="ghost" size="xs" onClick={() => onEdit(`${page.sql};`)}>
          Edit
        </Button>
        <Button variant="ghost" size="xs" onClick={() => void explain()}>
          Explain
        </Button>
        <Button
          variant="ghost"
          size="xs"
          onClick={() => {
            void navigator.clipboard?.writeText(page.sql)
            setCopied(true)
            setTimeout(() => setCopied(false), 1500)
          }}
        >
          {copied ? <CheckIcon /> : null}
          {copied ? "Copied" : "Copy"}
        </Button>
      </span>
      <Dialog open={plan !== null} onOpenChange={(open) => !open && setPlan(null)}>
        <DialogContent className="max-h-[85svh] overflow-y-auto sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>How the server runs it</DialogTitle>
            <DialogDescription>The plan for this query. A step that reads every row is where an index would help.</DialogDescription>
          </DialogHeader>
          {plan && <ResultsTable result={plan} index={0} />}
        </DialogContent>
      </Dialog>
    </div>
  )
}
