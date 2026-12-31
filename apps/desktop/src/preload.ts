import { contextBridge, ipcRenderer } from "electron";
import { peerBridge } from "./peer-bridge.js";

/**
 * What the web app may ask the desktop shell (plan14 §1, §3, §6): the
 * `window.ucchNative` of this computer's own page, which the shell draws
 * inside the main window. The cloud page never has it.
 */
contextBridge.exposeInMainWorld("ucchNative", {
  doctor: () => ipcRenderer.invoke("ucch:doctor"),
  openAccount: (path?: string) => ipcRenderer.invoke("ucch:open-account", path),
  nativeSync: (hash: string, action: string, workspaceId?: string) => ipcRenderer.invoke("ucch:native-sync", hash, action, workspaceId),
  computer: {
    state: () => ipcRenderer.invoke("ucch:computer-state"),
    /** Adds a project that is only here to the cloud account. The shell asks for the permission; null when the answer is no. */
    add: (project: string, workspaceId: string) => ipcRenderer.invoke("ucch:computer-add", project, workspaceId),
    /** Confirmed in a system dialog; false when the answer is no. */
    allow: (grant: unknown) => ipcRenderer.invoke("ucch:computer-allow", grant) as Promise<boolean>,
    /** Asks about the work that waits, in a system dialog. */
    answer: () => ipcRenderer.invoke("ucch:computer-answer") as Promise<void>,
    /** Leaves the page, when it fills the whole window. */
    back: () => ipcRenderer.invoke("ucch:computer-back") as Promise<void>,
  },
  cloudImport: {
    options: () => ipcRenderer.invoke("ucch:import-options"),
    owners: (accountId: string) => ipcRenderer.invoke("ucch:import-owners", accountId),
    check: (project: string) => ipcRenderer.invoke("ucch:import-check", project),
    start: (project: string, input: unknown) => ipcRenderer.invoke("ucch:import-start", project, input),
    state: (project: string) => ipcRenderer.invoke("ucch:import-state", project),
    reset: (project: string) => ipcRenderer.invoke("ucch:import-reset", project),
    open: (project: string) => ipcRenderer.invoke("ucch:import-open", project),
  },
  on: (channel: "ucch:computer-changed" | "ucch:device-theme", listener: (payload: unknown) => void) => {
    const handler = (_event: unknown, payload: unknown) => listener(payload);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
});

contextBridge.exposeInMainWorld("ucchDesktop", peerBridge(ipcRenderer, "local"));
