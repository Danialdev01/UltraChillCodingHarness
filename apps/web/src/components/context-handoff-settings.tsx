"use client"

import * as React from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { CheckIcon, GaugeIcon, Loader2Icon } from "lucide-react"
import {
  CONTEXT_HANDOFF_PERCENT_DEFAULT,
  CONTEXT_HANDOFF_PERCENT_MAX,
  CONTEXT_HANDOFF_PERCENT_MIN,
  CONTEXT_HANDOFF_STEP,
} from "@ucch/protocol/plain"

import { InlineError } from "@/components/layout/inline-error"
import { SettingsSection } from "@/components/layout/settings-section"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { contextHandoffQuery, saveContextHandoff } from "@/lib/context-handoff"

/** How long the slider rests before its value is saved, so a drag saves once. */
const SAVE_DELAY_MS = 400

/**
 * When the server compacts a session between turns (auto handoff): a share
 * of the model's context window. Applies to Claude Code, Codex and OMP
 * sessions this account owns, from the next turn that ends. The context
 * meter beside the chat draws its line at the same place.
 */
export function ContextHandoffSettings() {
  const client = useQueryClient()
  const { data, error: loadError } = useQuery(contextHandoffQuery)
  const [draft, setDraft] = React.useState<number | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [saved, setSaved] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const timer = React.useRef<number | null>(null)

  const value = draft ?? data?.percent ?? CONTEXT_HANDOFF_PERCENT_DEFAULT
  const isDefault = data ? !data.chosen && draft === null : true

  React.useEffect(() => () => {
    if (timer.current) window.clearTimeout(timer.current)
  }, [])

  async function save(percent: number | null) {
    setBusy(true)
    setError(null)
    setSaved(false)
    try {
      const next = await saveContextHandoff(percent)
      client.setQueryData(contextHandoffQuery.queryKey, next)
      setDraft(null)
      setSaved(true)
    } catch (e) {
      setDraft(null)
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  function change(percent: number) {
    setDraft(percent)
    setSaved(false)
    if (timer.current) window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => void save(percent), SAVE_DELAY_MS)
  }

  return (
    <SettingsSection
      icon={GaugeIcon}
      title="Auto handoff"
      description={
        <>
          How full a session&apos;s context window may get before UCCH compacts it between turns, so the next
          message starts on a summary. Applies to Claude Code, Codex and OMP sessions, from the next turn that ends.
        </>
      }
      bare
    >
      {!data && !loadError ? (
        <div className="mt-4 flex max-w-md flex-col gap-2">
          <Skeleton className="h-5 w-full" />
          <Skeleton className="h-3.5 w-2/3" />
        </div>
      ) : (
        <div className="mt-4 flex max-w-md flex-col gap-2">
          <div className="flex items-center gap-2">
            <label htmlFor="context-handoff" className="text-sm font-medium">
              Hand off at
            </label>
            <output htmlFor="context-handoff" className="font-mono text-sm tabular-nums">
              {value}%
            </output>
            <span className="text-muted-foreground text-xs">of the context window{isDefault ? " (default)" : ""}</span>
            <span className="ml-auto flex items-center gap-2">
              {busy && <Loader2Icon className="text-muted-foreground size-4 animate-spin" />}
              {saved && !busy && <CheckIcon className="text-ucch-active size-4" aria-label="Saved" />}
              {!isDefault && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    if (timer.current) window.clearTimeout(timer.current)
                    setDraft(CONTEXT_HANDOFF_PERCENT_DEFAULT)
                    void save(null)
                  }}
                >
                  Reset
                </Button>
              )}
            </span>
          </div>
          <input
            id="context-handoff"
            type="range"
            min={CONTEXT_HANDOFF_PERCENT_MIN}
            max={CONTEXT_HANDOFF_PERCENT_MAX}
            step={CONTEXT_HANDOFF_STEP}
            value={value}
            disabled={!data}
            onChange={(e) => change(Number(e.target.value))}
            aria-valuetext={`${value} percent of the context window`}
            aria-describedby="context-handoff-hint"
            className="accent-primary w-full"
          />
          <div className="text-muted-foreground flex justify-between text-2xs tabular-nums" aria-hidden>
            <span>{CONTEXT_HANDOFF_PERCENT_MIN}%</span>
            <span>{CONTEXT_HANDOFF_PERCENT_MAX}%</span>
          </div>
          <p id="context-handoff-hint" className="text-muted-foreground text-xs">
            Lower keeps sessions lean and cheaper per turn, but compacts more often. Higher keeps more history, and a
            harness may still compact earlier by its own rules.
          </p>
          {(error || loadError) && <InlineError>{error ?? "Could not load settings."}</InlineError>}
        </div>
      )}
    </SettingsSection>
  )
}
