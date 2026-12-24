import { contextBridge, ipcRenderer } from "electron";
import { peerBridge } from "./peer-bridge.js";

/**
 * What the web app may ask the desktop shell (plan14 §1, §3, §6): the
 * window's `window.ucchNative`. Present only inside UCCH Native; the web app
 * checks for it to show desktop-only actions (Open folder, Sign in).
 */
contextBridge.exposeInMainWorld("ucchNative", {
  info: () => ipcRenderer.invoke("ucch:shell-info"),
  signIn: (mainUrl?: string) => ipcRenderer.invoke("ucch:sign-in", mainUrl),
  cancelSignIn: () => ipcRenderer.invoke("ucch:sign-in-cancel"),
  openAccount: (path?: string) => ipcRenderer.invoke("ucch:open-account", path),
  signOut: () => ipcRenderer.invoke("ucch:sign-out"),
  nativeSync: (hash: string, action: string, workspaceId?: string) => ipcRenderer.invoke("ucch:native-sync", hash, action, workspaceId),
  canCreateFolder: true,
  openFolder: (input: { workspaceId: string; path: string; gitInit: boolean; create?: { name: string; remote?: string } }) => ipcRenderer.invoke("ucch:open-folder", input),
  pickFolder: () => ipcRenderer.invoke("ucch:pick-folder") as Promise<string | null>,
  cloudImport: {
    options: () => ipcRenderer.invoke("ucch:import-options"),
    owners: (accountId: string) => ipcRenderer.invoke("ucch:import-owners", accountId),
    check: (project: string) => ipcRenderer.invoke("ucch:import-check", project),
    start: (project: string, input: unknown) => ipcRenderer.invoke("ucch:import-start", project, input),
    state: (project: string) => ipcRenderer.invoke("ucch:import-state", project),
    reset: (project: string) => ipcRenderer.invoke("ucch:import-reset", project),
    open: (project: string) => ipcRenderer.invoke("ucch:import-open", project),
  },
  restartForUpdate: () => ipcRenderer.invoke("ucch:restart-for-update"),
  on: (channel: "ucch:updated" | "ucch:shell-update" | "ucch:sign-in-code", listener: (payload: unknown) => void) => {
    const handler = (_event: unknown, payload: unknown) => listener(payload);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
});

contextBridge.exposeInMainWorld("ucchDesktop", peerBridge(ipcRenderer, "local"));
