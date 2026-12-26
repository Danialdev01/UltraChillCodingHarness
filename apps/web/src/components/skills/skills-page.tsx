"use client"

import * as React from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ChevronRightIcon,
  FileIcon,
  FileUpIcon,
  FolderIcon,
  FolderOpenIcon,
  Loader2Icon,
  MessageSquareIcon,
  PencilIcon,
  PlusIcon,
  SearchIcon,
  ShieldCheckIcon,
  TrashIcon,
} from "lucide-react"

import { ConfirmDialog } from "@/components/confirm-dialog"
import { InlineError } from "@/components/layout/inline-error"
import { Outcome, useOutcome } from "@/components/settings-outcome"
import { SkillDialog } from "@/components/skill-dialog"
import { AuditBadge } from "@/components/skills/skill-badges"
import { UsageBars } from "@/components/skills/usage-bars"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { NativeSelect } from "@/components/ui/native-select"
import { Segmented } from "@/components/ui/segmented"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { leaveStarter } from "@/lib/composer-starter"
import { qk } from "@/lib/query-keys"
import { projectHref } from "@/lib/sections"
import {
  AUDIT_POLL_MS,
  auditAllSkills,
  auditPending,
  deleteSkill,
  fetchSkill,
  fetchSkills,
  importSkill,
  openSkillsChat,
  setSkillEnabled,
  type SkillSummary,
  type SkillsData,
} from "@/lib/skills-api"
import { formatBytes, relativeTime } from "@/lib/stats-format"
import { useTransitionRouter } from "@/lib/view-transitions"
import { cn } from "@/lib/utils"

/** A SKILL.md is text; anything much bigger than the server's limit is not one. */
const IMPORT_MAX_BYTES = 128 * 1024

type Filter = "all" | "on" | "off"
type Sort = "used" | "recent" | "name"

/** What "New skill" opens the chat's box with. */
const NEW_SKILL_STARTER = "Create a skill that "

/**
 * Settings → Skills: each skill is a folder, built and changed in one shared
 * chat and checked before sessions may use it.
 *
 * The figures, then the folders: each with its switch, its `/word`, how it
 * is used and where its audit stands. A folder opens in place to show its
 * files, or beside the chat to work on them.
 */
export function SkillsPage() {
  const queryClient = useQueryClient()
  const { busy, error, done, run } = useOutcome()
  const router = useTransitionRouter()
  const query = useQuery({
    queryKey: qk.skills.all,
    queryFn: fetchSkills,
    refetchInterval: (state) => (auditPending(state.state.data?.skills) ? AUDIT_POLL_MS : false),
  })
  const skills = query.data?.skills ?? null
  const limit = query.data?.limit ?? null
  const starters = query.data?.starters?.filter((starter) => !skills?.some((skill) => skill.name === starter.name))
  const loadError = query.error ? (query.error instanceof Error ? query.error.message : String(query.error)) : null

  /** The skill being edited, `"new"` for one written by hand, null when the dialog is shut. */
  const [editing, setEditing] = React.useState<string | null>(null)
  const [deleting, setDeleting] = React.useState<SkillSummary | null>(null)
  /** Ids whose switch is saving, for their own spinner. */
  const [toggling, setToggling] = React.useState<ReadonlySet<string>>(new Set())
  const [filter, setFilter] = React.useState<Filter>("all")
  const [sort, setSort] = React.useState<Sort>("used")
  const [search, setSearch] = React.useState("")
  const fileInput = React.useRef<HTMLInputElement>(null)

  const refresh = React.useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: qk.skills.all })
  }, [queryClient])

  /** Optimistic: the switch moves at once and moves back if the server says no. */
  async function toggle(skill: SkillSummary, enabled: boolean) {
    const key = qk.skills.all
    const previous = queryClient.getQueryData<SkillsData>(key)
    queryClient.setQueryData<SkillsData>(key, (data) =>
      data ? { ...data, skills: data.skills.map((s) => (s.id === skill.id ? { ...s, enabled } : s)) } : data,
    )
    setToggling((ids) => new Set(ids).add(skill.id))
    try {
      await setSkillEnabled(skill.id, enabled)
    } catch (e) {
      if (previous) queryClient.setQueryData(key, previous)
      void run(async () => {
        throw e
      })
    } finally {
      setToggling((ids) => {
        const next = new Set(ids)
        next.delete(skill.id)
        return next
      })
    }
  }

  async function onImport(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ""
    if (!file) return
    await run(async () => {
      if (file.size > IMPORT_MAX_BYTES) throw new Error("That file is too large to be a SKILL.md.")
      const created = await importSkill(await file.text(), file.name)
      await refresh()
      return `Imported ${created.name}.`
    })
  }

  /** To the skills chat: with words to start a new skill, or with a skill's folder open. */
  async function goToChat(to: { starter?: string; folder?: string } = {}) {
    await run(async () => {
      const chat = await openSkillsChat()
      // The first ask makes the workspace: the shell has not heard of it.
      void queryClient.invalidateQueries({ queryKey: qk.bootstrap() })
      if (to.starter) leaveStarter(chat.sessionHash, to.starter)
      const href = projectHref(chat.workspaceHash, "skills", chat.projectHash, chat.sessionHash)
      router.push(to.folder ? `${href}?view=files&folder=${encodeURIComponent(to.folder)}` : href)
      return "Opening the skills chat."
    })
  }

  const full = limit !== null && skills !== null && skills.length >= limit

  const shown = React.useMemo(() => {
    if (!skills) return null
    const needle = search.trim().toLowerCase()
    const kept = skills.filter(
      (s) =>
        (filter === "all" || (filter === "on") === s.enabled) &&
        (!needle || s.name.includes(needle) || s.description.toLowerCase().includes(needle)),
    )
    const last = (s: SkillSummary) => (s.usage.lastUsedAt ? Date.parse(s.usage.lastUsedAt) : 0)
    return kept.sort((a, b) =>
      sort === "name"
        ? a.name.localeCompare(b.name)
        : sort === "recent"
          ? last(b) - last(a) || a.name.localeCompare(b.name)
          : b.usage.recent - a.usage.recent || b.usage.total - a.usage.total || a.name.localeCompare(b.name),
    )
  }, [skills, filter, sort, search])

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="min-w-0 max-w-xl">
          <h1 className="text-lg font-semibold tracking-tight">Skills</h1>
          <p className="text-muted-foreground mt-1 text-sm text-pretty">
            Folders of instructions the AI picks up when a task calls for them. Build and change them in the skills
            chat; each is checked before sessions can use it.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={fileInput}
            type="file"
            accept=".md,text/markdown,text/plain"
            className="sr-only"
            tabIndex={-1}
            aria-hidden
            onChange={(e) => void onImport(e)}
          />
          <Button variant="outline" size="sm" disabled={busy || full} onClick={() => fileInput.current?.click()}>
            <FileUpIcon />
            Import SKILL.md
          </Button>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => void goToChat()}>
            <MessageSquareIcon />
            Open skills chat
          </Button>
          <Button size="sm" disabled={busy || full} onClick={() => void goToChat({ starter: NEW_SKILL_STARTER })}>
            <PlusIcon />
            New skill
          </Button>
        </div>
      </header>

      <SkillStats skills={skills} limit={limit} />

        <section aria-labelledby="skills-library" className="bg-card min-w-0 rounded-xl border">
          <div className="flex flex-col gap-3 border-b px-4 py-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 id="skills-library" className="text-sm font-semibold">
                Library
              </h2>
              <Button
                variant="ghost"
                size="sm"
                className="ml-auto"
                disabled={busy || !skills?.length}
                onClick={() =>
                  void run(async () => {
                    const { queued } = await auditAllSkills()
                    await refresh()
                    return `Checking ${queued} ${queued === 1 ? "skill" : "skills"} again.`
                  })
                }
              >
                <ShieldCheckIcon />
                Audit all
              </Button>
              <Segmented<Filter>
                size="sm"
                aria-label="Show"
                value={filter}
                onChange={setFilter}
                options={[
                  { value: "all", label: "All" },
                  { value: "on", label: "On" },
                  { value: "off", label: "Off" },
                ]}
              />
            </div>
            <div className="flex items-center gap-2">
              <label className="border-input focus-within:border-ring focus-within:ring-ring/50 flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg border px-2.5 focus-within:ring-2 dark:bg-input/30">
                <SearchIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden />
                <span className="sr-only">Search skills</span>
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search by name or description"
                  className="placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-sm outline-none"
                />
              </label>
              <div className="w-36 shrink-0">
                <NativeSelect id="skills-sort" value={sort} onChange={(v) => setSort(v as Sort)}>
                  <option value="used">Most used</option>
                  <option value="recent">Recently used</option>
                  <option value="name">Name</option>
                </NativeSelect>
              </div>
            </div>
          </div>

          {loadError ? (
            <div className="p-4">
              <InlineError>{loadError}</InlineError>
            </div>
          ) : !shown ? (
            <ul className="grid gap-3 p-3 sm:grid-cols-2">
              {[0, 1, 2, 3].map((i) => (
                <li key={i} className="rounded-lg border p-3">
                  <div className="flex items-center gap-3">
                    <Skeleton className="size-9 rounded-lg" />
                    <Skeleton className="h-3.5 w-32" />
                  </div>
                  <Skeleton className="mt-3 h-3 w-full" />
                  <Skeleton className="mt-2 h-5 w-40" />
                </li>
              ))}
            </ul>
          ) : skills!.length === 0 ? (
            <div className="flex flex-col items-start gap-3 px-5 py-8">
              <p className="text-sm font-medium">No skills yet</p>
              <p className="text-muted-foreground max-w-md text-sm text-pretty">
                Tell the skills chat what you want, for example &quot;based on this video URL, make a skill&quot; or
                &quot;add this GitHub skill&quot;. You can also import a SKILL.md from Claude Code or Codex.
              </p>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" disabled={busy} onClick={() => void goToChat({ starter: NEW_SKILL_STARTER })}>
                  <PlusIcon />
                  New skill
                </Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditing("new")}>
                  <PencilIcon />
                  Write one by hand
                </Button>
              </div>
            </div>
          ) : shown.length === 0 ? (
            <p className="text-muted-foreground px-4 py-6 text-sm">No skills match.</p>
          ) : (
            <ul className="grid items-start gap-3 p-3 sm:grid-cols-2">
              {shown.map((skill) => (
                <SkillFolder
                  key={skill.id}
                  skill={skill}
                  defaultMode={query.data?.usageMode ?? "auto"}
                  busy={busy}
                  saving={toggling.has(skill.id)}
                  onToggle={(next) => void toggle(skill, next)}
                  onOpen={() => void goToChat({ folder: skill.name })}
                  onEdit={() => setEditing(skill.id)}
                  onDelete={() => setDeleting(skill)}
                />
              ))}
            </ul>
          )}

          {starters && starters.length > 0 && (
            <section aria-labelledby="starter-skills" className="border-t px-4 pt-4">
              <h3 id="starter-skills" className="text-sm font-semibold">Starter skills</h3>
              <ul className="divide-y">
                {starters.map(({ name, description, skillMd }) => (
                  <li key={name} className="flex items-center justify-between gap-3 py-3">
                    <div className="min-w-0">
                      <p className="font-mono text-xs font-medium wrap-anywhere">{name}</p>
                      <p className="text-muted-foreground mt-1 text-sm">{description}</p>
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      aria-label={`Add ${name}`}
                      disabled={busy || full}
                      onClick={() => void run(async () => {
                        const created = await importSkill(skillMd, "SKILL.md")
                        await refresh()
                        return `Added ${created.name}.`
                      })}
                    >
                      <PlusIcon />
                      Add
                    </Button>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {(error || done) && (
            <div className="border-t px-4 pb-3">
              <Outcome error={error} done={done} />
            </div>
          )}
        </section>

      <SkillDialog
        open={editing !== null}
        onOpenChange={(open) => !open && setEditing(null)}
        skillId={editing === "new" ? null : editing}
        onSaved={(message) => {
          void refresh()
          if (editing && editing !== "new") void queryClient.invalidateQueries({ queryKey: qk.skills.one(editing) })
          void run(async () => message)
        }}
      />
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        title={`Delete ${deleting?.name ?? "skill"}?`}
        description="The AI stops seeing it from its next turn, and its usage history goes with it. This cannot be undone."
        onConfirm={async () => {
          if (!deleting) return
          const name = deleting.name
          await deleteSkill(deleting.id)
          await refresh()
          void run(async () => `Deleted ${name}.`)
        }}
      />
    </div>
  )
}

/**
 * The page's figures, in one strip: how many are on, how often they were
 * used this month (with the month as bars), and which one carries the most.
 */
function SkillStats({ skills, limit }: { skills: SkillSummary[] | null; limit: number | null }) {
  const daily = React.useMemo(() => {
    if (!skills?.length) return Array.from({ length: 30 }, () => 0)
    const days = skills[0]!.usage.daily.length
    return Array.from({ length: days }, (_, i) => skills.reduce((sum, s) => sum + (s.usage.daily[i] ?? 0), 0))
  }, [skills])
  const recent = skills?.reduce((sum, s) => sum + s.usage.recent, 0) ?? 0
  const enabled = skills?.filter((s) => s.enabled).length ?? 0
  const top = skills?.reduce<SkillSummary | null>((best, s) => (s.usage.recent > (best?.usage.recent ?? 0) ? s : best), null) ?? null

  return (
    <dl className="bg-card grid divide-y rounded-xl border sm:grid-cols-[1fr_1.6fr_1.4fr] sm:divide-x sm:divide-y-0">
      <Figure label="Enabled">
        {skills ? (
          <>
            <span className="text-2xl font-semibold tabular-nums">{enabled}</span>
            <span className="text-muted-foreground text-sm tabular-nums">
              {" "}
              of {skills.length}
              {limit !== null && <span className="text-text-subtle"> · max {limit}</span>}
            </span>
          </>
        ) : (
          <Skeleton className="h-7 w-16" />
        )}
      </Figure>
      <Figure label="Uses, last 30 days">
        {skills ? (
          <div className="flex items-end justify-between gap-4">
            <span className="text-2xl font-semibold tabular-nums">{recent}</span>
            <UsageBars daily={daily} height={28} className="mb-1" />
          </div>
        ) : (
          <Skeleton className="h-7 w-full" />
        )}
      </Figure>
      <Figure label="Most used">
        {!skills ? (
          <Skeleton className="h-7 w-32" />
        ) : top ? (
          <div className="flex min-w-0 items-baseline gap-2">
            <span className="truncate font-mono text-sm font-medium">{top.name}</span>
            <span className="text-muted-foreground shrink-0 text-xs tabular-nums">{top.usage.recent} uses</span>
          </div>
        ) : (
          <span className="text-muted-foreground text-sm">Nothing used yet</span>
        )}
      </Figure>
    </dl>
  )
}

function Figure({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col justify-between gap-2 px-4 py-3.5">
      <dt className="text-muted-foreground text-xs">{label}</dt>
      <dd className="flex min-h-8 min-w-0 items-end">{children}</dd>
    </div>
  )
}

/** One skill as a folder: what it is, how it is used, and what is in it. */
function SkillFolder({
  skill,
  defaultMode,
  busy,
  saving,
  onToggle,
  onOpen,
  onEdit,
  onDelete,
}: {
  skill: SkillSummary
  defaultMode: SkillsData["usageMode"]
  busy: boolean
  saving: boolean
  onToggle: (enabled: boolean) => void
  onOpen: () => void
  onEdit: () => void
  onDelete: () => void
}) {
  const [expanded, setExpanded] = React.useState(false)
  const { usage } = skill
  const used = usage.total > 0
  const mode = skill.usageMode ?? defaultMode
  const contentsId = React.useId()
  const Folder = expanded ? FolderOpenIcon : FolderIcon
  return (
    <li className="bg-background flex min-w-0 flex-col rounded-lg border">
      <div className="flex items-start gap-3 p-3 pb-2">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={contentsId}
          onClick={() => setExpanded((open) => !open)}
          className="focus-visible:ring-focus-ring flex min-w-0 flex-1 items-start gap-3 rounded-md text-left outline-none focus-visible:ring-2"
        >
          <span
            className={cn(
              "flex size-9 shrink-0 items-center justify-center rounded-lg",
              skill.enabled ? "bg-ucch-active-bg text-ucch-active" : "bg-muted text-muted-foreground",
            )}
            aria-hidden
          >
            <Folder className="size-5" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-1">
              <span className={cn("truncate font-mono text-sm font-medium", !skill.enabled && "text-muted-foreground")}>
                {skill.name}
              </span>
              <ChevronRightIcon
                className={cn("text-muted-foreground size-3.5 shrink-0", expanded && "rotate-90")}
                aria-hidden
              />
            </span>
            <span className="text-muted-foreground mt-0.5 line-clamp-2 text-xs leading-relaxed">{skill.description}</span>
          </span>
        </button>
        <div className="flex w-10 shrink-0 items-center justify-end pt-1">
          {saving ? (
            <Loader2Icon className="text-muted-foreground size-4 animate-spin" aria-label="Saving" />
          ) : (
            <Switch
              checked={skill.enabled}
              aria-label={`${skill.enabled ? "Turn off" : "Turn on"} ${skill.name}`}
              onCheckedChange={onToggle}
            />
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 px-3">
        <AuditBadge status={skill.auditStatus} />
        {skill.trigger && (
          <Badge tone="active" className="font-mono">
            /{skill.trigger}
          </Badge>
        )}
        <Badge tone="outline">{mode === "auto" ? "Auto" : "Permission"}</Badge>
        <span className="text-muted-foreground text-2xs tabular-nums">
          {skill.fileCount} {skill.fileCount === 1 ? "file" : "files"}
        </span>
      </div>

      {skill.auditStatus === "flagged" && (
        <button type="button" onClick={onEdit} className="text-warning self-start px-3 pt-2 text-left text-xs underline">
          {skill.findings.length} {skill.findings.length === 1 ? "finding" : "findings"}: review before sessions can use it
        </button>
      )}

      <div id={contentsId} hidden={!expanded} className="mt-2 border-t px-3 py-2">
        {expanded && <FolderContents skill={skill} />}
      </div>

      <div className="mt-2 flex items-center gap-2 border-t py-1.5 pr-1.5 pl-3">
        <div className="flex min-w-0 flex-1 items-center gap-2" title={`${usage.total} uses in all`}>
          <UsageBars daily={usage.daily} muted={!skill.enabled} height={14} className="max-[420px]:hidden" />
          <span className="text-muted-foreground truncate text-2xs tabular-nums">
            {used ? `${usage.recent} in 30d · ${relativeTime(usage.lastUsedAt ?? undefined)}` : "Not used yet"}
          </span>
        </div>
        <Button variant="ghost" size="sm" disabled={busy} aria-label={`Open folder ${skill.name}`} onClick={onOpen}>
          <FolderOpenIcon />
          Open folder
        </Button>
        <Button variant="ghost" size="icon-sm" disabled={busy} aria-label={`Edit ${skill.name}`} onClick={onEdit}>
          <PencilIcon />
        </Button>
        <Button variant="ghost" size="icon-sm" disabled={busy} aria-label={`Delete ${skill.name}`} onClick={onDelete}>
          <TrashIcon />
        </Button>
      </div>
    </li>
  )
}

/** The folder's files, read when it is first opened. */
function FolderContents({ skill }: { skill: SkillSummary }) {
  const { data, error } = useQuery({ queryKey: qk.skills.one(skill.id), queryFn: () => fetchSkill(skill.id) })
  if (error) return <InlineError>{error instanceof Error ? error.message : String(error)}</InlineError>
  if (!data) return <Skeleton className="h-3.5 w-40" />
  return (
    <ul className="flex flex-col gap-1">
      {data.files.map((file) => (
        <li key={file.path} className="flex min-w-0 items-center gap-2 text-xs">
          <FileIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1 truncate font-mono">{file.path}</span>
          <span className="text-muted-foreground shrink-0 text-2xs tabular-nums">{formatBytes(file.size)}</span>
        </li>
      ))}
    </ul>
  )
}
