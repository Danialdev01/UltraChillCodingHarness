/**
 * The change bar beside the line numbers, as VS Code draws it: green for
 * lines added since the last commit, blue for lines changed, and a red notch
 * where lines were deleted.
 *
 * The base is the file as HEAD has it, given by `setGitBase`; the buffer is
 * compared against it a moment after typing pauses, so the bar follows
 * unsaved edits too. Between comparisons the markers are mapped through
 * each edit, so they move with the text rather than lagging a line behind.
 * With no base (not a repository, a file HEAD lacks) the gutter stays empty.
 */

import { RangeSet, StateEffect, StateField, type Extension, type Text } from "@codemirror/state"
import { EditorView, GutterMarker, gutter, ViewPlugin, type ViewUpdate } from "@codemirror/view"

import { lineChanges, type LineChange } from "./line-diff"

/** Sets the text the buffer is compared against, or null for none. */
export const setGitBase = StateEffect.define<string | null>()

const setMarkers = StateEffect.define<RangeSet<GutterMarker>>()

class ChangeMarker extends GutterMarker {
  override elementClass: string
  constructor(readonly kind: LineChange["kind"] | "deleted-top") {
    super()
    this.elementClass = `cm-git-${kind}`
  }
  override eq(other: GutterMarker): boolean {
    return other instanceof ChangeMarker && other.kind === this.kind
  }
}

const MARKERS = {
  added: new ChangeMarker("added"),
  modified: new ChangeMarker("modified"),
  deleted: new ChangeMarker("deleted"),
  "deleted-top": new ChangeMarker("deleted-top"),
}

const baseField = StateField.define<string | null>({
  create: () => null,
  update(base, tr) {
    for (const effect of tr.effects) if (effect.is(setGitBase)) base = effect.value
    return base
  },
})

const markersField = StateField.define<RangeSet<GutterMarker>>({
  create: () => RangeSet.empty,
  update(markers, tr) {
    for (const effect of tr.effects) if (effect.is(setMarkers)) return effect.value
    return tr.docChanged ? markers.map(tr.changes) : markers
  },
})

/** The markers for `doc`, one per line, from its changes against `base`. */
export function markersFor(base: string, doc: Text): RangeSet<GutterMarker> {
  const ranges = []
  for (const change of lineChanges(base, doc.toString())) {
    if (change.kind === "deleted") {
      const top = change.from === 0
      const line = doc.line(Math.min(Math.max(change.from, 1), doc.lines))
      ranges.push((top ? MARKERS["deleted-top"] : MARKERS.deleted).range(line.from))
      continue
    }
    for (let n = change.from; n <= Math.min(change.to, doc.lines); n++) {
      ranges.push(MARKERS[change.kind].range(doc.line(n).from))
    }
  }
  return RangeSet.of(ranges, true)
}

/** How long typing must pause before the buffer is compared again. */
const DIFF_DELAY_MS = 200

const differ = ViewPlugin.fromClass(
  class {
    timer: ReturnType<typeof setTimeout> | null = null
    constructor(readonly view: EditorView) {
      this.schedule(0)
    }
    update(update: ViewUpdate) {
      const baseChanged = update.transactions.some((tr) => tr.effects.some((e) => e.is(setGitBase)))
      if (baseChanged) this.schedule(0)
      else if (update.docChanged) this.schedule(DIFF_DELAY_MS)
    }
    schedule(ms: number) {
      if (this.timer !== null) clearTimeout(this.timer)
      this.timer = setTimeout(() => {
        this.timer = null
        const { state } = this.view
        const base = state.field(baseField)
        const next = base === null ? RangeSet.empty : markersFor(base, state.doc)
        this.view.dispatch({ effects: setMarkers.of(next) })
      }, ms)
    }
    destroy() {
      if (this.timer !== null) clearTimeout(this.timer)
    }
  },
)

const gitGutterTheme = EditorView.theme({
  ".cm-git-gutter": { width: "3px", marginLeft: "2px" },
  ".cm-git-gutter .cm-gutterElement": { padding: "0" },
  ".cm-git-gutter .cm-git-added": { backgroundColor: "var(--success)" },
  ".cm-git-gutter .cm-git-modified": { backgroundColor: "var(--info)" },
  // A notch across the gap where the lines were, like VS Code's triangle.
  ".cm-git-gutter .cm-git-deleted, .cm-git-gutter .cm-git-deleted-top": { position: "relative" },
  ".cm-git-gutter .cm-git-deleted::after, .cm-git-gutter .cm-git-deleted-top::after": {
    content: '""',
    position: "absolute",
    left: "0",
    width: "6px",
    height: "4px",
    backgroundColor: "var(--danger)",
    borderRadius: "0 2px 2px 0",
  },
  ".cm-git-gutter .cm-git-deleted::after": { bottom: "-2px" },
  ".cm-git-gutter .cm-git-deleted-top::after": { top: "-2px" },
})

/** The change gutter. Place it after `lineNumbers()` so it sits beside them. */
export function gitGutter(): Extension {
  return [
    baseField,
    markersField,
    differ,
    gutter({
      class: "cm-git-gutter",
      markers: (view) => view.state.field(markersField),
    }),
    gitGutterTheme,
  ]
}
