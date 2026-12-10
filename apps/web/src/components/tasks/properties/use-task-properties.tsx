"use client"

import * as React from "react"
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  BotIcon,
  CalendarIcon,
  CircleDashedIcon,
  FolderIcon,
  LayersIcon,
  MinusIcon,
  TagIcon,
  UserRoundIcon,
} from "lucide-react"
import {
  TASK_LABELS_MAX,
  TASK_PRIORITIES,
  TASK_PRIORITY_LABELS,
  TASK_STAGE_LABELS,
  TASK_STAGES,
  type ReadinessField,
} from "@ucch/protocol/plain"
import type { Task, TaskAssignee, TaskPerson, TaskPlace, TaskPriority, TaskStage } from "@ucch/protocol"

import { HarnessIcon } from "@/components/harness-icon"
import { HARNESS_CHOICES, type HarnessChoice } from "@/components/new-session-dialog"
import { useProviders } from "@/components/provider-picker"
import { getHarness } from "@/lib/harnesses"
import { providerBlocker, type ProviderId } from "@/lib/providers-api"
import { qk } from "@/lib/query-keys"
import { dueDateShortcuts, formatDueDate, toggleLabel, weekdayAndDay } from "@/lib/task-edit"
import { fetchWorkspaceProjects } from "@/lib/tasks-api"
import { listMembers, type WorkspaceMember } from "@/lib/workspace-api"
import { useMe, useShell } from "@/lib/workspace-context"
import { PriorityIcon, StageIcon } from "../task-meta"
import type { PickerOption, PropertyField, PropertyKey } from "./types"

/** What the property controls show and change: the same for a saved task and a draft. */
export interface TaskFieldValues {
  stage: TaskStage
  priority: TaskPriority
  workspace: TaskPlace | null
  project: TaskPlace | null
  assignee: TaskAssignee | null
  /** The assigned person's name and picture, while the members list loads. */
  assigneeUser: TaskPerson | null
  labels: string[]
  dueDate: string | null
}

export type TaskFieldsPatch = Partial<TaskFieldValues>

export function fieldValuesOf(task: Task): TaskFieldValues {
  return {
    stage: task.stage,
    priority: task.priority,
    workspace: task.workspace,
    project: task.project,
    assignee: task.assignee,
    assigneeUser: task.assigneeUser,
    labels: task.labels ?? [],
    dueDate: task.dueDate ?? null,
  }
}

/** Shortcut letters, as §2.4 of the brief sets them. */
export const PROPERTY_SHORTCUTS: Record<PropertyKey, string> = {
  status: "s",
  priority: "p",
  workspace: "w",
  project: "r",
  assignee: "a",
  labels: "l",
  dueDate: "d",
}

const ICON = "size-3.5 shrink-0"

function Avatar({ person }: { person: { name: string | null; login: string | null; avatarUrl: string | null } }) {
  const label = person.name ?? person.login ?? "?"
  return person.avatarUrl ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={person.avatarUrl} alt="" className="size-4 shrink-0 rounded-full" />
  ) : (
    <span
      aria-hidden
      className="bg-muted text-muted-foreground grid size-4 shrink-0 place-items-center rounded-full text-[9px] font-medium uppercase"
    >
      {label.slice(0, 1)}
    </span>
  )
}

/** The labels the person has used on any task the app holds, for the Labels picker. */
function useKnownLabels(): string[] {
  const client = useQueryClient()
  {
    const seen = new Map<string, string>()
    for (const [, data] of client.getQueriesData<unknown>({ queryKey: qk.tasks.all })) {
      const list = Array.isArray(data) ? data : data && typeof data === "object" && "labels" in data ? [data] : []
      for (const item of list as Partial<Task>[]) {
        for (const label of item.labels ?? []) if (!seen.has(label.toLowerCase())) seen.set(label.toLowerCase(), label)
      }
    }
    return [...seen.values()].sort((a, b) => a.localeCompare(b))
  }
}

/**
 * The seven property fields of a task -- Status, Priority, Workspace,
 * Project, Assignee, Labels, Due date -- with their pickers, for the chips
 * of New task and the rows of the panel alike.
 *
 * Project lists the projects of every workspace the person can file into,
 * under their workspace's name: the task's workspace first, then the open
 * one. Picking a project elsewhere moves the task to that workspace.
 * Assignee waits for a workspace. Changing the workspace clears the
 * project, and the assignee when that person is not a member there.
 */
export function useTaskProperties({
  values,
  onChange,
  missing,
  locked,
  stageChoices,
}: {
  values: TaskFieldValues
  onChange: (patch: TaskFieldsPatch) => void
  /** What the task still lacks to be Planned (`getMissingForPlanned`). */
  missing: readonly ReadinessField[]
  /** Why where it is filed and who does it cannot change now (an agent at work). */
  locked?: string
  /** The stages that may be picked, and why the others may not. */
  stageChoices?: (stage: TaskStage) => string | undefined
}): Record<PropertyKey, PropertyField> {
  const client = useQueryClient()
  const { workspaces, workspace: current } = useShell()
  const me = useMe()
  const { cards } = useProviders()
  const knownLabels = useKnownLabels()
  const workspaceId = values.workspace?.id ?? null

  const members = useQuery({
    queryKey: qk.members.list(workspaceId ?? ""),
    queryFn: () => listMembers(workspaceId!),
    enabled: workspaceId !== null,
  })

  const filable = workspaces.filter((w) => w.kind === "project" && !w.archived && w.permissions.includes("project.write"))
  // The task's workspace first, then the one open now, then the rest as the sidebar lists them.
  const rank = (id: string) => (id === workspaceId ? 0 : id === current?.id ? 1 : 2)
  const projectPlaces = filable.map((w, i) => ({ w, i })).sort((a, b) => rank(a.w.id) - rank(b.w.id) || a.i - b.i).map(({ w }) => w)
  const projectLists = useQueries({
    queries: projectPlaces.map((w) => ({
      queryKey: qk.projects.list(w.id),
      queryFn: () => fetchWorkspaceProjects(w.id),
    })),
  })
  const noWorkspace = "Choose a workspace first"

  // -- Status ----------------------------------------------------------------
  const notReady = missing.length > 0 ? `Needs ${missing.join(", ")}` : undefined
  const stageReason = (stage: TaskStage): string | undefined => {
    if (stage === values.stage) return undefined
    const custom = stageChoices?.(stage)
    if (custom) return custom
    if (stage !== "inbox" && stage !== "canceled") return notReady
    return undefined
  }
  const status: PropertyField = {
    key: "status",
    name: "Status",
    shortcut: PROPERTY_SHORTCUTS.status,
    emptyIcon: <CircleDashedIcon className={ICON} />,
    value: { icon: <StageIcon stage={values.stage} />, label: TASK_STAGE_LABELS[values.stage] },
    picker: {
      placeholder: "Change status…",
      selected: [values.stage],
      options: TASK_STAGES.map((stage) => ({
        value: stage,
        label: TASK_STAGE_LABELS[stage],
        icon: <StageIcon stage={stage} />,
        disabledReason: stageReason(stage),
      })),
      onSelect: (stage) => stage !== values.stage && onChange({ stage: stage as TaskStage }),
    },
  }

  // -- Priority --------------------------------------------------------------
  const priority: PropertyField = {
    key: "priority",
    name: "Priority",
    shortcut: PROPERTY_SHORTCUTS.priority,
    emptyIcon: <MinusIcon className={ICON} />,
    value: values.priority === 0 ? null : { icon: <PriorityIcon priority={values.priority} />, label: TASK_PRIORITY_LABELS[values.priority] },
    picker: {
      placeholder: "Set priority…",
      selected: [String(values.priority)],
      options: TASK_PRIORITIES.map((p) => ({
        value: String(p),
        label: TASK_PRIORITY_LABELS[p],
        icon: <PriorityIcon priority={p} />,
      })),
      onSelect: (value) => Number(value) !== values.priority && onChange({ priority: Number(value) as TaskPriority }),
    },
  }

  // -- Workspace -------------------------------------------------------------
  async function moveTo(next: TaskPlace | null, project: TaskPlace | null = null) {
    if (next?.id === workspaceId) return
    const patch: TaskFieldsPatch = { workspace: next, project }
    const assigned = values.assignee
    if (assigned?.kind === "user" && assigned.userId !== me?.userId) {
      // Kept only when that person is a member of the new workspace too.
      const people = next
        ? await client
            .fetchQuery({ queryKey: qk.members.list(next.id), queryFn: () => listMembers(next.id) })
            .catch(() => [] as WorkspaceMember[])
        : []
      if (!people.some((m) => m.userId === assigned.userId)) {
        patch.assignee = null
        patch.assigneeUser = null
      }
    }
    onChange(patch)
  }
  const workspace: PropertyField = {
    key: "workspace",
    name: "Workspace",
    shortcut: PROPERTY_SHORTCUTS.workspace,
    emptyIcon: <LayersIcon className={ICON} />,
    emptyLabel: "Set workspace",
    disabledReason: locked,
    value: values.workspace ? { icon: <LayersIcon className={ICON} />, label: values.workspace.name } : null,
    picker: {
      placeholder: "Move to workspace…",
      selected: [workspaceId ?? ""],
      options: [
        { value: "", label: "No workspace", icon: <MinusIcon className={ICON} /> },
        ...filable.map((w) => ({ value: w.id, label: w.name, icon: <LayersIcon className={ICON} /> })),
      ],
      onSelect: (id) => {
        const w = filable.find((x) => x.id === id)
        void moveTo(w ? { id: w.id, hash: w.hash, name: w.name } : null)
      },
    },
  }

  // -- Project ---------------------------------------------------------------
  const projectChoices = projectPlaces.flatMap((w, i) =>
    (projectLists[i]?.data ?? []).map((p) => ({
      place: { id: w.id, hash: w.hash, name: w.name },
      project: { id: p.id, hash: p.hash, name: p.name },
    })),
  )
  // Two workspaces may each hold an "api": the heading says whose it is.
  const groupOf = (w: { id: string; name: string }) =>
    w.id === current?.id ? `${w.name} · current` : w.id === workspaceId ? `${w.name} · selected` : w.name
  const project: PropertyField = {
    key: "project",
    name: "Project",
    shortcut: PROPERTY_SHORTCUTS.project,
    emptyIcon: <FolderIcon className={ICON} />,
    emptyLabel: "Set project",
    disabledReason: locked ?? (filable.length === 0 ? "No workspace you can add tasks to" : undefined),
    value: values.project ? { icon: <FolderIcon className={ICON} />, label: values.project.name } : null,
    picker: {
      placeholder: "Set project…",
      loading: projectLists.length > 0 && projectLists.every((q) => q.isPending),
      selected: [values.project?.id ?? ""],
      options: [
        { value: "", label: "No project", icon: <MinusIcon className={ICON} /> },
        ...projectChoices.map(({ place, project: p }) => ({
          value: p.id,
          label: p.name,
          icon: <FolderIcon className={ICON} />,
          group: groupOf(place),
          keywords: [place.name],
        })),
      ],
      onSelect: (id) => {
        if (id === (values.project?.id ?? "")) return
        const choice = projectChoices.find((c) => c.project.id === id)
        if (!choice) return onChange({ project: null })
        if (choice.place.id === workspaceId) onChange({ project: choice.project })
        else void moveTo(choice.place, choice.project)
      },
    },
  }

  // -- Assignee --------------------------------------------------------------
  const people = members.data ?? []
  const assigneeValue = !values.assignee ? "" : values.assignee.kind === "agent" ? "agent" : `user:${values.assignee.userId}`
  const personOf = (userId: string): TaskPerson | null => {
    const m = people.find((x) => x.userId === userId)
    if (m) return { id: m.userId, name: m.name, login: m.login, avatarUrl: m.avatarUrl }
    if (me && userId === me.userId) return { id: me.userId, name: me.name, login: me.login, avatarUrl: me.avatarUrl }
    return values.assigneeUser?.id === userId ? values.assigneeUser : null
  }
  function firstUsableProvider(): HarnessChoice {
    return HARNESS_CHOICES.find((id) => cards?.[id] && !providerBlocker(cards[id])) ?? "claude"
  }
  const assigneeOptions: PickerOption[] = [
    { value: "", label: "Unassigned", icon: <UserRoundIcon className={ICON} /> },
    ...(me
      ? [
          {
            value: `user:${me.userId}`,
            label: "Assign to me",
            icon: <Avatar person={me} />,
            keywords: [me.name ?? "", me.login ?? "", "me"],
          },
        ]
      : []),
    ...people
      .filter((m) => m.userId !== me?.userId)
      .map((m) => ({
        value: `user:${m.userId}`,
        label: m.name ?? m.login,
        icon: <Avatar person={m} />,
        keywords: [m.login],
      })),
    { value: "agent", label: "AI agent", icon: <BotIcon className={ICON} />, hint: "runs on a schedule" },
  ]
  const agent = values.assignee?.kind === "agent" ? values.assignee : null
  const assigneePerson = values.assignee?.kind === "user" ? personOf(values.assignee.userId) : null
  const assignee: PropertyField = {
    key: "assignee",
    name: "Assignee",
    shortcut: PROPERTY_SHORTCUTS.assignee,
    emptyIcon: <UserRoundIcon className={ICON} />,
    emptyLabel: "Assign someone",
    disabledReason: locked ?? (workspaceId ? undefined : noWorkspace),
    value: agent
      ? { icon: <HarnessIcon harness={agent.provider} size={14} />, label: getHarness(agent.provider).name }
      : values.assignee?.kind === "user"
        ? {
            icon: assigneePerson ? <Avatar person={assigneePerson} /> : <UserRoundIcon className={ICON} />,
            label:
              values.assignee.userId === me?.userId
                ? (me?.name ?? me?.login ?? "Me")
                : (assigneePerson?.name ?? assigneePerson?.login ?? "Someone"),
          }
        : null,
    picker: {
      placeholder: "Assign to…",
      loading: members.isPending && workspaceId !== null,
      selected: [assigneeValue],
      options: assigneeOptions,
      onSelect: (value) => {
        if (value === assigneeValue) return
        if (value === "agent") {
          onChange({ assignee: { kind: "agent", provider: firstUsableProvider(), model: null }, assigneeUser: null })
        } else if (value.startsWith("user:")) {
          const userId = value.slice(5)
          onChange({ assignee: { kind: "user", userId }, assigneeUser: personOf(userId) })
        } else {
          onChange({ assignee: null, assigneeUser: null })
        }
      },
    },
  }

  // -- Labels ----------------------------------------------------------------
  const allLabels = [...new Map([...knownLabels, ...values.labels].map((l) => [l.toLowerCase(), l])).values()]
  const full = values.labels.length >= TASK_LABELS_MAX
  const labels: PropertyField = {
    key: "labels",
    name: "Labels",
    shortcut: PROPERTY_SHORTCUTS.labels,
    emptyIcon: <TagIcon className={ICON} />,
    emptyLabel: "Add labels",
    value:
      values.labels.length > 0
        ? {
            icon: <TagIcon className={ICON} />,
            label: values.labels.length > 2 ? `${values.labels.slice(0, 2).join(", ")} +${values.labels.length - 2}` : values.labels.join(", "),
          }
        : null,
    picker: {
      placeholder: "Add or find labels…",
      multiple: true,
      selected: values.labels,
      options: allLabels.map((l) => ({
        value: l,
        label: l,
        icon: <TagIcon className={ICON} />,
        disabledReason: full && !values.labels.includes(l) ? `At most ${TASK_LABELS_MAX}` : undefined,
      })),
      onSelect: (label) => onChange({ labels: toggleLabel(values.labels, label) }),
      onCreate: full ? undefined : (label) => onChange({ labels: toggleLabel(values.labels, label) }),
      createLabel: (q) => `Create label “${q}”`,
    },
  }

  // -- Due date --------------------------------------------------------------
  const shortcuts = dueDateShortcuts()
  const dueDate: PropertyField = {
    key: "dueDate",
    name: "Due date",
    shortcut: PROPERTY_SHORTCUTS.dueDate,
    emptyIcon: <CalendarIcon className={ICON} />,
    emptyLabel: "Set due date",
    value: values.dueDate ? { icon: <CalendarIcon className={ICON} />, label: formatDueDate(values.dueDate) } : null,
    picker: {
      placeholder: "Set due date…",
      selected: [shortcuts.find((s) => s.day === values.dueDate)?.key ?? (values.dueDate ? "" : "none")],
      options: [
        { value: "none", label: "No due date", icon: <MinusIcon className={ICON} /> },
        ...shortcuts.map((s) => ({
          value: s.key,
          label: s.label,
          icon: <CalendarIcon className={ICON} />,
          hint: weekdayAndDay(s.day),
        })),
      ],
      onSelect: (key) => onChange({ dueDate: key === "none" ? null : (shortcuts.find((s) => s.key === key)?.day ?? null) }),
      footer: (close) => (
        <label className="text-muted-foreground flex items-center gap-2 text-xs">
          Custom
          <input
            type="date"
            aria-label="Custom due date"
            defaultValue={values.dueDate ?? ""}
            onChange={(e) => {
              if (!e.target.value) return
              onChange({ dueDate: e.target.value })
              close()
            }}
            className="bg-muted/40 text-foreground focus-visible:ring-ring h-7 flex-1 rounded-md border px-2 text-xs outline-none focus-visible:ring-2"
          />
        </label>
      ),
    },
  }

  return { status, priority, workspace, project, assignee, labels, dueDate }
}

/** The fields in the order the panel lists them, and which group each sits in. */
export const ROW_ORDER: readonly (PropertyKey | "divider")[] = [
  "status",
  "priority",
  "divider",
  "workspace",
  "project",
  "assignee",
  "labels",
  "dueDate",
]

/** The first of the panel's fields the task still needs, to draw in the accent. */
export function nextToFill(missing: readonly ReadinessField[]): PropertyKey | null {
  const field = missing.find((f) => f !== "plan")
  return (field as PropertyKey | undefined) ?? null
}
