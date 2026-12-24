import type { IpcRenderer } from "electron";
import type { PeerList } from "./peer.js";

/** What both pages may ask of the shell. `side` is the page's own. */
export function peerBridge(ipc: IpcRenderer, side: "cloud" | "local") {
  return {
    side,
    createPeerProject: () => ipc.invoke("ucch:create-peer-project") as Promise<void>,
    peers: () => ipc.invoke("ucch:peers") as Promise<PeerList>,
    openPeer: (input: { project: string; session?: string; newSession?: boolean }) => ipc.invoke("ucch:open-peer", input) as Promise<void>,
    openLocalFolder: (input: { gitInit: boolean }) => ipc.invoke("ucch:open-local-folder", input) as Promise<boolean>,
  };
}
