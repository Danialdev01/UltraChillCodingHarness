import { useEffect, useState, useSyncExternalStore } from "react"
import type { GitAccount, NodeDoctorReport } from "@ucch/protocol"
import { takeServerBuild } from "@/lib/app-update"
import type { GitOwner } from "@/lib/git-hosts-api"

/** Only on this computer's own page (`/computer`), which the shell draws in Settings, never on the cloud's (`preload.ts`). */
interface DesktopBridge {
  nativeSync(hash: string, action: "status" | "enable" | "disable", workspaceId?: string): Promise<{ enabled: boolean; state: string; conflicts: number; workspaceId?: string }>
  computer: {
    state(): Promise<ComputerState>
    /** Adds a project that is only here to the account; null when the person said no in the shell's dialog. */
    add(project: string, workspaceId: string): Promise<MadeProject | null>
    /** Confirmed in a system dialog; false when the person said no. */
    allow(grant: { projectId: string | null; access: string; askEachTime: boolean; maxConcurrent: number }): Promise<boolean>
    /** Asks about the work that waits, in a system dialog. */
    answer(): Promise<void>
    /** Leaves the page when it fills the window. */
    back(): Promise<void>
  }
  /** Shows a page of the cloud account in the app's main window. */
  openAccount(path?: string): Promise<void>
  cloudImport: CloudImportBridge
  /** Checks each step between this computer and main. */
  doctor(): Promise<NodeDoctorReport>
  on(channel: "ucch:computer-changed" | "ucch:device-theme", listener: (payload: unknown) => void): () => void
}

/** A project with a folder on this computer (`computer.ts` in the shell). */
export interface ComputerProject {
  id: string
  hash: string
  name: string
  path: string
  repo: string | null
  /** The cloud project it belongs to; null for one that is only here. */
  cloud: { hash: string; name: string } | null
  /** Chats from before the app showed the cloud alone. */
  sessions: { id: string; hash: string; title: string; branch: string | null }[]
}

export interface ComputerState {
  /** The cloud cannot be reached, so which projects are in it is not known. */
  offline: boolean
  /** It fills the window, so it needs its own way back. */
  full: boolean
  projects: ComputerProject[]
  /** The account's workspaces a project can be added to. */
  workspaces: { id: string; name: string }[]
}

/** A project of this computer, now in the account. */
export interface MadeProject {
  hash: string
  workspaceHash: string
  /** What did not work, though the project is there. */
  notes: string[]
}

/** Mirrors the shell's `NewLocalProject` (`local-project.ts`): it names a picked folder by an id, never a path. */
export interface NewLocalProject {
  workspaceId: string
  name: string
  sync: boolean
  source: { kind: "folder"; folder: string; gitInit: boolean } | { kind: "git"; url: string } | { kind: "empty"; gitInit: boolean }
}

export interface ThisDevice {
  nodeId: string | null
  name: string
  /** Why no project can be made here now. */
  problem: string | null
  /** The name of the folder new projects go in. */
  folder: string
}

/** What importing a local project would do (`native-import.ts`). */
export interface ImportCheck {
  isRepo: boolean
  remote: string | null
  branch: string
  hasCommits: boolean
  files: { path: string; secret: boolean }[]
  total: number
  secrets: number
  warnings: string[]
  problems: string[]
  fingerprint: string
}

export type ImportStep = "repo" | "commit" | "upload" | "push" | "remote" | "clone" | "key" | "done"

/** Mirrors the shell's `ImportState` (`cloud-import.ts`). */
export interface ImportState {
  step: ImportStep
  running: boolean
  uploaded: number
  error: string | null
  nameTaken: boolean
  repoUrl: string | null
  notes: string[]
}

export interface ImportInput {
  accountId: string
  owner: string
  repo: string
  private: boolean
  workspaceId: string
  name: string
  projectKey: string
  fingerprint: string
  replaceRemote: boolean
  includeSecrets: boolean
}

interface CloudImportBridge {
  /** Null when the cloud server is too old to import. */
  options(): Promise<{ accounts: GitAccount[]; workspaces: { id: string; name: string }[] } | null>
  owners(accountId: string): Promise<GitOwner[]>
  check(project: string): Promise<ImportCheck>
  start(project: string, input: ImportInput): Promise<ImportState>
  state(project: string): Promise<ImportState | null>
  reset(project: string): Promise<void>
  open(project: string): Promise<void>
}

export function desktopBridge() {
  return typeof window === "undefined" ? undefined : (window as Window & { ucchNative?: DesktopBridge }).ucchNative
}

/** What this computer is to one of the account's projects (`peer-bridge.ts` in the shell). */
export interface ComputerLink {
  nodeId: string
  name: string
  connected: boolean
  allowed: boolean
}

/** On both pages inside UCCH Native (`peer-bridge.ts`); absent in browsers. */
interface PeerBridge {
  /** Which page this is. */
  side: "cloud" | "local"
  /** Shows "This device". Absent in older shells, as is all below. */
  openComputer?(): Promise<void>
  computerFor?(project: string): Promise<ComputerLink | null>
  /** Each asks the person in system dialogs, which the page cannot answer. */
  projects?: {
    device(): Promise<ThisDevice>
    chooseFolder(): Promise<{ id: string; name: string; git: boolean } | null>
    create(input: NewLocalProject): Promise<MadeProject | null>
    connect(project: string): Promise<boolean>
  }
  /** Says where the "This device" page has room; null while something covers it. */
  placeDevice?(area: { x: number; y: number; width: number; height: number } | null, theme: "light" | "dark"): Promise<void>
  server?: { host(): Promise<string>; change(): Promise<void> }
  /** Absent in older shells. */
  updates?: {
    status(): Promise<UpdateStatus>
    check(): Promise<void>
    restart(): Promise<void>
    onStatus(listener: (status: UpdateStatus) => void): () => void
  }
}

/** Mirrors the shell's `UpdateStatus` (`update/status.ts`). */
export type UpdateStatus =
  | { state: "idle" }
  | { state: "checking" }
  | { state: "current"; version: string }
  | { state: "downloading"; percent: number }
  | { state: "installing"; building?: true }
  | { state: "waiting" }
  | { state: "updated"; version: string }
  | { state: "restart"; version: string }
  | { state: "error"; message: string }

/** What the update is doing, in one line. */
export function updateText(status: Exclude<UpdateStatus, { state: "idle" }>): string {
  switch (status.state) {
    case "checking": return "Checking for updates…"
    case "current": return `Up to date · ${status.version}`
    case "downloading": return `Downloading update · ${status.percent}%`
    case "installing": return status.building ? "Building the update. This takes a few minutes…" : "Installing update…"
    case "waiting": return "Update installs when the agent finishes"
    case "updated": return `Updated to ${status.version}`
    case "restart": return `Restart to install ${status.version}`
    case "error": return status.message
  }
}

export function peerBridge() {
  return typeof window === "undefined" ? undefined : (window as Window & { ucchDesktop?: PeerBridge }).ucchDesktop
}

const never = () => () => {}

/** `cloud` on the page UCCH Native's window shows, `local` on this computer's own page inside it; null in a browser, and while rendering on the server. */
export function useDesktopSide(): PeerBridge["side"] | null {
  return useSyncExternalStore(never, () => peerBridge()?.side ?? null, () => null)
}

/** The app's own updates, or null in a browser and in shells too old to report them. */
export function useAppUpdates() {
  const updates = useSyncExternalStore(never, () => peerBridge()?.updates, () => undefined)
  const [status, setStatus] = useState<UpdateStatus>({ state: "idle" })
  useEffect(() => {
    if (!updates) return
    let heard = false
    const stop = updates.onStatus((next) => {
      heard = true
      setStatus(next)
    })
    // An update reloads the page, so pick up where it is; the answer to an old check is not news.
    updates.status().then((now) => {
      if (!heard && now.state !== "current" && now.state !== "error") setStatus(now)
    }).catch(() => {})
    return stop
  }, [updates])
  if (!updates) return null
  return {
    status,
    clear: () => setStatus({ state: "idle" }),
    run: () => {
      // What the app shows comes from the server: a newer build there is an update too.
      if (status.state !== "restart") void takeServerBuild()
      const action = status.state === "restart" ? updates.restart() : updates.check()
      action.catch((cause: unknown) => setStatus({ state: "error", message: shellError(cause) }))
    },
  }
}

/** An error from the shell, without the wrapper Electron puts around it. */
export function shellError(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : String(cause)
  return message.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, "")
}

/** Whether this window can add projects from its own computer: UCCH Native, new enough. */
export function useLocalProjects() {
  return useSyncExternalStore(never, () => (peerBridge()?.side === "cloud" ? peerBridge()?.projects : undefined), () => undefined)
}
