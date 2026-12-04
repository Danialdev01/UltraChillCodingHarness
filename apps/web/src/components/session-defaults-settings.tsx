"use client"

import * as React from "react"
import { useQueryClient } from "@tanstack/react-query"
import { CheckIcon, Loader2Icon, SparklesIcon } from "lucide-react"

import { SettingsSection } from "@/components/layout/settings-section"
import { ModelSelect, useModels } from "@/components/model-picker"
import { useProviders } from "@/components/provider-picker"
import { Label } from "@/components/ui/label"
import { NativeSelect } from "@/components/ui/native-select"
import { Skeleton } from "@/components/ui/skeleton"
import type { ProviderId } from "@/lib/providers-api"
import { qk } from "@/lib/query-keys"
import type { SessionDefaults } from "@/lib/session-defaults"
import type { Workspace } from "@/lib/session"
import { fetchHarnessSettings, setAgentSettings } from "@/lib/workspace-api"

const HARNESSES: { id: ProviderId; name: string }[] = [
  { id: "claude", name: "Claude Code" },
  { id: "codex", name: "Codex" },
  { id: "native", name: "Custom" },
]

/** The value the selects use for "no workspace default". */
const UNSET = ""

/**
 * Workspace Settings -> General: which harness and model a new session in
 * the workspace opens on.
 *
 * A preselection for every member, kept with the workspace's other
 * settings. The New session dialog starts on it and the chat opens on it,
 * and anyone can still switch per session. Left unset, each person's own
 * default applies (Settings -> AI Provider). Only those who manage the
 * workspace's settings can change it.
 */
export function SessionDefaultsSettings({ workspace }: { workspace: Workspace }) {
  const manages = workspace.permissions.includes("credentials.manage")
  const queryClient = useQueryClient()
  const { cards } = useProviders()
  const { models: customModels } = useModels()
  const [defaults, setDefaults] = React.useState<SessionDefaults | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [saving, setSaving] = React.useState(false)
  const [saved, setSaved] = React.useState(false)

  React.useEffect(() => {
    let live = true
    fetchHarnessSettings(workspace.id).then(
      (settings) => live && setDefaults(settings.agent.newSessions),
      (e: unknown) => live && setError(e instanceof Error ? e.message : String(e)),
    )
    return () => {
      live = false
    }
  }, [workspace.id])

  async function save(next: SessionDefaults) {
    const before = defaults
    setDefaults(next)
    setSaving(true)
    setSaved(false)
    setError(null)
    try {
      const settings = await setAgentSettings(workspace.id, { newSessions: next })
      setDefaults(settings.agent.newSessions)
      // The composer and the New session dialog read it through this key.
      queryClient.setQueryData(qk.workspaceSettings(workspace.id), settings)
      setSaved(true)
    } catch (e) {
      setDefaults(before)
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  const provider = defaults?.provider ?? null
  // A CLI's own short list; Custom's is the OpenRouter catalogue.
  const cliModels = provider && provider !== "native" ? (cards?.[provider]?.models ?? []) : []
  const disabled = !manages || defaults === null || saving

  return (
    <SettingsSection
      icon={SparklesIcon}
      title="New sessions"
      description={
        <>
          The harness and model a new session in this workspace starts on, for every member. Anyone can still
          switch in the composer. Left on &ldquo;Each person&apos;s default&rdquo;, members start on their own
          choice from Settings → AI Provider.
          {!manages && " Only workspace admins can change it."}
        </>
      }
      bare
    >
      {defaults === null && !error ? (
        <div className="mt-4 grid max-w-xl gap-3 sm:grid-cols-2">
          <Skeleton className="h-14 rounded-lg" />
          <Skeleton className="h-14 rounded-lg" />
        </div>
      ) : (
        <div className="mt-4 grid max-w-xl gap-3 sm:grid-cols-2 sm:items-end">
          <div className="grid gap-1.5">
            <Label htmlFor="new-session-harness">Harness</Label>
            <NativeSelect
              id="new-session-harness"
              value={provider ?? UNSET}
              disabled={disabled}
              // A model belongs to its harness, so changing the harness clears it.
              onChange={(value) => void save({ provider: value ? (value as ProviderId) : null, model: null })}
            >
              <option value={UNSET}>Each person&apos;s default</option>
              {HARNESSES.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name}
                </option>
              ))}
            </NativeSelect>
          </div>

          {provider && (
            <div className="grid gap-1.5">
              <Label htmlFor="new-session-model">Model</Label>
              {provider === "native" ? (
                <ModelSelect
                  models={customModels}
                  value={defaults?.model ?? ""}
                  disabled={disabled}
                  onChange={(id) => void save({ provider, model: id })}
                />
              ) : (
                <NativeSelect
                  id="new-session-model"
                  value={defaults?.model ?? UNSET}
                  disabled={disabled}
                  onChange={(value) => void save({ provider, model: value || null })}
                >
                  <option value={UNSET}>The harness&apos;s first model</option>
                  {cliModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                  {/* A saved model the CLI no longer lists still shows as what is set. */}
                  {defaults?.model && !cliModels.some((m) => m.id === defaults.model) && (
                    <option value={defaults.model}>{defaults.model}</option>
                  )}
                </NativeSelect>
              )}
            </div>
          )}
        </div>
      )}

      <div className="mt-3 min-h-5 text-sm">
        {error ? (
          <p className="text-destructive">{error}</p>
        ) : saving ? (
          <Loader2Icon className="text-muted-foreground size-4 animate-spin" />
        ) : saved ? (
          <p className="text-ucch-active flex items-center gap-1.5">
            <CheckIcon className="size-4" />
            Saved.
          </p>
        ) : null}
      </div>
    </SettingsSection>
  )
}
