import type { IpcRenderer } from "electron";
import type { MadeProject, NewLocalProject, PickedFolder } from "./local-project.js";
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

/** This computer, as the "This device" choice of a new project shows it. */
export interface ThisDevice {
  nodeId: string | null;
  name: string;
  /** Why no project can be made here now. */
  problem: string | null;
  /** The name of the folder new projects go in. */
  folder: string;
}

/** What both pages may ask of the shell. `side` is the page's own. */
export function peerBridge(ipc: IpcRenderer, side: "cloud" | "local") {
  return {
    side,
    /** Shows "This device", with this computer's settings. */
    openComputer: () => ipc.invoke("ucch:open-computer") as Promise<void>,
    /** Null while this computer is not linked to the account. */
    computerFor: (project: string) => ipc.invoke("ucch:computer-for", project) as Promise<ComputerLink | null>,
    projects: {
      device: () => ipc.invoke("ucch:this-device") as Promise<ThisDevice>,
      /** Null when the person closed the picker. */
      chooseFolder: () => ipc.invoke("ucch:choose-folder") as Promise<PickedFolder | null>,
      /** Asks the person for the permission first; null when they said no. */
      create: (input: NewLocalProject) => ipc.invoke("ucch:create-project", input) as Promise<MadeProject | null>,
      /** Gives a cloud project a folder here, all in system dialogs. False when the person said no. */
      connect: (project: string) => ipc.invoke("ucch:connect-project", project) as Promise<boolean>,
    },
    /** Where the "This device" page has room, in the page's own pixels; null while something covers it. */
    placeDevice: (area: { x: number; y: number; width: number; height: number } | null, theme: "light" | "dark") => ipc.invoke("ucch:place-device", area, theme) as Promise<void>,
    server: {
      host: () => ipc.invoke("ucch:server-host") as Promise<string>,
      change: () => ipc.invoke("ucch:server-change") as Promise<void>,
    },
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
