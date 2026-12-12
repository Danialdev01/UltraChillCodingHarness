"use client"

import * as React from "react"
import { RotateCcwIcon, TypeIcon } from "lucide-react"

import { SettingsSection } from "@/components/layout/settings-section"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import {
  DEFAULT_INTERFACE_SIZE,
  DEFAULT_TYPOGRAPHY,
  INTERFACE_FONTS,
  INTERFACE_SIZES,
  MONO_FONTS,
  cleanFamily,
  monoStack,
  readTypography,
  sansStack,
  watchTypography,
  writeTypography,
  type InterfaceFontId,
  type MonoFontId,
  type TypographySettings as Typography,
} from "@/lib/typography"

/**
 * The interface font and its size, and the monospace font, each over a
 * preview set in it. A custom family is typed: any font installed on this
 * machine, by name, committed on blur or Enter so the page does not
 * re-render in every half-typed name.
 *
 * Read after mount rather than during render, so the first paint matches
 * what the server produced.
 */
export function TypographySettings() {
  const [settings, setSettings] = React.useState<Typography>(DEFAULT_TYPOGRAPHY)
  const [sansDraft, setSansDraft] = React.useState("")
  const [monoDraft, setMonoDraft] = React.useState("")

  React.useEffect(() => {
    const sync = (s: Typography) => {
      setSettings(s)
      setSansDraft(s.sansCustom)
      setMonoDraft(s.monoCustom)
    }
    sync(readTypography())
    return watchTypography(sync)
  }, [])

  const save = (patch: Partial<Typography>) => setSettings(writeTypography({ ...settings, ...patch }))
  const changed = JSON.stringify(settings) !== JSON.stringify(DEFAULT_TYPOGRAPHY)

  // Each preview in its own row's face.
  const sansPreview = sansStack(settings) ?? "var(--app-font-sans)"
  const monoPreview = monoStack(settings) ?? "var(--app-font-mono)"

  return (
    <SettingsSection
      icon={TypeIcon}
      title={<>Typography</>}
      description={<>The fonts the app is set in. Custom takes the name of any font installed on this computer. Applies to this browser only.</>}
      action={
        changed ? (
          <Button variant="outline" size="sm" onClick={() => save(DEFAULT_TYPOGRAPHY)}>
            <RotateCcwIcon />
            Reset
          </Button>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-3 px-4 py-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
          <div className="min-w-0 flex-1">
            <label htmlFor="typography-sans" className="text-sm font-medium">
              Interface font
            </label>
            <p className="text-muted-foreground mt-0.5 text-xs">Everything outside code, diffs and the terminal.</p>
          </div>
          <div className="flex items-center gap-2 sm:shrink-0">
            <div className="w-44">
              <NativeSelect id="typography-sans" value={settings.sans} onChange={(v) => save({ sans: v as InterfaceFontId })}>
                {INTERFACE_FONTS.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.label}
                  </option>
                ))}
              </NativeSelect>
            </div>
            <div className="w-24">
              <NativeSelect
                id="typography-size"
                value={String(settings.size ?? DEFAULT_INTERFACE_SIZE)}
                onChange={(v) => save({ size: Number(v) })}
              >
                {INTERFACE_SIZES.map((px) => (
                  <option key={px} value={px}>
                    {px} px
                  </option>
                ))}
              </NativeSelect>
            </div>
          </div>
        </div>
        {settings.sans === "custom" && (
          <Input
            aria-label="Interface font family name"
            placeholder="e.g. Geist, Roboto, Noto Sans"
            value={sansDraft}
            onChange={(e) => setSansDraft(e.target.value)}
            onBlur={() => save({ sansCustom: cleanFamily(sansDraft) })}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur()
            }}
          />
        )}
        <p aria-hidden className="bg-background rounded-md border px-3 py-2 text-sm" style={{ fontFamily: sansPreview }}>
          Use the frontend-design skill to fix the flaky test in surface.test.ts and align the header before shipping.
        </p>
      </div>

      <div className="flex flex-col gap-3 px-4 py-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
          <div className="min-w-0 flex-1">
            <label htmlFor="typography-mono" className="text-sm font-medium">
              Monospace font
            </label>
            <p className="text-muted-foreground mt-0.5 text-xs">
              Code, diffs, file previews, the editor and the terminal. Default keeps the editor in JetBrains Mono.
            </p>
          </div>
          <div className="w-44 sm:shrink-0">
            <NativeSelect id="typography-mono" value={settings.mono} onChange={(v) => save({ mono: v as MonoFontId })}>
              {MONO_FONTS.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.label}
                </option>
              ))}
            </NativeSelect>
          </div>
        </div>
        {settings.mono === "custom" && (
          <Input
            aria-label="Monospace font family name"
            placeholder="e.g. Fira Code, Cascadia Code, Liberation Mono"
            value={monoDraft}
            onChange={(e) => setMonoDraft(e.target.value)}
            onBlur={() => save({ monoCustom: cleanFamily(monoDraft) })}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur()
            }}
          />
        )}
        <pre
          aria-hidden
          className="bg-background overflow-x-auto rounded-md border px-3 py-2 text-xs leading-5"
          style={{ fontFamily: monoPreview }}
        >
          {"export function formatUser(user: User) {\n  return `${user.name} <${user.email}>` // 0O 1lI\n}"}
        </pre>
      </div>
    </SettingsSection>
  )
}
