import { useEffect, useState, useSyncExternalStore } from "react"
import type { GitAccount, NodeDoctorReport } from "@ucch/protocol"
import { takeServerBuild } from "@/lib/app-update"
import type { GitOwner } from "@/lib/git-hosts-api"

/** Only in the window with this computer's settings (`/computer`), never on the cloud's page (`preload.ts`). */
interface DesktopBridge {
  nativeSync(hash: string, action: "status" | "enable" | "disable", workspaceId?: string): Promise<{ enabled: boolean; state: string; conflicts: number; workspaceId?: string }>
  computer: {
    state(): Promise<ComputerState>
    /** False when the person closed the folder picker. */
    connect(project: string, how: "clone" | "folder"): Promise<boolean>
  }
  /** Shows a page of the cloud account in the app's main window. */
  openAccount(path?: string): Promise<void>
  cloudImport: CloudImportBridge
  /** Checks each step between this computer and main. */
  doctor(): Promise<NodeDoctorReport>
  on(channel: "ucch:computer-changed", listener: () => void): () => void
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
  projects: ComputerProject[]
  /** The cloud project the window was opened to connect. */
  connect: { hash: string; name: string; repo: string | null } | null
  /** Where clones go. */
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
  /** Opens the window with this computer's settings, to connect a project when one is named. Absent in older shells. */
  openComputer?(project?: string): Promise<void>
  computerFor?(project: string): Promise<ComputerLink | null>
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
  | { state: "installing" }
  | { state: "waiting" }
  | { state: "updated"; version: string }
  | { state: "restart"; version: string }
  | { state: "error"; message: string }

export function peerBridge() {
  return typeof window === "undefined" ? undefined : (window as Window & { ucchDesktop?: PeerBridge }).ucchDesktop
}

const never = () => () => {}

/** `cloud` in UCCH Native's main window, `local` in the one with this computer's settings; null in a browser, and while rendering on the server. */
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
