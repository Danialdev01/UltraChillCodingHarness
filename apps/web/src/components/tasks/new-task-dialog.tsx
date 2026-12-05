"use client"

import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import {
  CalendarIcon,
  ChevronRightIcon,
  LayersIcon,
  LinkIcon,
  Loader2Icon,
  Maximize2Icon,
  Minimize2Icon,
  MoreHorizontalIcon,
  PaperclipIcon,
  XIcon,
} from "lucide-react"
import {
  TASK_DESCRIPTION_MAX,
  TASK_REFERENCES_MAX,
  TASK_TITLE_MAX,
  getMissingForPlanned,
  type ReadinessField,
} from "@ucch/protocol/plain"
import type { Task, TaskReference, TaskStage } from "@ucch/protocol"

import { ConfirmDialog } from "@/components/confirm-dialog"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Switch } from "@/components/ui/switch"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { qk } from "@/lib/query-keys"
import { useToast } from "@/lib/realtime"
import { cleanTitle, parseReferenceUrl } from "@/lib/task-edit"
import { createTask, fetchWorkspaceProjects, moveTask } from "@/lib/tasks-api"
import { useIsMac } from "@/lib/use-is-mac"
import { cn } from "@/lib/utils"
import { useShell } from "@/lib/workspace-context"
import {
  PropertyChip,
  PropertyPicker,
  PropertyRow,
  ROW_ORDER,
  ReadinessCard,
  isSubmitChord,
  nextToFill,
  useLetterShortcuts,
  useTaskProperties,
  type PropertyKey,
  type TaskFieldValues,
  type TaskFieldsPatch,
} from "./properties"
import { ReferencePills, ReferencesEditor, uploadReferences, withReferences } from "./task-references"

/** What New task holds before it is created: kept in the tab's session so a close is not a loss. */
export interface TaskDraft {
  title: string
  plan: string
  values: TaskFieldValues
  references: TaskReference[]
  /** Due date and link chips the person asked for from the ⋯ menu. */
  extras: { dueDate: boolean; link: boolean }
}

const DRAFT_KEY = "ucch:new-task-draft"
const CREATE_MORE_KEY = "ucch:new-task-create-more"

const EMPTY_VALUES: TaskFieldValues = {
  stage: "inbox",
  priority: 0,
  workspace: null,
  project: null,
  assignee: null,
  assigneeUser: null,
  labels: [],
  dueDate: null,
}

function readDraft(): TaskDraft | null {
  try {
    const raw = window.sessionStorage.getItem(DRAFT_KEY)
    return raw ? (JSON.parse(raw) as TaskDraft) : null
  } catch {
    return null
  }
}
function writeDraft(draft: TaskDraft | null) {
  try {
    if (draft) window.sessionStorage.setItem(DRAFT_KEY, JSON.stringify(draft))
    else window.sessionStorage.removeItem(DRAFT_KEY)
  } catch {
    // Private mode or full: the draft lives only while the page does.
  }
}

/** Whether a draft holds something the person typed, so closing it should ask. */
export function draftHasText(draft: Pick<TaskDraft, "title" | "plan" | "references">): boolean {
  return draft.title.trim().length > 0 || draft.plan.trim().length > 0 || draft.references.length > 0
}

/** What to start a new task with, when the caller knows where it goes or what it says. */
export interface NewTaskPreset {
  title?: string
  workspaceId?: string | null
  projectId?: string | null
}

/**
 * New task, as Linear's New issue: a workspace chip over the title and plan,
 * a row of property chips, then attachments, Create more and Create task.
 * Expand turns it into the panel's two columns. The draft survives a close
 * (backdrop, navigation) until it is created or discarded.
 */
export function NewTaskDialog({
  open,
  onOpenChange,
  preset,
  onCreated,
  onView,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  preset?: NewTaskPreset | null
  onCreated: (task: Task) => void
  /** The toast's View: open the task's panel. */
  onView: (task: Task) => void
}) {
  // Esc asks before throwing away what was typed; a click outside closes and keeps the draft.
  const requestClose = React.useRef<(() => void) | null>(null)
  return (
    <Dialog
      open={open}
      onOpenChange={(next, details) => {
        if (next) return
        if (details.reason === "escape-key" && requestClose.current) {
          details.cancel()
          requestClose.current()
          return
        }
        onOpenChange(false)
      }}
    >
      {open && (
        <NewTaskBody
          preset={preset ?? null}
          onClose={() => onOpenChange(false)}
          onCreated={onCreated}
          onView={onView}
          closeRequest={requestClose}
        />
      )}
    </Dialog>
  )
}

function NewTaskBody({
  preset,
  onClose,
  onCreated,
  onView,
  closeRequest,
}: {
  preset: NewTaskPreset | null
  onClose: () => void
  onCreated: (task: Task) => void
  onView: (task: Task) => void
  closeRequest: React.RefObject<(() => void) | null>
}) {
  const { workspace: current, workspaces } = useShell()
  const toast = useToast()
  const mac = useIsMac()
  const root = React.useRef<HTMLDivElement>(null)
  const titleRef = React.useRef<HTMLTextAreaElement>(null)
  const planRef = React.useRef<HTMLTextAreaElement>(null)
  const fileInput = React.useRef<HTMLInputElement>(null)
  const linkRef = React.useRef<HTMLInputElement>(null)

  const [draft, setDraft] = React.useState<TaskDraft>(() => startDraft(preset, current, workspaces))
  const [expanded, setExpanded] = React.useState(false)
  const [openKey, setOpenKey] = React.useState<PropertyKey | "workspace:chip" | null>(null)
  const [confirmDiscard, setConfirmDiscard] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [uploading, setUploading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [link, setLink] = React.useState("")
  const [createMore, setCreateMore] = React.useState(() => {
    try {
      return window.localStorage.getItem(CREATE_MORE_KEY) === "1"
    } catch {
      return false
    }
  })

  // A project preset by id (from `?project=`) gets its name once the list arrives.
  const presetProject = preset?.projectId && !draft.values.project ? preset.projectId : null
  const presetWs = draft.values.workspace?.id ?? null
  const projects = useQuery({
    queryKey: qk.projects.list(presetWs ?? ""),
    queryFn: () => fetchWorkspaceProjects(presetWs!),
    enabled: !!presetProject && !!presetWs,
  })
  React.useEffect(() => {
    const p = presetProject ? projects.data?.find((x) => x.id === presetProject) : undefined
    if (p) setDraft((d) => (d.values.project ? d : { ...d, values: { ...d.values, project: { id: p.id, hash: p.hash, name: p.name } } }))
  }, [presetProject, projects.data])

  React.useEffect(() => writeDraft(draft), [draft])

  const missing = getMissingForPlanned({
    workspace: draft.values.workspace,
    project: draft.values.project,
    description: draft.plan,
    assignee: draft.values.assignee,
    // An agent made here gets "when usage allows" from the server.
    runSchedule: draft.values.assignee?.kind === "agent" ? { kind: "when_available" } : null,
  })

  const setValues = (patch: TaskFieldsPatch) => setDraft((d) => ({ ...d, values: { ...d.values, ...patch } }))
  const fields = useTaskProperties({
    values: draft.values,
    onChange: setValues,
    missing,
    // A new task starts in the Inbox, or in Planned when it is ready.
    stageChoices: (stage: TaskStage) =>
      stage === "inbox" || stage === "planned" ? undefined : "Set this after the task is created",
  })

  const dirty = draftHasText(draft)
  const titleOk = cleanTitle(draft.title).length > 0
  const full = draft.references.length >= TASK_REFERENCES_MAX
  const fullReason = `A task holds at most ${TASK_REFERENCES_MAX} references`
  const noProject = "Select a project to attach its files"
  const submitHint = mac ? "⌘↵" : "Ctrl+↵"

  /** Esc and X: ask first when something was typed. */
  const requestClose = () => {
    if (dirty) setConfirmDiscard(true)
    else {
      writeDraft(null)
      onClose()
    }
  }

  closeRequest.current = requestClose

  async function submit() {
    if (busy) return
    const title = cleanTitle(draft.title)
    if (!title) {
      titleRef.current?.focus()
      return
    }
    setBusy(true)
    setError(null)
    try {
      const v = draft.values
      let task = await createTask({
        title,
        description: draft.plan.slice(0, TASK_DESCRIPTION_MAX),
        references: draft.references,
        priority: v.priority,
        labels: v.labels,
        dueDate: v.dueDate,
        workspaceId: v.workspace?.id ?? null,
        projectId: v.project?.id ?? null,
        assignee: v.assignee,
      })
      if (v.stage === "planned" && missing.length === 0) task = await moveTask(task.id, "planned")
      onCreated(task)
      toast({ title: "Task created", description: task.title, action: { label: "View", onClick: () => onView(task) } })
      if (createMore) {
        // Same place, people and labels; new words.
        setDraft((d) => ({ ...d, title: "", plan: "", references: [], extras: { ...d.extras, link: false } }))
        setLink("")
        titleRef.current?.focus()
      } else {
        writeDraft(null)
        onClose()
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  async function attach(files: FileList | null) {
    const project = draft.values.project
    if (!files || files.length === 0 || !project) return
    const room = TASK_REFERENCES_MAX - draft.references.length
    if (room <= 0) return setError(fullReason)
    setUploading(true)
    setError(null)
    try {
      const list = Array.from(files)
      if (list.length > room) setError(fullReason)
      const added = await uploadReferences(project.hash, list.slice(0, room))
      setDraft((d) => ({ ...d, references: withReferences(d.references, added) }))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setUploading(false)
      if (fileInput.current) fileInput.current.value = ""
    }
  }

  function addLink() {
    if (full) return setError(fullReason)
    const url = parseReferenceUrl(link)
    if (!url) return setError("That does not look like a web address.")
    setDraft((d) => ({ ...d, references: withReferences(d.references, [{ kind: "url", url }]) }))
    setLink("")
    setError(null)
  }

  const pickerOpen = openKey !== null || confirmDiscard
  useLetterShortcuts(
    !pickerOpen,
    Object.fromEntries(
      Object.values(fields)
        .filter((f) => !f.disabledReason)
        .map((f) => [
          f.shortcut,
          () => {
            if (f.key === "dueDate") setDraft((d) => ({ ...d, extras: { ...d.extras, dueDate: true } }))
            setOpenKey(f.key === "workspace" && !expanded ? "workspace:chip" : f.key)
          },
        ]),
    ),
    root,
  )

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (isSubmitChord(event.nativeEvent)) {
      event.preventDefault()
      void submit()
    }
  }

  const pickReadiness = (field: ReadinessField) => {
    if (field === "plan") planRef.current?.focus()
    else setOpenKey(field)
  }

  const chipKeys: PropertyKey[] = ["status", "priority", "assignee", "project", "labels", ...(draft.extras.dueDate || draft.values.dueDate ? (["dueDate"] as const) : [])]
  const ws = draft.values.workspace

  const workspaceChip = (
    <PropertyPicker
      field={fields.workspace}
      open={openKey === "workspace:chip"}
      onOpenChange={(o) => setOpenKey(o ? "workspace:chip" : null)}
      trigger={
        <button
          type="button"
          aria-label={`Workspace: ${ws?.name ?? "No workspace"} (W)`}
          className="bg-muted/40 hover:bg-muted focus-visible:ring-ring inline-flex h-7 max-w-48 items-center gap-1.5 rounded-md border px-2 text-xs font-medium tracking-wide uppercase outline-none focus-visible:ring-2 pointer-coarse:h-11"
        >
          <LayersIcon className="text-muted-foreground size-3.5 shrink-0" />
          <span className="truncate">{ws?.name ?? "No workspace"}</span>
        </button>
      }
    />
  )

  const titleField = (
    <textarea
      ref={titleRef}
      autoFocus
      rows={1}
      aria-label="Task title"
      aria-required
      value={draft.title}
      maxLength={TASK_TITLE_MAX}
      onChange={(e) => setDraft((d) => ({ ...d, title: e.target.value.replace(/[\r\n]+/g, " ") }))}
      onKeyDown={(e) => {
        // Enter goes on to the plan, as Linear's title does.
        if (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.nativeEvent.isComposing) {
          e.preventDefault()
          planRef.current?.focus()
        }
      }}
      placeholder="Task title"
      className="placeholder:text-text-subtle focus-visible:ring-ring field-sizing-content w-full resize-none rounded-md bg-transparent px-1 py-0.5 text-xl leading-tight font-semibold outline-none focus-visible:ring-2"
    />
  )

  const planField = (
    <textarea
      ref={planRef}
      aria-label="Plan"
      value={draft.plan}
      maxLength={TASK_DESCRIPTION_MAX}
      onChange={(e) => setDraft((d) => ({ ...d, plan: e.target.value }))}
      placeholder={expanded ? "Add a plan — what to do, the context it needs, and how to tell it is done…" : "Add a plan…"}
      className={cn(
        "placeholder:text-text-subtle focus-visible:ring-ring field-sizing-content w-full resize-none rounded-md bg-transparent px-1 py-1 text-sm leading-relaxed outline-none focus-visible:ring-2",
        expanded ? "min-h-[calc(6lh+0.5rem)]" : "min-h-[calc(2lh+0.5rem)] max-h-[calc(12lh+0.5rem)] overflow-y-auto",
      )}
    />
  )

  const createButton = (
    <Button onClick={() => void submit()} disabled={!titleOk || busy} className="pointer-coarse:h-11">
      {busy && <Loader2Icon className="animate-spin" />}
      Create task
      <kbd className="font-mono text-2xs text-current opacity-80">{submitHint}</kbd>
    </Button>
  )

  const createMoreSwitch = (
    <label className="text-muted-foreground flex cursor-pointer items-center gap-2 text-xs">
      <Switch
        checked={createMore}
        onCheckedChange={(on) => {
          setCreateMore(on)
          try {
            window.localStorage.setItem(CREATE_MORE_KEY, on ? "1" : "0")
          } catch {
            // Not remembered; it still works for now.
          }
        }}
        aria-label="Create more"
      />
      Create more
    </label>
  )

  return (
    <DialogContent
      showCloseButton={false}
      initialFocus={titleRef}
      onKeyDown={onKeyDown}
      aria-labelledby="new-task-heading"
      className={cn(
        "flex max-h-[min(90vh,52rem)] w-full flex-col gap-0 overflow-hidden rounded-xl border p-0 shadow-xl sm:max-w-none",
        expanded ? "h-[min(90vh,52rem)] w-[min(1040px,94vw)] max-sm:h-dvh max-sm:max-h-dvh max-sm:max-w-full max-sm:rounded-none" : "w-[min(780px,94vw)] max-w-[94vw]",
      )}
    >
      <div ref={root} className="flex min-h-0 flex-1 flex-col">
        <DialogDescription className="sr-only">Write a task: its title, plan and properties.</DialogDescription>

        {/* Header */}
        <header className="flex items-center gap-2 px-5 pt-4 pb-2">
          {workspaceChip}
          <ChevronRightIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden />
          <DialogTitle id="new-task-heading" className="text-foreground text-sm font-medium">
            New task
          </DialogTitle>
          <div className="flex-1" />
          <IconButton label={expanded ? "Collapse" : "Expand"} onClick={() => setExpanded((e) => !e)}>
            {expanded ? <Minimize2Icon /> : <Maximize2Icon />}
          </IconButton>
          <IconButton label="Close" onClick={requestClose}>
            <XIcon />
          </IconButton>
        </header>

        {expanded ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto min-[900px]:flex-row min-[900px]:overflow-hidden">
            <div className="flex min-w-0 flex-1 flex-col gap-3 px-5 py-4 min-[900px]:overflow-y-auto min-[900px]:px-10">
              <div className="flex flex-wrap gap-1.5 min-[900px]:hidden" role="group" aria-label="Properties">
                {ROW_ORDER.filter((k): k is PropertyKey => k !== "divider" && k !== "workspace").map((key) => (
                  <PropertyChip key={key} field={fields[key]} open={openKey === key} onOpenChange={(o) => setOpenKey(o ? key : null)} />
                ))}
              </div>
              {titleField}
              {planField}
              <p className="text-muted-foreground px-1 text-xs">Markdown supported</p>
              <div className="mt-auto pt-4">
                <ReferencesEditor
                  projectHash={draft.values.project?.hash ?? null}
                  references={draft.references}
                  onChange={(references) => setDraft((d) => ({ ...d, references }))}
                />
              </div>
            </div>
            <aside className="bg-muted/30 hidden w-[300px] shrink-0 flex-col gap-3 overflow-y-auto border-l px-3 py-4 min-[900px]:flex">
              <h2 className="text-muted-foreground px-2 text-xs font-medium">Properties</h2>
              <div className="grid gap-0.5">
                {ROW_ORDER.map((key, i) =>
                  key === "divider" ? (
                    <div key={`d${i}`} className="my-1.5 border-t" />
                  ) : (
                    <PropertyRow
                      key={key}
                      field={fields[key]}
                      open={openKey === key}
                      onOpenChange={(o) => setOpenKey(o ? key : null)}
                      highlight={key === nextToFill(missing)}
                    />
                  ),
                )}
              </div>
              <ReadinessCard missing={missing} onPick={pickReadiness} />
            </aside>
          </div>
        ) : (
          <>
            <div className="grid min-h-0 gap-1 overflow-y-auto px-5 py-1">
              {titleField}
              {planField}
            </div>
            <div className="flex flex-wrap items-center gap-1.5 px-5 py-3" role="group" aria-label="Properties">
              {chipKeys.map((key) => (
                <PropertyChip key={key} field={fields[key]} open={openKey === key} onOpenChange={(o) => setOpenKey(o ? key : null)} />
              ))}
              <DropdownMenu>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <DropdownMenuTrigger
                        render={
                          <button
                            type="button"
                            aria-label="More properties"
                            className="bg-muted/40 hover:bg-muted focus-visible:ring-ring text-muted-foreground inline-grid h-7 w-8 place-items-center rounded-md border outline-none focus-visible:ring-2 pointer-coarse:h-11"
                          />
                        }
                      />
                    }
                  >
                    <MoreHorizontalIcon className="size-3.5" />
                  </TooltipTrigger>
                  <TooltipContent>More properties</TooltipContent>
                </Tooltip>
                <DropdownMenuContent align="start" className="w-48">
                  <DropdownMenuItem
                    onClick={() => {
                      setDraft((d) => ({ ...d, extras: { ...d.extras, dueDate: true } }))
                      // After the menu has given the focus back.
                      window.setTimeout(() => setOpenKey("dueDate"), 0)
                    }}
                  >
                    <CalendarIcon /> Due date
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={full}
                    onClick={() => {
                      setDraft((d) => ({ ...d, extras: { ...d.extras, link: true } }))
                      window.setTimeout(() => linkRef.current?.focus(), 0)
                    }}
                  >
                    <LinkIcon /> Add reference link
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
            {(draft.extras.link || draft.references.length > 0 || error) && (
              <div className="grid gap-2 px-5 pb-3">
                {draft.extras.link && (
                  <form
                    className="flex items-center gap-2"
                    onSubmit={(e) => {
                      e.preventDefault()
                      addLink()
                    }}
                  >
                    <LinkIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden />
                    <input
                      ref={linkRef}
                      value={link}
                      onChange={(e) => setLink(e.target.value)}
                      aria-label="Reference link"
                      placeholder="Paste a link to a doc, PR, issue…"
                      className="bg-muted/40 placeholder:text-text-subtle focus-visible:ring-ring h-8 min-w-0 flex-1 rounded-lg border px-2.5 text-xs outline-none focus-visible:ring-2"
                    />
                    <Button type="submit" size="sm" variant="outline" disabled={!link.trim() || full}>
                      Add
                    </Button>
                  </form>
                )}
                <ReferencePills
                  references={draft.references}
                  onRemove={(ref) => setDraft((d) => ({ ...d, references: d.references.filter((r) => r !== ref) }))}
                />
                {error && (
                  <p role="alert" className="text-danger text-xs">
                    {error}
                  </p>
                )}
              </div>
            )}
          </>
        )}

        {/* Footer */}
        <footer className="flex items-center gap-3 border-t px-5 py-3">
          {!expanded && (
            <>
              <input ref={fileInput} type="file" multiple hidden onChange={(e) => void attach(e.target.files)} />
              <AttachButton
                reason={!draft.values.project ? noProject : full ? fullReason : undefined}
                busy={uploading}
                onClick={() => fileInput.current?.click()}
              />
              <span className="text-muted-foreground text-xs tabular-nums">
                {draft.references.length > 0 && `${draft.references.length} / ${TASK_REFERENCES_MAX}`}
              </span>
            </>
          )}
          {expanded && error && (
            <p role="alert" className="text-danger min-w-0 truncate text-xs">
              {error}
            </p>
          )}
          <div className="flex-1" />
          {createMoreSwitch}
          {createButton}
        </footer>
      </div>

      <ConfirmDialog
        open={confirmDiscard}
        onOpenChange={setConfirmDiscard}
        title="Discard draft?"
        description="The title, plan and properties you set are lost."
        confirmLabel="Discard"
        onConfirm={async () => {
          writeDraft(null)
          onClose()
        }}
      />
    </DialogContent>
  )
}

/** A draft from the session, if one is waiting; else a new one from `preset` and the open workspace. */
function startDraft(
  preset: NewTaskPreset | null,
  current: ReturnType<typeof useShell>["workspace"],
  workspaces: ReturnType<typeof useShell>["workspaces"],
): TaskDraft {
  // An unfinished draft comes back, unless the caller brings words of its own.
  const saved = readDraft()
  if (saved && draftHasText(saved) && !preset?.title) return saved
  const filable = (id: string | null | undefined) =>
    workspaces.find((w) => w.id === id && w.kind === "project" && !w.archived && w.permissions.includes("project.write"))
  const ws = preset?.workspaceId !== undefined ? filable(preset.workspaceId) : filable(current?.id)
  return {
    title: preset?.title ?? "",
    plan: "",
    references: [],
    extras: { dueDate: false, link: false },
    values: { ...EMPTY_VALUES, workspace: ws ? { id: ws.id, hash: ws.hash, name: ws.name } : null },
  }
}

function IconButton({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger render={<Button variant="ghost" size="icon-sm" aria-label={label} onClick={onClick} className="pointer-coarse:size-11" />}>
        {children}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

function AttachButton({ reason, busy, onClick }: { reason?: string; busy: boolean; onClick: () => void }) {
  const id = React.useId()
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Attach files"
            aria-disabled={!!reason || busy}
            aria-describedby={reason ? id : undefined}
            onClick={() => !reason && !busy && onClick()}
            className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50 pointer-coarse:size-11"
          />
        }
      >
        {busy ? <Loader2Icon className="animate-spin" /> : <PaperclipIcon />}
        {reason && (
          <span id={id} className="sr-only">
            {reason}
          </span>
        )}
      </TooltipTrigger>
      <TooltipContent>{reason ?? "Attach files"}</TooltipContent>
    </Tooltip>
  )
}
