"use client"

import * as React from "react"
import { ALargeSmallIcon, ChevronDownIcon, ChevronsUpDownIcon, FolderTreeIcon, MinusIcon, PlusIcon, RotateCcwIcon, SmartphoneIcon } from "lucide-react"

import { FileTypeIcon } from "@/components/file-type-icon"
import { Button } from "@/components/ui/button"
import { EDITOR_FONT_SIZE } from "@/lib/editor-font-size"
import {
  EDITOR_LINE_HEIGHT_STEP,
  MAX_EDITOR_LINE_HEIGHT,
  MIN_EDITOR_LINE_HEIGHT,
  editorLineHeightPx,
  parseEditorLineHeight,
  readEditorLineHeight,
  watchEditorLineHeight,
  writeEditorLineHeight,
} from "@/lib/editor-line-height"
import type { FontSizePreference } from "@/lib/font-size-preference"
import { MOBILE_FONT_SIZE, applyMobileFontSize } from "@/lib/mobile-font-size"
import { TREE_FONT_SIZE, treeMetrics } from "@/lib/tree-font-size"
import { SettingsSection } from "@/components/layout/settings-section"

/**
 * One font-size preference as a settings section.
 *
 * A browser preference like the keybindings, kept in `localStorage` and
 * applied at once wherever it is in force. A stepper with a field in the
 * middle: the buttons for nudging by a pixel, the field for anyone who knows
 * the number they want. The field commits on blur or Enter rather than on
 * every keystroke, so typing "16" does not pass through an 1px editor.
 *
 * Read after mount rather than during render, so the first paint matches what
 * the server produced and nothing is hydrated against a value it never had.
 */
function FontSizeSection({
  preference,
  icon: Icon,
  title,
  description,
  preview,
}: {
  preference: FontSizePreference
  icon: React.ComponentType<{ className?: string }>
  title: string
  description: React.ReactNode
  /** Something at the chosen size, so the number means something before it is used. */
  preview: (size: number) => React.ReactNode
}) {
  const [size, setSize] = React.useState(preference.defaultSize)
  const [draft, setDraft] = React.useState(String(preference.defaultSize))

  React.useEffect(() => {
    const initial = preference.read()
    setSize(initial)
    setDraft(String(initial))
    return preference.watch((px) => {
      setSize(px)
      setDraft(String(px))
    })
  }, [preference])

  function choose(px: number) {
    const stored = preference.write(px)
    setSize(stored)
    setDraft(String(stored))
  }

  function commitDraft() {
    const parsed = preference.parse(draft)
    // Not a number: put the field back to what is in force rather than
    // leaving "abc" sitting there as though it meant something.
    if (parsed === null) setDraft(String(size))
    else choose(parsed)
  }

  return (
    <SettingsSection icon={Icon} title={<>{title}</>} description={<>{description} Between {preference.min} and {preference.max}. Applies to this browser only.</>} bare>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <div className="bg-muted/40 inline-flex items-center rounded-lg border p-0.5">
          <button
            type="button"
            aria-label="Smaller"
            disabled={size <= preference.min}
            onClick={() => choose(size - 1)}
            className="text-muted-foreground hover:text-foreground flex size-7 items-center justify-center rounded-md transition-colors disabled:opacity-40"
          >
            <MinusIcon className="size-3.5" />
          </button>
          <input
            type="number"
            inputMode="numeric"
            aria-label="Font size in pixels"
            min={preference.min}
            max={preference.max}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commitDraft}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur()
            }}
            className="bg-background h-7 w-14 rounded-md text-center font-mono text-xs shadow-sm outline-hidden [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
          />
          <button
            type="button"
            aria-label="Larger"
            disabled={size >= preference.max}
            onClick={() => choose(size + 1)}
            className="text-muted-foreground hover:text-foreground flex size-7 items-center justify-center rounded-md transition-colors disabled:opacity-40"
          >
            <PlusIcon className="size-3.5" />
          </button>
        </div>
        <span className="text-muted-foreground text-xs">px</span>
        {size !== preference.defaultSize && (
          <Button variant="outline" size="sm" onClick={() => choose(preference.defaultSize)}>
            <RotateCcwIcon />
            Reset to {preference.defaultSize}
          </Button>
        )}
      </div>

      {preview(size)}
    </SettingsSection>
  )
}

/** The size the code editor renders at. */
export function FontSizeSettings() {
  return (
    <FontSizeSection
      preference={EDITOR_FONT_SIZE}
      icon={ALargeSmallIcon}
      title="Editor font size"
      description="How large the code editor in a project's file view renders, in pixels."
      preview={(size) => (
        // A line of code at the chosen size.
        <pre
          aria-hidden
          className="text-muted-foreground mt-4 overflow-x-auto rounded-md border px-3 py-2 font-mono"
          style={{ fontSize: `${size}px`, lineHeight: `${Math.max(24, Math.round(size * 1.5))}px` }}
        >
          {"const answer = compute(42) // preview"}
        </pre>
      )}
    />
  )
}

/**
 * The code editor's line height, as a multiple of its font size.
 *
 * Automatic until chosen -- the shipped look, where the line follows the
 * font -- and the stepper starts from what automatic currently comes to, so
 * the first press moves from what is on screen rather than jumping.
 */
export function LineHeightSettings() {
  const [fontPx, setFontPx] = React.useState(EDITOR_FONT_SIZE.defaultSize)
  const [height, setHeight] = React.useState<number | null>(null)
  const [draft, setDraft] = React.useState("")

  React.useEffect(() => {
    setFontPx(EDITOR_FONT_SIZE.read())
    const initial = readEditorLineHeight()
    setHeight(initial)
    setDraft(initial === null ? "" : initial.toFixed(1))
    const unwatchFont = EDITOR_FONT_SIZE.watch(setFontPx)
    const unwatchHeight = watchEditorLineHeight((next) => {
      setHeight(next)
      setDraft(next === null ? "" : next.toFixed(1))
    })
    return () => {
      unwatchFont()
      unwatchHeight()
    }
  }, [])

  // What automatic comes to at the current font size, as a multiple.
  const effective = height ?? Math.round((editorLineHeightPx(fontPx, null) / fontPx) * 10) / 10

  function choose(value: number | null) {
    const stored = writeEditorLineHeight(value)
    setHeight(stored)
    setDraft(stored === null ? "" : stored.toFixed(1))
  }

  function commitDraft() {
    // Emptied: back to automatic. Not a number: put back what is in force.
    if (draft.trim() === "") return choose(null)
    const parsed = parseEditorLineHeight(draft)
    if (parsed === null) setDraft(height === null ? "" : height.toFixed(1))
    else choose(parsed)
  }

  const step = (direction: 1 | -1) => choose(Math.round((effective + direction * EDITOR_LINE_HEIGHT_STEP) * 10) / 10)

  return (
    <SettingsSection
      icon={ChevronsUpDownIcon}
      title={<>Editor line height</>}
      description={
        <>
          How tall each line of the code editor is, as a multiple of its font size. Automatic follows the font size.
          Between {MIN_EDITOR_LINE_HEIGHT} and {MAX_EDITOR_LINE_HEIGHT}. Applies to this browser only.
        </>
      }
      bare
    >
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <div className="bg-muted/40 inline-flex items-center rounded-lg border p-0.5">
          <button
            type="button"
            aria-label="Shorter"
            disabled={effective <= MIN_EDITOR_LINE_HEIGHT}
            onClick={() => step(-1)}
            className="text-muted-foreground hover:text-foreground flex size-7 items-center justify-center rounded-md transition-colors disabled:opacity-40"
          >
            <MinusIcon className="size-3.5" />
          </button>
          <input
            type="number"
            inputMode="decimal"
            aria-label="Line height as a multiple of the font size"
            min={MIN_EDITOR_LINE_HEIGHT}
            max={MAX_EDITOR_LINE_HEIGHT}
            step={EDITOR_LINE_HEIGHT_STEP}
            placeholder="Auto"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commitDraft}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur()
            }}
            className="bg-background placeholder:text-muted-foreground h-7 w-14 rounded-md text-center font-mono text-xs shadow-sm outline-hidden [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
          />
          <button
            type="button"
            aria-label="Taller"
            disabled={effective >= MAX_EDITOR_LINE_HEIGHT}
            onClick={() => step(1)}
            className="text-muted-foreground hover:text-foreground flex size-7 items-center justify-center rounded-md transition-colors disabled:opacity-40"
          >
            <PlusIcon className="size-3.5" />
          </button>
        </div>
        <span className="text-muted-foreground text-xs">
          × font size{height === null ? ` (automatic, ${effective.toFixed(1)})` : ""}
        </span>
        {height !== null && (
          <Button variant="outline" size="sm" onClick={() => choose(null)}>
            <RotateCcwIcon />
            Reset to automatic
          </Button>
        )}
      </div>

      {/* A few lines at the chosen height and the editor's font size. */}
      <pre
        aria-hidden
        className="text-muted-foreground mt-4 overflow-x-auto rounded-md border px-3 py-2 font-mono"
        style={{ fontSize: `${fontPx}px`, lineHeight: `${editorLineHeightPx(fontPx, height)}px` }}
      >
        {"function answer() {\n  return compute(42)\n}"}
      </pre>
    </SettingsSection>
  )
}

/**
 * The size the whole interface renders at on a phone. Applied to the page as
 * it changes, so the section itself shrinks with the stepper -- which is the
 * preview.
 */
export function MobileFontSizeSettings() {
  React.useEffect(() => MOBILE_FONT_SIZE.watch((px) => applyMobileFontSize(px)), [])
  return (
    <FontSizeSection
      preference={MOBILE_FONT_SIZE}
      icon={SmartphoneIcon}
      title="Mobile font size"
      description="How large the interface renders on a phone or any screen narrower than 768 pixels, in pixels. It replaces the interface size above on those screens and does nothing on a wider one."
      preview={(size) => (
        <p aria-hidden className="text-muted-foreground mt-4 rounded-md border px-3 py-2" style={{ fontSize: `${size}px` }}>
          The quick brown fox jumps over the lazy dog.
        </p>
      )}
    />
  )
}

/** The size the file tree's rows render at: the file name and its icon. */
export function TreeFontSizeSettings() {
  return (
    <FontSizeSection
      preference={TREE_FONT_SIZE}
      icon={FolderTreeIcon}
      title="File tree sidebar font size"
      description="How large the file names and icons in a project's file tree render, in pixels."
      preview={(size) => {
        const m = treeMetrics(size)
        const icon = { width: m.iconSize, height: m.iconSize, marginRight: m.gapLabel }
        const chevron = { width: m.chevronBox, height: m.chevronBox, marginRight: m.gapChevron }
        // A folder and a file inside it, as the tree draws them at the chosen
        // size -- row height, chevron column, gaps and indent included, since
        // they follow the size too.
        const row = (depth: number) => ({
          height: m.rowHeight,
          paddingLeft: m.padX + m.indent * depth,
          paddingRight: m.padX,
        })
        return (
          <div
            aria-hidden
            className="text-muted-foreground mt-4 flex flex-col rounded-md border py-1"
            style={{ fontSize: `${size}px` }}
          >
            <div className="flex items-center" style={row(0)}>
              <span className="flex shrink-0 items-center justify-center" style={chevron}>
                <ChevronDownIcon style={{ width: m.chevronGlyph, height: m.chevronGlyph }} />
              </span>
              <FileTypeIcon name="src" kind="folder-open" style={icon} className="size-auto" />
              <span>src</span>
            </div>
            <div className="flex items-center" style={row(1)}>
              <span className="shrink-0" style={chevron} />
              <FileTypeIcon name="index.ts" style={icon} className="size-auto" />
              <span>index.ts</span>
            </div>
          </div>
        )
      }}
    />
  )
}
