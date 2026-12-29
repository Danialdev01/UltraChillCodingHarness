import { useEffect, useState, useSyncExternalStore } from "react"
import { useQuery } from "@tanstack/react-query"
import type { GitAccount, NodeDoctorReport } from "@ucch/protocol"
import type { GitOwner } from "@/lib/git-hosts-api"

export interface DesktopInfo {
  device: { nodeId: string; name: string } | null
  online?: boolean
  loginExpired?: boolean
  outboxFull?: boolean
  /** Usage rows waiting for main; reported by the desktop shell's headless link. */
  queuedUsage?: number
  queuedChanges?: number
  queuedMessages?: number
}

interface DesktopBridge {
  info(): Promise<DesktopInfo>
  pickFolder(): Promise<string | null>
  nativeSync?(hash: string, action: "status" | "enable" | "disable", workspaceId?: string): Promise<{ enabled: boolean; state: string; conflicts: number; workspaceId?: string }>
  canCreateFolder?: boolean
  openFolder(input: { workspaceId: string; path: string; gitInit: boolean; create?: { name: string; remote?: string } }): Promise<{ hash: string }>
  signIn(): Promise<{ ok: boolean; error?: string }>
  /** Shows the account on the main server, signed in as in a browser. Absent in older shells. */
  openAccount?(path?: string): Promise<void>
  cloudImport?: CloudImportBridge
  /** Checks each step between this computer and main. Absent in older shells. */
  doctor?(): Promise<NodeDoctorReport>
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

export function useDesktop() {
  return useQuery({
    queryKey: ["native-shell"],
    queryFn: async () => {
      const shell = desktopBridge()
      if (!shell) return null
      const info = await shell.info()
      return { ...info, online: navigator.onLine && info.online !== false }
    },
    networkMode: "always",
    refetchInterval: desktopBridge() ? 5000 : false,
    staleTime: 3000,
    retry: false,
  })
}

export function connectionNotice(info: DesktopInfo) {
  if (info.loginExpired) return info.online === false
    ? "Working offline. Login expired. Sign in again when you’re online."
    : "Login expired. Sign in again to continue."
  if (info.online === false) {
    const queue = info.queuedChanges != null || info.queuedMessages != null
      ? ` · ${info.queuedChanges ?? 0} changes and ${info.queuedMessages ?? 0} messages queued` : ""
    return "Working offline" + queue
  }
  return null
}

// -- The other side of the app: this computer's projects on the cloud's page, and the cloud's on this computer's --

export interface PeerSession { hash: string; title: string; status: string; lastActivityAt: string }
export interface PeerProject { hash: string; name: string; stack: string | null; sessions: PeerSession[] }
export interface PeerList {
  side: "cloud" | "local"
  unavailable: "offline" | "signed-out" | "other-account" | null
  projects: PeerProject[]
}

/** On both pages inside UCCH Native (`peer-bridge.ts`); absent in browsers and older shells. */
interface PeerBridge {
  /** Which page this is. */
  side: "cloud" | "local"
  peers(): Promise<PeerList>
  createPeerProject?(): Promise<void>
  openPeer(input: { project: string; session?: string; newSession?: boolean }): Promise<void>
  openLocalFolder(input: { gitInit: boolean }): Promise<boolean>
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

/** Which page of UCCH Native this is, or null in a browser (and while rendering on the server). */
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
      const action = status.state === "restart" ? updates.restart() : updates.check()
      action.catch((cause: unknown) => setStatus({ state: "error", message: shellError(cause) }))
    },
  }
}

export function usePeers(enabled: boolean) {
  return useQuery({
    queryKey: ["desktop-peers"],
    queryFn: async () => (await peerBridge()?.peers()) ?? null,
    enabled,
    networkMode: "always",
    refetchInterval: 10_000,
    staleTime: 3000,
    retry: false,
  })
}

/** An error from the shell, without the wrapper Electron puts around it. */
export function shellError(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : String(cause)
  return message.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, "")
}
