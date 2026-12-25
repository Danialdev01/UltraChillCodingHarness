import { contextBridge, ipcRenderer } from "electron";
import { peerBridge } from "./peer-bridge.js";

/**
 * The cloud page's whole view of the shell: list and open this computer's
 * projects, and check for app updates. It is a remote site, so there is no path, file, secret or
 * account action here; the shell checks the page and the owner on each call.
 */
contextBridge.exposeInMainWorld("ucchDesktop", peerBridge(ipcRenderer, "cloud"));
