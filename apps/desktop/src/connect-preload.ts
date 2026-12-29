import { contextBridge, ipcRenderer } from "electron";

/** All the "which server?" page can do (connect.ts). */
contextBridge.exposeInMainWorld("ucchConnect", {
  connect: (url: string) => ipcRenderer.invoke("ucch:connect", url),
  cancel: () => ipcRenderer.invoke("ucch:connect-cancel"),
});
