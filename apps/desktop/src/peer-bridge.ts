import type { IpcRenderer } from "electron";
import type { UpdateStatus } from "./update/status.js";

/** What the cloud page learns of this computer for one of its projects. */
export interface ComputerLink {
  nodeId: string;
  name: string;
  /** The project has a folder here. */
  connected: boolean;
  /** Its owner allows work from the cloud for it. */
  allowed: boolean;
}

/** What both pages may ask of the shell. `side` is the page's own. */
export function peerBridge(ipc: IpcRenderer, side: "cloud" | "local") {
  return {
    side,
    /** Opens the window with this computer's settings; with a cloud project's hash, to connect that one. */
    openComputer: (project?: string) => ipc.invoke("ucch:open-computer", project) as Promise<void>,
    /** Null while this computer is not linked to the account. */
    computerFor: (project: string) => ipc.invoke("ucch:computer-for", project) as Promise<ComputerLink | null>,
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
