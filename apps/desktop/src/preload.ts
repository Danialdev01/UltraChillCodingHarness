import { contextBridge, ipcRenderer } from "electron";
import { peerBridge } from "./peer-bridge.js";

/**
 * What the web app may ask the desktop shell (plan14 §1, §3, §6): the
 * `window.ucchNative` of the window with this computer's settings. The cloud
 * page never has it.
 */
contextBridge.exposeInMainWorld("ucchNative", {
  doctor: () => ipcRenderer.invoke("ucch:doctor"),
  openAccount: (path?: string) => ipcRenderer.invoke("ucch:open-account", path),
  nativeSync: (hash: string, action: string, workspaceId?: string) => ipcRenderer.invoke("ucch:native-sync", hash, action, workspaceId),
  computer: {
    state: () => ipcRenderer.invoke("ucch:computer-state"),
    connect: (project: string, how: "clone" | "folder") => ipcRenderer.invoke("ucch:computer-connect", project, how) as Promise<boolean>,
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
  on: (channel: "ucch:computer-changed", listener: (payload: unknown) => void) => {
    const handler = (_event: unknown, payload: unknown) => listener(payload);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
});

contextBridge.exposeInMainWorld("ucchDesktop", peerBridge(ipcRenderer, "local"));
