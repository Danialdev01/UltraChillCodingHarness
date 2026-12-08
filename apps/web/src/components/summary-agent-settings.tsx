"use client"

import * as React from "react"
import { BrainIcon, CheckIcon, Loader2Icon } from "lucide-react"

import { SettingsSection } from "@/components/layout/settings-section"
import { ModelSelect, useModels } from "@/components/model-picker"
import { useProviders } from "@/components/provider-picker"
import { Label } from "@/components/ui/label"
import { NativeSelect } from "@/components/ui/native-select"
import { Skeleton } from "@/components/ui/skeleton"

type SummaryProvider = "native" | "claude" | "codex"

interface SummaryAgent {
  provider: SummaryProvider | null
  model: string | null
}

const HARNESSES: { id: SummaryProvider; name: string }[] = [
  { id: "claude", name: "Claude Code" },
  { id: "codex", name: "Codex" },
  { id: "native", name: "Custom" },
]

/** The value the selects use for "follow the default". */
const UNSET = ""

/**
 * Settings → Preferences → Summary agent: the harness and model behind the
 * brain button in the Changes view, which writes a commit's summary and
 * description from its diff. Left on the default, it is the account's
 * default model on the native loop. A small, fast model is plenty.
 */
export function SummaryAgentSettings() {
  const { cards } = useProviders()
  const { models: customModels } = useModels()
  const [agent, setAgent] = React.useState<SummaryAgent | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [saving, setSaving] = React.useState(false)
  const [saved, setSaved] = React.useState(false)

  React.useEffect(() => {
    let live = true
    void (async () => {
      const response = await fetch("/api/settings", { credentials: "include" })
      if (!response.ok) throw new Error("Could not load settings.")
      const body = (await response.json()) as { summaryAgent?: SummaryAgent }
      if (live) setAgent(body.summaryAgent ?? { provider: null, model: null })
    })().catch((e: unknown) => live && setError(e instanceof Error ? e.message : String(e)))
    return () => {
      live = false
    }
  }, [])

  async function save(next: SummaryAgent) {
    const before = agent
    setAgent(next)
    setSaving(true)
    setSaved(false)
    setError(null)
    try {
      const response = await fetch("/api/settings/summary-agent", {
        method: "PUT",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(next),
      })
      const body = (await response.json().catch(() => ({}))) as { summaryAgent?: SummaryAgent; error?: string }
      if (!response.ok) throw new Error(body.error ?? `save failed: ${response.status}`)
      setAgent(body.summaryAgent ?? next)
      setSaved(true)
    } catch (e) {
      setAgent(before)
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  const provider = agent?.provider ?? null
  // A CLI's own short list; Custom's is the OpenRouter catalogue.
  const cliModels = provider && provider !== "native" ? (cards?.[provider]?.models ?? []) : []
  const disabled = agent === null || saving

  return (
    <SettingsSection
      icon={BrainIcon}
      title="Summary agent"
      description={
        <>
          Writes a commit&apos;s summary and description from its changes when you press the brain button in the
          Changes view. A small, fast model is plenty. Left on the default, it uses your default model.
        </>
      }
      bare
    >
      {agent === null && !error ? (
        <div className="mt-4 grid max-w-xl gap-3 sm:grid-cols-2">
          <Skeleton className="h-14 rounded-lg" />
          <Skeleton className="h-14 rounded-lg" />
        </div>
      ) : (
        <div className="mt-4 grid max-w-xl gap-3 sm:grid-cols-2 sm:items-end">
          <div className="grid gap-1.5">
            <Label htmlFor="summary-agent-harness">Harness</Label>
            <NativeSelect
              id="summary-agent-harness"
              value={provider ?? UNSET}
              disabled={disabled}
              // A model belongs to its harness, so changing the harness clears it.
              onChange={(value) => void save({ provider: value ? (value as SummaryProvider) : null, model: null })}
            >
              <option value={UNSET}>Default model</option>
              {HARNESSES.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name}
                </option>
              ))}
            </NativeSelect>
          </div>

          {provider && (
            <div className="grid gap-1.5">
              <Label htmlFor="summary-agent-model">Model</Label>
              {provider === "native" ? (
                <ModelSelect
                  models={customModels}
                  value={agent?.model ?? ""}
                  disabled={disabled}
                  onChange={(id) => void save({ provider, model: id })}
                />
              ) : (
                <NativeSelect
                  id="summary-agent-model"
                  value={agent?.model ?? UNSET}
                  disabled={disabled}
                  onChange={(value) => void save({ provider, model: value || null })}
                >
                  <option value={UNSET}>The harness&apos;s default</option>
                  {cliModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                  {/* A saved model the CLI no longer lists still shows as what is set. */}
                  {agent?.model && !cliModels.some((m) => m.id === agent.model) && (
                    <option value={agent.model}>{agent.model}</option>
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
