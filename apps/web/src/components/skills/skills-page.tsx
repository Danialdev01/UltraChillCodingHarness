"use client"

import * as React from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  FileUpIcon,
  Loader2Icon,
  PencilIcon,
  PlusIcon,
  SearchIcon,
  SparklesIcon,
  TrashIcon,
} from "lucide-react"

import { ConfirmDialog } from "@/components/confirm-dialog"
import { InlineError } from "@/components/layout/inline-error"
import { Outcome, useOutcome } from "@/components/settings-outcome"
import { SkillDialog } from "@/components/skill-dialog"
import { SkillScout } from "@/components/skills/skill-scout"
import { UsageBars } from "@/components/skills/usage-bars"
import { Button } from "@/components/ui/button"
import { NativeSelect } from "@/components/ui/native-select"
import { Segmented } from "@/components/ui/segmented"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { qk } from "@/lib/query-keys"
import { deleteSkill, fetchSkills, importSkill, setSkillEnabled, type SkillSummary, type SkillsData } from "@/lib/skills-api"
import { relativeTime } from "@/lib/stats-format"
import { cn } from "@/lib/utils"

/** A SKILL.md is text; anything much bigger than the server's limit is not one. */
const IMPORT_MAX_BYTES = 128 * 1024

type Filter = "all" | "on" | "off"
type Sort = "used" | "recent" | "name"

/**
 * Settings → Skills: the instruction packs the AI uses on its own judgement.
 *
 * Three things on one page, in the order a person needs them: how the
 * skills are doing (a strip of figures), the library itself (each skill with
 * its switch and how often sessions load it), and beside it the scout -- a
 * chat that researches skills worth adding and drafts them, ready to add.
 * Every session lists the enabled skills by name and description and loads
 * one's instructions only when a task calls for it; a load is a use.
 */
export function SkillsPage() {
  const queryClient = useQueryClient()
  const { busy, error, done, run } = useOutcome()
  const query = useQuery({ queryKey: qk.skills.all, queryFn: fetchSkills })
  const skills = query.data?.skills ?? null
  const limit = query.data?.limit ?? null
  const starters = query.data?.starters?.filter((starter) => !skills?.some((skill) => skill.name === starter.name))
  const loadError = query.error ? (query.error instanceof Error ? query.error.message : String(query.error)) : null

  /** The skill being edited, `"new"` for a new one, null when the dialog is shut. */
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
            Instructions the AI picks up on its own when a task calls for them. Sessions see each enabled skill&apos;s
            name and description, and load the rest only when they use it.
          </p>
        </div>
        <div className="flex items-center gap-2">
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
          <Button size="sm" disabled={busy || full} onClick={() => setEditing("new")}>
            <PlusIcon />
            New skill
          </Button>
        </div>
      </header>

      <SkillStats skills={skills} limit={limit} />

      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(320px,380px)]">
        <section aria-labelledby="skills-library" className="bg-card min-w-0 rounded-xl border">
          <div className="flex flex-col gap-3 border-b px-4 py-3">
            <div className="flex items-center justify-between gap-3">
              <h2 id="skills-library" className="text-sm font-semibold">
                Library
              </h2>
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
            <ul className="divide-y">
              {[0, 1, 2].map((i) => (
                <li key={i} className="flex items-center gap-3 px-4 py-3.5">
                  <Skeleton className="size-9 rounded-lg" />
                  <div className="flex-1">
                    <Skeleton className="h-3.5 w-40" />
                    <Skeleton className="mt-2 h-3 w-64" />
                  </div>
                  <Skeleton className="h-5 w-24" />
                </li>
              ))}
            </ul>
          ) : skills!.length === 0 ? (
            <div className="flex flex-col items-start gap-3 px-5 py-8">
              <p className="text-sm font-medium">No skills yet</p>
              <p className="text-muted-foreground max-w-sm text-sm">
                Write one, import a SKILL.md from Claude Code or Codex, or ask the scout what would help with your work.
              </p>
            </div>
          ) : shown.length === 0 ? (
            <p className="text-muted-foreground px-4 py-6 text-sm">No skills match.</p>
          ) : (
            <ul className="divide-y">
              {shown.map((skill) => (
                <SkillRow
                  key={skill.id}
                  skill={skill}
                  busy={busy}
                  saving={toggling.has(skill.id)}
                  onToggle={(next) => void toggle(skill, next)}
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

        <SkillScout
          existing={skills?.map((s) => s.name) ?? []}
          full={full}
          onAdded={(name) => {
            void refresh()
            void run(async () => `Added ${name}.`)
          }}
        />
      </div>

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

/** One skill: what it is, how much it is used, and its switch. */
function SkillRow({
  skill,
  busy,
  saving,
  onToggle,
  onEdit,
  onDelete,
}: {
  skill: SkillSummary
  busy: boolean
  saving: boolean
  onToggle: (enabled: boolean) => void
  onEdit: () => void
  onDelete: () => void
}) {
  const { usage } = skill
  const used = usage.total > 0
  return (
    <li className="group/skill hover:bg-muted/30 flex items-center gap-3 px-4 py-3.5 transition-colors">
      <div
        className={cn(
          "flex size-9 shrink-0 items-center justify-center rounded-lg border",
          skill.enabled ? "bg-ucch-active-bg text-ucch-active border-transparent" : "text-muted-foreground",
        )}
        aria-hidden
      >
        <SparklesIcon className="size-4" />
      </div>

      <div className="min-w-0 flex-1">
        <button
          type="button"
          onClick={onEdit}
          disabled={busy}
          className={cn(
            "block max-w-full truncate text-left font-mono text-sm font-medium hover:underline",
            !skill.enabled && "text-muted-foreground",
          )}
        >
          {skill.name}
        </button>
        <p className="text-muted-foreground mt-0.5 line-clamp-2 text-xs leading-relaxed" title={skill.description}>
          {skill.description}
        </p>
        {/* On a narrow screen the usage column folds into a line here. */}
        <p className="text-text-subtle mt-1 text-2xs tabular-nums md:hidden">
          {used ? `${usage.recent} uses in 30 days · last ${relativeTime(usage.lastUsedAt ?? undefined)}` : "Not used yet"}
        </p>
      </div>

      <div className="hidden w-32 shrink-0 flex-col items-end gap-1 md:flex" title={`${usage.total} uses in all`}>
        <UsageBars daily={usage.daily} muted={!skill.enabled} />
        <span className="text-muted-foreground text-2xs tabular-nums">
          {used ? (
            <>
              <span className="text-foreground font-medium">{usage.recent}</span> in 30d · {relativeTime(usage.lastUsedAt ?? undefined)}
            </>
          ) : (
            "Not used yet"
          )}
        </span>
      </div>

      <div className="flex shrink-0 items-center opacity-100 transition-opacity md:opacity-0 md:group-hover/skill:opacity-100 md:group-focus-within/skill:opacity-100">
        <Button variant="ghost" size="icon-sm" disabled={busy} aria-label={`Edit ${skill.name}`} onClick={onEdit}>
          <PencilIcon />
        </Button>
        <Button variant="ghost" size="icon-sm" disabled={busy} aria-label={`Delete ${skill.name}`} onClick={onDelete}>
          <TrashIcon />
        </Button>
      </div>

      <div className="flex w-10 shrink-0 items-center justify-end">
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
    </li>
  )
}
