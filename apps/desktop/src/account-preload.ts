import { contextBridge, ipcRenderer } from "electron";
import { peerBridge } from "./peer-bridge.js";

/**
 * The cloud page's whole view of the shell: open this computer's window, ask
 * whether a project is on this computer, and check for app updates. It is a
 * remote site, so there is no path, file, secret or permission here; the
 * shell checks the page and the owner on each call.
 */
contextBridge.exposeInMainWorld("ucchDesktop", peerBridge(ipcRenderer, "cloud"));
