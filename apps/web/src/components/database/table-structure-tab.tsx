"use client"

import * as React from "react"
import { ArrowDownUpIcon, ChevronRightIcon, KeyRoundIcon, Loader2Icon, PencilIcon, PlusIcon, Trash2Icon } from "lucide-react"
import type { ColumnAdvice, ColumnInfo, ForeignKeyInfo, IndexInfo, TableDetail } from "@ucch/protocol"

import { ConfirmDialog } from "@/components/confirm-dialog"
import { ColumnFormDialog } from "@/components/database/column-form"
import { errorText, useDb } from "@/components/database/db-context"
import { ActionNote, Chip as Badge, Rows, useAction, useLoaded } from "@/components/database/parts"
import { AddColumnsDialog, AddIndexDialog, ForeignKeyDialog, MoveColumnDialog } from "@/components/database/structure-dialogs"
import { CodeLinesSkeleton } from "@/components/page-skeletons"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { dropColumn, dropIndex, fetchCreateSql, modifyColumn } from "@/lib/database-api"
import { dropForeignKey, fetchAdvice, fetchTableOptions } from "@/lib/database-tools-api"
import { cn } from "@/lib/utils"

/**
 * What a table is made of: its columns, its indexes, the keys pointing out
 * of it, and the statement that would make it again. Every change here
 * calls `onChanged`, which re-reads the description; the tab does not try
 * to guess what the engine did with the request.
 */
export function TableStructureTab({ detail, onChanged }: { detail: TableDetail; onChanged: () => void }) {
  const { ref, engine } = useDb()
  const isView = detail.tableType === "view"
  const [adding, setAdding] = React.useState(false)
  const [editing, setEditing] = React.useState<ColumnInfo | null>(null)
  const [droppingColumn, setDroppingColumn] = React.useState<ColumnInfo | null>(null)
  const [addingIndex, setAddingIndex] = React.useState(false)
  const [droppingIndex, setDroppingIndex] = React.useState<IndexInfo | null>(null)
  const [moving, setMoving] = React.useState<string | null>(null)
  const [addingKey, setAddingKey] = React.useState(false)
  const [droppingKey, setDroppingKey] = React.useState<ForeignKeyInfo | null>(null)
  const shared = { detail, onChanged }

  return (
    <div className="flex flex-col gap-6 p-4">
      <section className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-medium">Columns</h2>
          <span className="text-muted-foreground text-xs">{detail.columns.length}</span>
          {!isView && (
            <Button size="sm" variant="outline" className="ml-auto" onClick={() => setAdding(true)}>
              <PlusIcon />
              Add columns
            </Button>
          )}
        </div>
        <div className="overflow-hidden rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Type</TableHead>
                <TableHead>Null</TableHead>
                <TableHead>Default</TableHead>
                <TableHead>Attributes</TableHead>
                <TableHead>Comment</TableHead>
                {!isView && <TableHead className="bg-background sticky right-0 w-24" />}
              </TableRow>
            </TableHeader>
            <TableBody>
              {detail.columns.map((column) => (
                <TableRow key={column.name}>
                  <TableCell className="font-mono text-xs font-medium">
                    <span className="flex items-center gap-1.5">
                      {column.primary && <KeyRoundIcon className="size-3 text-warning" aria-label="primary key" />}
                      {column.name}
                    </span>
                  </TableCell>
                  <TableCell className="font-mono text-xs">{column.type}</TableCell>
                  <TableCell className="text-xs">{column.nullable ? "Yes" : "No"}</TableCell>
                  <TableCell className="max-w-48 truncate font-mono text-xs" title={column.default ?? undefined}>
                    {column.default === null ? <span className="text-muted-foreground italic">None</span> : column.default}
                  </TableCell>
                  <TableCell className="text-xs">
                    <span className="flex flex-wrap gap-1">
                      {column.autoincrement && <Badge>auto increment</Badge>}
                      {column.unique && !column.primary && <Badge>unique</Badge>}
                      {column.generated && <Badge>generated</Badge>}
                    </span>
                  </TableCell>
                  <TableCell className="text-muted-foreground max-w-48 truncate text-xs">{column.comment}</TableCell>
                  {!isView && (
                    <TableCell className="bg-background sticky right-0 py-1">
                      <span className="flex items-center">
                        <Button variant="ghost" size="icon-xs" onClick={() => setEditing(column)} title="Change">
                          <PencilIcon />
                          <span className="sr-only">Change {column.name}</span>
                        </Button>
                        {engine === "mysql" && (
                          <Button variant="ghost" size="icon-xs" onClick={() => setMoving(column.name)} title="Move">
                            <ArrowDownUpIcon />
                            <span className="sr-only">Move {column.name}</span>
                          </Button>
                        )}
                        <Button variant="ghost" size="icon-xs" onClick={() => setDroppingColumn(column)} title="Drop">
                          <Trash2Icon />
                          <span className="sr-only">Drop {column.name}</span>
                        </Button>
                      </span>
                    </TableCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </section>

      {!isView && (
        <section className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-medium">Indexes</h2>
            <span className="text-muted-foreground text-xs">{detail.indexes.length}</span>
            <Button size="sm" variant="outline" className="ml-auto" onClick={() => setAddingIndex(true)}>
              <PlusIcon />
              Add index
            </Button>
          </div>
          {detail.indexes.length === 0 ? (
            <p className="text-muted-foreground rounded-lg border p-4 text-center text-sm">No indexes.</p>
          ) : (
            <div className="rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Name</TableHead>
                    <TableHead>Columns</TableHead>
                    <TableHead>Kind</TableHead>
                    <TableHead className="w-10" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {detail.indexes.map((index) => (
                    <TableRow key={index.name}>
                      <TableCell className="font-mono text-xs font-medium">{index.name}</TableCell>
                      <TableCell className="font-mono text-xs">{index.columns.join(", ")}</TableCell>
                      <TableCell className="text-xs">
                        <span className="flex gap-1">
                          {index.primary ? <Badge>primary</Badge> : index.unique ? <Badge>unique</Badge> : null}
                          {index.type && <Badge>{index.type.toLowerCase()}</Badge>}
                        </span>
                      </TableCell>
                      <TableCell className="py-1">
                        {!index.primary && (
                          <Button variant="ghost" size="icon-xs" onClick={() => setDroppingIndex(index)} title="Drop">
                            <Trash2Icon />
                            <span className="sr-only">Drop {index.name}</span>
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </section>
      )}

      {!isView && (
        <section className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-medium">Foreign keys</h2>
            <span className="text-muted-foreground text-xs">{detail.foreignKeys.length}</span>
            <Button size="sm" variant="outline" className="ml-auto" onClick={() => setAddingKey(true)}>
              <PlusIcon />
              Add foreign key
            </Button>
          </div>
          <Rows
            empty="No foreign keys."
            head={["Name", "Columns", "References", "On update", "On delete", { label: "", className: "w-10" }]}
            rows={detail.foreignKeys.map((fk) => ({
              key: fk.name,
              cells: [
                <span key="n" className="font-mono font-medium">{fk.name}</span>,
                <span key="c" className="font-mono">{fk.columns.join(", ")}</span>,
                <span key="r" className="font-mono">{`${fk.refTable}(${fk.refColumns.join(", ")})`}</span>,
                fk.onUpdate,
                fk.onDelete,
                <Button key="d" variant="ghost" size="icon-xs" onClick={() => setDroppingKey(fk)} title="Drop">
                  <Trash2Icon />
                  <span className="sr-only">Drop {fk.name}</span>
                </Button>,
              ],
            }))}
          />
        </section>
      )}

      {!isView && <Partitions table={detail.name} />}
      <Advice detail={detail} onUse={isView ? undefined : (column) => setEditing(column)} />
      <CreateStatement table={detail.name} />

      {adding && <AddColumnsDialog {...shared} onClose={() => setAdding(false)} />}
      {moving && <MoveColumnDialog {...shared} column={moving} onClose={() => setMoving(null)} />}
      {addingIndex && <AddIndexDialog {...shared} onClose={() => setAddingIndex(false)} />}
      {addingKey && <ForeignKeyDialog {...shared} onClose={() => setAddingKey(false)} />}
      <ConfirmDialog
        open={droppingKey !== null}
        onOpenChange={(open) => !open && setDroppingKey(null)}
        title={`Drop foreign key ${droppingKey?.name ?? ""}?`}
        description="Rows stay as they are; the server stops checking that what they point to exists."
        confirmLabel="Drop foreign key"
        onConfirm={async () => {
          if (!droppingKey) return
          await dropForeignKey(ref, detail.name, droppingKey.name)
          onChanged()
        }}
      />
      {editing && (
        <ColumnFormDialog
          open
          onOpenChange={(open) => !open && setEditing(null)}
          engine={engine}
          existing={editing}
          onSubmit={async (spec) => {
            await modifyColumn(ref, detail.name, editing.name, spec)
            onChanged()
          }}
        />
      )}
      <ConfirmDialog
        open={droppingColumn !== null}
        onOpenChange={(open) => !open && setDroppingColumn(null)}
        title={`Drop column ${droppingColumn?.name ?? ""}?`}
        description="Its value in every row is gone for good."
        confirmLabel="Drop column"
        onConfirm={async () => {
          if (!droppingColumn) return
          await dropColumn(ref, detail.name, droppingColumn.name)
          onChanged()
        }}
      />
      <ConfirmDialog
        open={droppingIndex !== null}
        onOpenChange={(open) => !open && setDroppingIndex(null)}
        title={`Drop index ${droppingIndex?.name ?? ""}?`}
        description="Queries that used it get slower; no data changes."
        confirmLabel="Drop index"
        onConfirm={async () => {
          if (!droppingIndex) return
          await dropIndex(ref, detail.name, droppingIndex.name)
          onChanged()
        }}
      />
    </div>
  )
}

/** How the table is split, when it is. */
function Partitions({ table }: { table: string }) {
  const { ref } = useDb()
  const load = React.useCallback(() => fetchTableOptions(ref, table), [ref, table])
  const partitions = useLoaded(load).data?.partitions ?? []
  if (partitions.length === 0) return null
  return (
    <section className="flex flex-col gap-2">
      <h2 className="text-sm font-medium">Partitions</h2>
      <Rows
        empty=""
        head={["Name", "Holds", { label: "Rows", right: true }]}
        rows={partitions.map((p) => ({ key: p.name, cells: [<span key="n" className="font-mono">{p.name}</span>, <span key="e" className="font-mono">{p.expression}</span>, p.rows === null ? "—" : `~${p.rows.toLocaleString()}`] }))}
      />
    </section>
  )
}

/** What the columns really hold, and a tighter type where one fits. Asked for, since it reads the table. */
function Advice({ detail, onUse }: { detail: TableDetail; onUse?: (column: ColumnInfo) => void }) {
  const { ref } = useDb()
  const [advice, setAdvice] = React.useState<ColumnAdvice[] | null>(null)
  const action = useAction()
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <h2 className="text-sm font-medium">Values in use</h2>
        <Button size="sm" variant="outline" className="ml-auto" disabled={action.pending} onClick={() => void action.run(async () => setAdvice(await fetchAdvice(ref, detail.name)))}>
          {action.pending && <Loader2Icon className="animate-spin" />}
          {advice ? "Read again" : "Read the values"}
        </Button>
      </div>
      <ActionNote of={action} />
      {advice ? (
        <Rows
          empty="No columns to read."
          head={["Column", { label: "Distinct", right: true }, { label: "NULL", right: true }, "Lowest", "Highest", { label: "Longest", right: true }, "Suggested type"]}
          rows={advice.map((a) => ({
            key: a.column,
            cells: [
              <span key="n" className="font-mono font-medium">{a.column}</span>,
              a.distinct.toLocaleString(),
              a.nulls.toLocaleString(),
              <span key="lo" className="block max-w-40 truncate font-mono" title={a.min ?? undefined}>{a.min ?? "—"}</span>,
              <span key="hi" className="block max-w-40 truncate font-mono" title={a.max ?? undefined}>{a.max ?? "—"}</span>,
              a.maxLength?.toLocaleString() ?? "—",
              a.suggestion ? (
                <span key="s" className="flex items-center gap-2 font-mono">
                  {a.suggestion}
                  {onUse && (
                    <Button size="xs" variant="ghost" onClick={() => onUse(detail.columns.find((c) => c.name === a.column)!)}>
                      Change…
                    </Button>
                  )}
                </span>
              ) : (
                <span key="s" className="text-muted-foreground">Fits</span>
              ),
            ],
          }))}
        />
      ) : (
        <p className="text-muted-foreground text-xs">Counts distinct and missing values in each column and suggests smaller types. It reads the table, so it can take a while on a large one.</p>
      )}
    </section>
  )
}

/** The CREATE statement, fetched only when unfolded: it is a round trip of its own. */
function CreateStatement({ table }: { table: string }) {
  const { ref } = useDb()
  const [open, setOpen] = React.useState(false)
  const [sql, setSql] = React.useState<{ text?: string; error?: string } | null>(null)

  React.useEffect(() => {
    if (!open || sql) return
    fetchCreateSql(ref, table)
      .then((text) => setSql({ text }))
      .catch((error) => setSql({ error: errorText(error) }))
  }, [open, sql, ref, table])

  // A structural change elsewhere makes this stale; forget it so the next
  // unfold fetches again.
  React.useEffect(() => setSql(null), [table])

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className="flex items-center gap-1 text-sm font-medium">
        <ChevronRightIcon className={cn("size-4 transition-transform", open && "rotate-90")} />
        CREATE statement
      </CollapsibleTrigger>
      <CollapsibleContent>
        {sql === null ? (
          <div className="mt-2 rounded-lg border">
            <CodeLinesSkeleton rows={6} />
          </div>
        ) : sql.error ? (
          <p role="alert" className="text-destructive py-2 text-sm">
            {sql.error}
          </p>
        ) : (
          <pre className="bg-muted/40 mt-2 overflow-x-auto rounded-lg border p-3 font-mono text-xs whitespace-pre">{sql.text}</pre>
        )}
      </CollapsibleContent>
    </Collapsible>
  )
}
