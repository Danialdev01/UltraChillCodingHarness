/**
 * The review checklist in `docs/color-and-theme.md` §8, as far as a grep can
 * hold it: components colour themselves with semantic tokens only, never fade
 * text below the ratio the engine guaranteed, and never take the focus
 * outline away without putting something in its place.
 *
 * The colour engine's seed sweep proves the tokens; this keeps the components
 * from stepping around them.
 */
import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const ROOT = fileURLToPath(new URL("../components", import.meta.url))

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? walk(join(dir, entry.name))
      : entry.name.endsWith(".tsx")
        ? [join(dir, entry.name)]
        : [],
  )
}

const files = walk(ROOT).map((path) => ({
  path: relative(ROOT, path),
  lines: readFileSync(path, "utf8").split("\n"),
}))

/** A known exception: a file and a fragment of the line, with why. */
type Allow = [file: string, fragment: string]

/** `file:line` hits for a pattern, minus the allowed ones. */
function hits(pattern: RegExp, allowed: Allow[] = [], skip?: (path: string, line: string) => boolean): string[] {
  const out: string[] = []
  for (const { path, lines } of files) {
    lines.forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return
      if (!pattern.test(line) || skip?.(path, line)) return
      if (allowed.some(([file, fragment]) => path.endsWith(file) && line.includes(fragment))) return
      out.push(`${path}:${i + 1}  ${line.trim().slice(0, 120)}`)
    })
  }
  return out
}

const PALETTE =
  "red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone|black|white"

describe("components use semantic colour tokens", () => {
  it("has no Tailwind palette classes", () => {
    const pattern = new RegExp(
      `\\b(bg|text|border|ring|fill|stroke|outline|decoration|divide|from|via|to|accent|caret)-(${PALETTE})(-\\d{2,3})?(/\\d+)?\\b`,
    )
    expect(
      hits(pattern, [
        // A previewed HTML page is painted as the page itself would be, on
        // white -- not on the theme -- or its own dark text disappears.
        ["file-preview.tsx", "border-0 bg-white"],
        ["attachment-preview.tsx", "border-0 bg-white"],
        // A shared web page, live or as a card's thumbnail: the same reason.
        ["shared-drive.tsx", "border-0 bg-white"],
        // A QR code is dark on white in every theme: phone cameras read an
        // inverted one unreliably.
        ["qr-code.tsx", "bg-white text-black"],
        // An attachment's page thumbnail is a page, on white; the same reason.
        ["attachment-thumb.tsx", '"bg-white object-cover object-top"'],
        // Badges, scrims and buttons laid over an arbitrary picture: a fixed
        // dark scrim with white ink reads on any image, where theme tokens
        // would vanish on one of the same tone.
        ["attachment-thumb.tsx", "bg-black/70"],
        ["attachment-thumb.tsx", "bg-black/30"],
        ["attachment-thumb.tsx", "animate-spin text-white"],
        // An office document is paper: white in every theme, as Word and
        // Collabora draw it.
        ["office/collabora-frame.tsx", "border-0 bg-white"],
        ["office/word-editor.tsx", "border-0 bg-white"],
      ]),
    ).toEqual([])
  })

  it("has no raw hex, rgb, hsl or oklch colours", () => {
    // In a class, a style or a string: anything the theme cannot reach.
    const pattern = /["'`(\s:[]#[0-9a-fA-F]{3,8}\b|\b(rgba?|hsla?|oklch)\(/
    expect(
      hits(pattern, [
        // The mark's teal dot is the brand, fixed on purpose; its navy
        // follows the theme through `currentColor`.
        ["logo-mark.tsx", 'fill="#377876"'],
        // Claude Code's generic mark keeps one warm tone in either theme.
        ["icons/harness/claude.tsx", 'fill="#D97757"'],
        // A painting, not interface: the sun, moon and stars are drawn in
        // their own light, whatever the theme. No text sits in these colours.
        ["sky-backdrop.tsx", ""],
        // shadcn's chart: selectors that find recharts' own default strokes
        // (#ccc, #fff) and repaint them in theme tokens.
        ["ui/chart.tsx", "[&_.recharts-cartesian-axis-tick_text]:fill-muted-foreground"],
        // A filled spreadsheet cell is drawn light, as in Excel, so its
        // default ink is dark whatever the theme.
        ["office/excel-editor.tsx", 'style.color = "#111"'],
      ]),
    ).toEqual([])
  })
})

describe("text keeps the contrast the engine gave it", () => {
  it("never puts an alpha on a text token", () => {
    // `text-muted-foreground/70` is a new colour nobody measured.
    expect(hits(/\btext-[a-z-]+\/\d+\b/)).toEqual([])
  })

  it("never fades text with opacity outside disabled and loading states", () => {
    // Opacity on an element fades every glyph in it. The muted token is the
    // faded text that passes. Skeletons are decorative and exempt.
    expect(
      hits(
        /(?<![:\w-])opacity-(10|20|25|30|40|50|60|70|75)\b/,
        [
          // Loading: the rows or the diagram are about to be replaced.
          ["browse-tab.tsx", 'data.state === "loading" && "opacity-60"'],
          ["diagram-editor.tsx", 'generating ? "opacity-50"'],
          // Disabled states, exempt from contrast (§6) and marked as such.
          ["column-form.tsx", 'disabled && "opacity-60"'],
          ["quick-actions.tsx", '"cursor-not-allowed opacity-40"'],
          // The dialog's submit button while it cannot be pressed (`disabled`).
          ["action-dialog.tsx", '!live && "cursor-not-allowed opacity-40"'],
          // A delete choice that is not available: the radio is `disabled`.
          ["delete-project-dialog.tsx", 'option.off && "opacity-50"'],
          // A harness that is not ready: its card is `disabled`, and its name
          // turns to the muted token rather than fading.
          ["new-session-dialog.tsx", 'dim && "opacity-50"'],
          // An icon at 70% of the full ink: still well past 3:1.
          ["project-chat.tsx", '<XIcon className="size-3 opacity-70" />'],
          // The tree's indent guide is a hairline, not text.
          ["files-tree.tsx", "bg-sidebar-border pointer-events-none absolute inset-y-0 z-10 w-px opacity-60"],
        ],
        (path, line) =>
          path.startsWith("ui/") ||
          path === "page-skeletons.tsx" ||
          // The large icon over an empty state is an illustration; the words
          // under it carry the message.
          /<\w+Icon className="size-(6|8) opacity-\d+" \/>/.test(line),
      ),
    ).toEqual([])
  })
})

describe("focus stays visible", () => {
  it("never removes the outline without a replacement", () => {
    // The replacement is on the element (`focus-visible:` ring or shadow) or
    // on the wrapper that draws the field (`focus-within:`), a line or two up.
    const out: string[] = []
    for (const { path, lines } of files) {
      if (path.startsWith("ui/")) continue
      lines.forEach((line, i) => {
        if (!/\b(focus:)?outline-none\b/.test(line)) return
        const near = lines.slice(Math.max(0, i - 12), i + 2).join("\n")
        if (/focus-visible:|focus-within:|focus:ring|\bring-\d/.test(near)) return
        // Popups move focus to themselves on open; the items inside carry the
        // highlight.
        if (/role="(menu|listbox|dialog)"|Popup|Positioner/.test(near)) return
        // The composer's wrapper draws the ring for the whole box, a long way
        // above its textarea.
        if (path === "composer/composer-shell.tsx" && line.includes("resize-none border-0 bg-transparent")) return
        // New task's title reads as a page heading, like the plan editor under
        // it: no box, the caret is where the focus is (asked for, 2026-12-05).
        if (path === "tasks/new-task-dialog.tsx" && line.includes("resize-none bg-transparent text-2xl")) return
        // The skill scout's box draws the ring (`focus-within:`) around its
        // textarea, further up than the window looks.
        if (path === "skills/skill-scout.tsx" && line.includes("resize-none bg-transparent py-1 text-sm outline-none")) return
        out.push(`${path}:${i + 1}  ${line.trim().slice(0, 120)}`)
      })
    }
    expect(out).toEqual([])
  })
})
