/**
 * How long a file takes to open, switch to or reopen, from the click to the
 * editor on screen.
 *
 * Two moments are recorded for each: `visible`, the first frame the text is
 * painted (read-only while the shared copy is on its way), and `live`, the
 * first frame it can be typed into. Each becomes a `performance.measure`
 * named `ucch:file-<kind>-<moment>`, and the samples are kept on
 * `window.__ucchEditorTimings` for `scripts/bench-editor.mjs` to read.
 */
export type FileTimingKind = "open" | "switch" | "reopen"
export type FileTimingMoment = "visible" | "live"

export interface FileTimingSample {
  path: string
  kind: FileTimingKind
  moment: FileTimingMoment
  ms: number
}

interface Pending {
  kind: FileTimingKind
  at: number
  done: Set<FileTimingMoment>
}

const pending = new Map<string, Pending>()
// Opened at some point on this page: opened again, it is a reopen.
const everOpened = new Set<string>()

function samples(): FileTimingSample[] {
  const holder = globalThis as { __ucchEditorTimings?: FileTimingSample[] }
  holder.__ucchEditorTimings ??= []
  return holder.__ucchEditorTimings
}

/** The click: `open` for a file not in the tabs, `switch` for one that is. */
export function startFileTiming(key: string, inTabs: boolean): void {
  if (typeof performance === "undefined") return
  const kind: FileTimingKind = inTabs ? "switch" : everOpened.has(key) ? "reopen" : "open"
  everOpened.add(key)
  pending.set(key, { kind, at: performance.now(), done: new Set() })
}

/**
 * The editor for `key` reached `moment`. Measured at the next paint, not now:
 * the frame the reader sees is what counts.
 */
export function markFileTiming(key: string, moment: FileTimingMoment): void {
  const entry = pending.get(key)
  if (!entry || entry.done.has(moment)) return
  entry.done.add(moment)
  // Live implies visible: a file that was live at once was visible then too.
  if (moment === "live" && !entry.done.has("visible")) markFileTiming(key, "visible")
  if (entry.done.has("live")) pending.delete(key)
  const record = () => {
    const end = performance.now()
    samples().push({ path: key, kind: entry.kind, moment, ms: Math.round((end - entry.at) * 10) / 10 })
    try {
      performance.measure(`ucch:file-${entry.kind}-${moment}`, { start: entry.at, end })
    } catch {
      // An old browser without the options form: the sample above is enough.
    }
  }
  if (typeof requestAnimationFrame === "undefined") record()
  else requestAnimationFrame(() => setTimeout(record, 0))
}
