import { contextBridge, ipcRenderer } from "electron";

/**
 * What the web app may ask the desktop shell (plan14 §1, §3, §6): the
 * window's `window.ucchNative`. Present only inside UCCH Native; the web app
 * checks for it to show desktop-only actions (Open folder, Sign in).
 */
contextBridge.exposeInMainWorld("ucchNative", {
  info: () => ipcRenderer.invoke("ucch:shell-info"),
  signIn: (mainUrl?: string) => ipcRenderer.invoke("ucch:sign-in", mainUrl),
  cancelSignIn: () => ipcRenderer.invoke("ucch:sign-in-cancel"),
  signOut: () => ipcRenderer.invoke("ucch:sign-out"),
  openFolder: (input: { workspaceId: string; path: string; gitInit: boolean }) => ipcRenderer.invoke("ucch:open-folder", input),
  pickFolder: () => ipcRenderer.invoke("ucch:pick-folder") as Promise<string | null>,
  restartForUpdate: () => ipcRenderer.invoke("ucch:restart-for-update"),
  on: (channel: "ucch:updated" | "ucch:shell-update" | "ucch:sign-in-code", listener: (payload: unknown) => void) => {
    const handler = (_event: unknown, payload: unknown) => listener(payload);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
});
