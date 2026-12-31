import { contextBridge, ipcRenderer } from "electron";
import { peerBridge } from "./peer-bridge.js";

/**
 * The cloud page's whole view of the shell: ask for a project on this
 * computer, say where "This device" is drawn, and check for app updates. It
 * is a remote site, so there is no path, file, secret or permission here: the
 * folder and the permission are picked in system dialogs, and the shell
 * checks the page and the owner on each call.
 */
contextBridge.exposeInMainWorld("ucchDesktop", peerBridge(ipcRenderer, "cloud"));
