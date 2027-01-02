import type { CodeReference } from "./code-chat"
import type { FileNode } from "./files-api"
import type { DiagramKindId, DocView } from "./sections"
import type { Project } from "./session"

/** What the project page is showing: the conversation, the files, or a shell. */
export type ViewMode = "chat" | "file" | "docs" | "terminal" | "git" | "browser" | "design"

/** Which panel the right-hand column is showing, or none. */
export type Sidebar = "files" | "search" | "docs" | "chat"

/** Which page of the documentation is open (null for the root), and which view. */
export interface DocLocation {
  noteId: string | null
  view: DocView
  /** The open diagram, in the Diagrams view. */
  diagram?: DiagramKindId
}

/**
 * What one session has open beside its conversation: its view, side panel,
 * tabs, unsaved edits and tree. Each session has its own, so switching
 * between two never mixes their files and coming back finds it as it was.
 */
export interface PanelState {
  project: Project | null
  /** The element the session's chat renders into; see `chat-dock.tsx`. */
  chatDock: HTMLDivElement | null
  sidebar: Sidebar | null
  mode: ViewMode
  /** Where the documentation was left, so coming back lands there. */
  doc: DocLocation
  reveal: { path: string; line: number; token: number } | null
  tabs: readonly string[]
  activeTab: string | null
  buffers: Readonly<Record<string, string>>
  saved: Readonly<Record<string, string>>
  /** The version of each open file as it was read, so a save goes over that version or not at all. */
  versions: Readonly<Record<string, string | null>>
  /** Open files bound to their shared document. */
  live: ReadonlySet<string>
  loadingFiles: ReadonlySet<string>
  savingFiles: ReadonlySet<string>
  fileErrors: Readonly<Record<string, string>>
  selected: string | null
  selectedPaths: ReadonlySet<string>
  expanded: ReadonlySet<string>
  tree: readonly FileNode[]
  treeLoading: boolean
  /** Whether the tree has answered at least once: until then an empty `tree` is "not here yet". */
  treeLoaded: boolean
  treeError: string | null
  treeTruncated: boolean
  changed: ReadonlySet<string>
  creating: "file" | "folder" | null
  clipboard: readonly string[]
  terminals: { count: number; closeAll: () => void }
  codeChat: (CodeReference & { initial: string; token: number }) | null
  commandRun: { projectId: string; commandId: string; label: string; token: number } | null
}

const NOTHING: ReadonlySet<string> = new Set()

export const EMPTY_PANEL: PanelState = {
  project: null,
  chatDock: null,
  sidebar: null,
  mode: "chat",
  doc: { noteId: null, view: "notes" },
  reveal: null,
  tabs: [],
  activeTab: null,
  buffers: {},
  saved: {},
  versions: {},
  live: NOTHING,
  loadingFiles: NOTHING,
  savingFiles: NOTHING,
  fileErrors: {},
  selected: null,
  selectedPaths: NOTHING,
  expanded: NOTHING,
  tree: [],
  treeLoading: false,
  treeLoaded: false,
  treeError: null,
  treeTruncated: false,
  changed: NOTHING,
  creating: null,
  clipboard: [],
  terminals: { count: 0, closeAll: () => {} },
  codeChat: null,
  commandRun: null,
}

/** Whose panel this is: the session's, where a page names one, else the tree's. */
export function panelKeyOf(project: Pick<Project, "id" | "sessionHash"> & { panelKey?: string }): string {
  return project.panelKey ?? `${project.id}:${project.sessionHash ?? ""}`
}

/** The open files whose text differs from what is on disk. */
export function unsavedPaths(state: Pick<PanelState, "buffers" | "saved" | "live">): string[] {
  return Object.keys(state.buffers).filter((path) => state.buffers[path] !== state.saved[path] && !state.live.has(path))
}

/** Panels kept for sessions not on screen. More than the sessions kept mounted: these are only lists. */
export const KEPT_PANELS = 8

type Next<T> = T | ((current: T) => T)

export type PanelSetters = {
  [K in keyof PanelState as `set${Capitalize<K>}`]: (next: Next<PanelState[K]>) => void
}

/**
 * Every session's panel, most recently opened last. Writes name the session
 * they are for, and reads are always current: a file that arrives after the
 * person has moved on lands in the session that asked for it.
 */
export class PanelStore {
  #states = new Map<string, PanelState>()
  #setters = new Map<string, PanelSetters>()
  readonly #changed: () => void

  constructor(changed: () => void) {
    this.#changed = changed
  }

  get(key: string | null): PanelState {
    return (key !== null && this.#states.get(key)) || EMPTY_PANEL
  }

  has(key: string): boolean {
    return this.#states.has(key)
  }

  /** Opens a session's panel, as it was left; a new one starts on the chat. */
  open(key: string, project: Project): void {
    const state = { ...this.get(key), project }
    this.#states.delete(key)
    this.#states.set(key, state)
    this.#trim(key)
    this.#changed()
  }

  /** Writes to a panel that is still kept; one that was let go takes nothing. */
  update(key: string | null, change: (state: PanelState) => PanelState): void {
    const state = key === null ? undefined : this.#states.get(key)
    if (!state) return
    const next = change(state)
    if (next === state) return
    this.#states.set(key!, next)
    this.#changed()
  }

  /** One session's setters, the same object each time. */
  setters(key: string | null): PanelSetters {
    const id = key ?? ""
    let setters = this.#setters.get(id)
    if (!setters) {
      setters = Object.fromEntries(
        (Object.keys(EMPTY_PANEL) as (keyof PanelState)[]).map((field) => [
          `set${field[0]!.toUpperCase()}${field.slice(1)}`,
          (next: unknown) =>
            this.update(key, (state) => {
              const value = typeof next === "function" ? (next as (current: unknown) => unknown)(state[field]) : next
              return Object.is(value, state[field]) ? state : { ...state, [field]: value }
            }),
        ]),
      ) as PanelSetters
      this.#setters.set(id, setters)
    }
    return setters
  }

  /** Lets the oldest go, never one with an edit that is nowhere else. */
  #trim(open: string): void {
    let spare = this.#states.size - 1 - KEPT_PANELS
    for (const [key, state] of this.#states) {
      if (spare <= 0) return
      if (key === open || state.savingFiles.size > 0 || unsavedPaths(state).length > 0) continue
      this.#states.delete(key)
      this.#setters.delete(key)
      spare--
    }
  }
}
