import type { IpcRenderer } from "electron";
import type { PeerList } from "./peer.js";
import type { UpdateStatus } from "./update/status.js";

/** What both pages may ask of the shell. `side` is the page's own. */
export function peerBridge(ipc: IpcRenderer, side: "cloud" | "local") {
  return {
    side,
    createPeerProject: () => ipc.invoke("ucch:create-peer-project") as Promise<void>,
    peers: () => ipc.invoke("ucch:peers") as Promise<PeerList>,
    openPeer: (input: { project: string; session?: string; newSession?: boolean }) => ipc.invoke("ucch:open-peer", input) as Promise<void>,
    openLocalFolder: (input: { gitInit: boolean }) => ipc.invoke("ucch:open-local-folder", input) as Promise<boolean>,
    updates: {
      status: () => ipc.invoke("ucch:update-status") as Promise<UpdateStatus>,
      check: () => ipc.invoke("ucch:update-check") as Promise<void>,
      restart: () => ipc.invoke("ucch:restart-for-update") as Promise<void>,
      onStatus: (listener: (status: UpdateStatus) => void) => {
        const handler = (_event: unknown, status: UpdateStatus) => listener(status);
        ipc.on("ucch:update-status", handler);
        return () => void ipc.removeListener("ucch:update-status", handler);
      },
    },
  };
}
