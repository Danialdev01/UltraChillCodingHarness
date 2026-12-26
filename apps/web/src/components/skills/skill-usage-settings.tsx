"use client"

import * as React from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { FolderIcon, Loader2Icon } from "lucide-react"
import type { SkillUsageMode } from "@ucch/protocol/plain"

import { InlineError } from "@/components/layout/inline-error"
import { SettingsRow, SettingsSection } from "@/components/layout/settings-section"
import { Segmented } from "@/components/ui/segmented"
import { Skeleton } from "@/components/ui/skeleton"
import { qk } from "@/lib/query-keys"
import { fetchSkills, setSkillUsageMode, type SkillsData } from "@/lib/skills-api"

const EXPLAINED: Record<SkillUsageMode, string> = {
  auto: "Auto: the AI uses a skill whenever a task calls for it.",
  permission: "Permission: the AI asks you first, once per use, per session, or for good.",
}

/** The account's default for how skills are used; one skill may say otherwise. */
export function SkillUsageSettings() {
  const client = useQueryClient()
  const { data, error: loadError } = useQuery({ queryKey: qk.skills.all, queryFn: fetchSkills })
  const [saving, setSaving] = React.useState<SkillUsageMode | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const mode = saving ?? data?.usageMode ?? "auto"

  async function save(next: SkillUsageMode) {
    if (next === mode) return
    setSaving(next)
    setError(null)
    try {
      const saved = await setSkillUsageMode(next)
      client.setQueryData<SkillsData>(qk.skills.all, (current) => (current ? { ...current, usageMode: saved.usageMode } : current))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(null)
    }
  }

  return (
    <SettingsSection
      icon={FolderIcon}
      title="Skill use"
      description="The default for every skill. A skill can override it from its own editor."
    >
      <SettingsRow
        label="When a task matches a skill"
        description={
          <>
            <p>{EXPLAINED.auto}</p>
            <p>{EXPLAINED.permission}</p>
          </>
        }
      >
        {saving && <Loader2Icon className="text-muted-foreground size-4 animate-spin" aria-label="Saving" />}
        {data ? (
          <Segmented<SkillUsageMode>
            aria-label="How skills are used"
            value={mode}
            onChange={(next) => void save(next)}
            disabled={saving !== null}
            options={[
              { value: "auto", label: "Auto" },
              { value: "permission", label: "Permission" },
            ]}
          />
        ) : loadError ? null : (
          <Skeleton className="h-8 w-40" />
        )}
      </SettingsRow>
      {(error || loadError) && (
        <div className="px-4 py-3">
          <InlineError>{error ?? "Could not load your skill settings."}</InlineError>
        </div>
      )}
    </SettingsSection>
  )
}
