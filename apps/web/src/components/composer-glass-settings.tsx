"use client"

import * as React from "react"
import { GlassWaterIcon, RotateCcwIcon } from "lucide-react"

import { SettingsSection } from "@/components/layout/settings-section"
import { Button } from "@/components/ui/button"
import {
  DEFAULT_COMPOSER_GLASS,
  MAX_COMPOSER_GLASS,
  MIN_COMPOSER_GLASS,
  composerGlassStyle,
  useComposerGlass,
  writeComposerGlass,
} from "@/lib/composer-glass"

/**
 * How opaque the chat composer's frosted fill is. A slider, since the right
 * value is found by looking rather than known as a number, over a preview
 * that has something behind the glass to see through.
 */
export function ComposerGlassSettings() {
  const glass = useComposerGlass()

  return (
    <SettingsSection
      icon={GlassWaterIcon}
      title={<>Composer glass</>}
      description={
        <>
          How opaque the chat input&apos;s frosted background is. Lower lets the conversation show through, blurred;
          100% is solid. Applies to this browser only.
        </>
      }
      bare
    >
      <div className="mt-4 flex flex-col gap-2">
        <div className="flex items-center justify-between gap-3">
          <label htmlFor="composer-glass" className="text-sm">
            Opacity
          </label>
          <span className="flex items-center gap-2">
            <span className="text-muted-foreground font-mono text-xs tabular-nums">{glass}%</span>
            {glass !== DEFAULT_COMPOSER_GLASS && (
              <Button variant="outline" size="sm" onClick={() => writeComposerGlass(DEFAULT_COMPOSER_GLASS)}>
                <RotateCcwIcon />
                Reset to {DEFAULT_COMPOSER_GLASS}%
              </Button>
            )}
          </span>
        </div>
        <input
          id="composer-glass"
          type="range"
          min={MIN_COMPOSER_GLASS}
          max={MAX_COMPOSER_GLASS}
          step={1}
          value={glass}
          onChange={(e) => writeComposerGlass(Number(e.target.value))}
          aria-valuetext={`${glass} percent opaque`}
          className="accent-primary w-full"
        />
        <div className="text-muted-foreground flex justify-between text-2xs tabular-nums" aria-hidden>
          <span>{MIN_COMPOSER_GLASS}%</span>
          <span>{MAX_COMPOSER_GLASS}%</span>
        </div>
      </div>

      {/* A few lines of conversation with the composer floating over them. */}
      <div aria-hidden className="relative mt-4 overflow-hidden rounded-md border px-4 pt-3 pb-8 text-sm">
        <p className="text-foreground">Saved and unsaved data get out of sync when the form reloads.</p>
        <p className="text-muted-foreground mt-1">The fix keeps one source of truth and re-reads it after a save.</p>
        <div
          className="border-border composer-glass absolute inset-x-3 bottom-2 rounded-xl border px-3 py-2.5 shadow-sm"
          style={composerGlassStyle(glass)}
        >
          <span className="text-muted-foreground">Ask anything…</span>
        </div>
      </div>
    </SettingsSection>
  )
}
