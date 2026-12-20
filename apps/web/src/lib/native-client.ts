import { useQuery } from "@tanstack/react-query"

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
  openFolder(input: { workspaceId: string; path: string; gitInit: boolean }): Promise<{ hash: string }>
  signIn(): Promise<{ ok: boolean; error?: string }>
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
