import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { arch, hostname, release } from "node:os";
import { join } from "node:path";
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, powerMonitor, safeStorage, session, shell, Tray } from "electron";
import electronUpdater from "electron-updater";
import { forgetDeviceKey, loadOrCreateDeviceKey, type DeviceKey } from "./keys.js";
import { isRuntimeUrl, localHeaders } from "./local-request.js";
import { layoutFor } from "./layout.js";
import { UtilityRuntime } from "./runtime.js";
import { loadSettings, saveSettings, type ShellSettings } from "./settings.js";
import { describeOs, signIn } from "./sign-in.js";
import { AppLayerManager } from "./update/app-layer.js";
import { IdleTracker } from "./update/idle.js";
import { DEFAULT_RELEASE_REPO, parsePublicKey } from "./update/manifest.js";
import { UpdateScheduler } from "./update/scheduler.js";
import { ShellUpdater, type AutoUpdaterLike } from "./update/shell.js";

/**
 * UCCH Native's main process (plan14 Architecture, §1, §6, §8): one
 * instance, a tray icon, the window that always loads the local runtime,
 * sign-in through the browser, and the two update layers.
 *
 * Build-time constants (esbuild `define`): the default main URL, the release
 * repository, the release public key and the link protocol.
 */

declare const __UCCH_DEFAULT_MAIN__: string;
declare const __UCCH_RELEASE_REPO__: string;
declare const __UCCH_RELEASE_PUBLIC_KEY__: string;
declare const __UCCH_PROTOCOL__: number;

const DEFAULT_MAIN = typeof __UCCH_DEFAULT_MAIN__ === "string" ? __UCCH_DEFAULT_MAIN__ : "https://ucch.danialirfan.dev";
const RELEASE_REPO = typeof __UCCH_RELEASE_REPO__ === "string" ? __UCCH_RELEASE_REPO__ : DEFAULT_RELEASE_REPO;
const RELEASE_KEY = typeof __UCCH_RELEASE_PUBLIC_KEY__ === "string" ? __UCCH_RELEASE_PUBLIC_KEY__ : "";
const PROTOCOL = typeof __UCCH_PROTOCOL__ === "number" ? __UCCH_PROTOCOL__ : 1;
const SMOKE = process.argv.includes("--smoke");
const HIDDEN_START = process.argv.includes("--hidden");

const layout = layoutFor(app.getPath("userData"));
const log = (message: string) => console.log(`[ucch] ${message}`);
const idle = new IdleTracker();
let settings: ShellSettings;
let deviceKey: DeviceKey;
let window: BrowserWindow | null = null;
let tray: Tray | null = null;
let quitting = false;
let scheduler: UpdateScheduler | null = null;
let signInAbort: AbortController | null = null;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => showWindow());
  void app.whenReady().then(boot).catch((error: unknown) => {
    log(`failed to start: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    if (SMOKE) app.exit(1);
    else dialog.showErrorBox("UCCH could not start", error instanceof Error ? error.message : String(error));
  });
}

/** The headless runtime's latest `link-state`, for the web app's offline indicator. */
let linkState: { online: boolean; queuedUsage: number; outboxFull: boolean } | null = null;

const runtime = new UtilityRuntime({
  layout,
  shellVersion: app.getVersion(),
  device: () => (settings?.device && secureDeviceKey() ? { nodeId: settings.device.nodeId, keyPem: deviceKey.privateKeyPem, mainUrl: settings.mainUrl } : null),
  onMessage: (message) => {
    idle.onMessage(message);
    const m = message as { type?: string; protocol?: number; online?: unknown; queuedUsage?: unknown; outboxFull?: unknown };
    if (m?.type === "device-revoked") void forgetDevice();
    if (m?.type === "link-state") linkState = { online: m.online === true, queuedUsage: Number(m.queuedUsage) || 0, outboxFull: m.outboxFull === true };
    if (m?.type === "reset") linkState = null;
    if (m?.type === "main-protocol" && typeof m.protocol === "number") scheduler?.onMainProtocol(m.protocol, PROTOCOL);
  },
  onCrash: (which, code) => {
    log(`${which} exited with ${code}`);
    void layers.onRuntimeCrash().then(async (outcome) => {
      if (outcome === "restart" && !quitting) {
        await runtime.stop();
        await layers.startCurrent();
        window?.reload();
      }
    });
  },
  log,
});

const layers = new AppLayerManager({
  layout,
  runtime,
  idle,
  repo: RELEASE_REPO,
  log: { info: log, warn: log },
  onSwapped: (layer) => {
    void loadWindow();
    window?.webContents.send("ucch:updated", { sha: layer.sha, version: layer.version, changelog: `https://github.com/${RELEASE_REPO}/commits/${layer.sha}` });
  },
  onRolledBack: (sha, reason) => log(`rolled back ${sha.slice(0, 12)}: ${reason}`),
});

async function boot(): Promise<void> {
  settings = await loadSettings(layout.settings, DEFAULT_MAIN);
  deviceKey = await loadOrCreateDeviceKey(layout.keys, safeStorage);
  if (!deviceKey.protected) log("no OS keychain: the device key is kept in a 0600 file");
  app.setLoginItemSettings({ openAtLogin: settings.autostart, args: ["--hidden"] });

  // The window's requests carry the launch secret; nothing else may drive the runtime (§8).
  session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
    callback({ requestHeaders: localHeaders(details.requestHeaders, details.url, runtime.origin, runtime.secret) });
  });

  await layers.init();
  await adoptBundledLayer();
  const layer = await layers.startCurrent();
  if (SMOKE) {
    const ok = layer !== null && (await runtime.healthy());
    log(ok ? "smoke: runtime up, /health OK" : "smoke: runtime did not come up");
    await runtime.stop();
    app.exit(ok ? 0 : 1);
    return;
  }

  createTray();
  if (!HIDDEN_START) showWindow();
  registerIpc();
  startUpdates();
  powerMonitor.on("resume", () => scheduler?.onOnline());
}

/** The layer the shell was built with (`<resources>/app-layer`), so the app works before it has been online. */
async function adoptBundledLayer(): Promise<void> {
  const dir = join(process.resourcesPath, "app-layer");
  const info = await readFile(join(dir, "app-layer.json"), "utf8")
    .then((t) => JSON.parse(t) as { sha: string; version: string; sha256?: string })
    .catch(() => null);
  if (info) await layers.adoptBundled(join(dir, "app-layer.tar.gz"), info);
}

function startUpdates(): void {
  if (!RELEASE_KEY) {
    log("no release key built in: updates are off");
    return;
  }
  const shellUpdater = new ShellUpdater({
    // The slice ShellUpdater uses; electron-updater types `on` through a typed emitter.
    updater: electronUpdater.autoUpdater as unknown as AutoUpdaterLike,
    version: app.getVersion(),
    log: { warn: log },
    onState: (state) => window?.webContents.send("ucch:shell-update", state),
  });
  scheduler = new UpdateScheduler({ layers, shell: shellUpdater, repo: RELEASE_REPO, publicKey: parsePublicKey(RELEASE_KEY), shellVersion: app.getVersion(), log: { info: log, warn: log } });
  scheduler.start();
  ipcMain.handle("ucch:restart-for-update", () => shellUpdater.restartNow());
}

async function loadWindow(): Promise<void> {
  if (!window) return;
  await window.loadURL(runtime.origin);
}

function showWindow(): void {
  if (window) {
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    return;
  }
  window = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 720,
    minHeight: 480,
    title: "UCCH",
    backgroundColor: "#0b0b0c",
    autoHideMenuBar: true,
    webPreferences: { preload: join(__dirname, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  // Links out of the app open in the default browser, never in this window.
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url) && !isRuntimeUrl(url, runtime.origin)) void shell.openExternal(url);
    return { action: "deny" };
  });
  window.webContents.on("will-redirect", (event, url) => {
    if (!isRuntimeUrl(url, runtime.origin)) event.preventDefault();
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (!isRuntimeUrl(url, runtime.origin)) {
      event.preventDefault();
      if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    }
  });
  window.on("close", (event) => {
    if (quitting || !settings.autostart) return;
    // Minimise to the tray: Sync and remote control keep working (§1 Autostart).
    event.preventDefault();
    window?.hide();
  });
  window.on("hide", () => {
    idle.setHidden(true);
    scheduler?.onHidden();
  });
  window.on("show", () => idle.setHidden(false));
  window.on("closed", () => {
    window = null;
    idle.setHidden(true);
  });
  void loadWindow();
}

function createTray(): void {
  const icon = nativeImage.createFromPath(join(process.resourcesPath, "icon.png"));
  tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon.resize({ width: 16, height: 16 }));
  tray.setToolTip("UCCH");
  tray.on("click", () => showWindow());
  refreshTray();
}

function refreshTray(): void {
  tray?.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Open UCCH", click: () => showWindow() },
      { label: settings.device ? `Signed in as ${settings.device.name}` : "Sign in…", enabled: !settings.device, click: () => void startSignIn() },
      { label: "Check for updates", click: () => void scheduler?.check() },
      { type: "separator" },
      {
        label: "Start at login",
        type: "checkbox",
        checked: settings.autostart,
        click: (item) => {
          settings.autostart = item.checked;
          app.setLoginItemSettings({ openAtLogin: item.checked, args: ["--hidden"] });
          void saveSettings(layout.settings, settings);
        },
      },
      { type: "separator" },
      {
        label: "Quit UCCH",
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    ]),
  );
}

function secureDeviceKey(): boolean {
  return deviceKey.protected && (process.platform !== "linux" || safeStorage.getSelectedStorageBackend() !== "basic_text");
}

/** Sign in (§1): a device code, approved in the default browser. */
async function startSignIn(mainUrl?: string): Promise<{ ok: boolean; error?: string }> {
  signInAbort?.abort();
  const abort = (signInAbort = new AbortController());
  if (!secureDeviceKey()) return { ok: false, error: "Unlock your OS keychain and restart UCCH before signing in" };
  if (settings.device) return { ok: false, error: "Sign out before changing accounts" };
  const origin = (mainUrl ?? settings.mainUrl).replace(/\/+$/, "");
  try {
    const result = await signIn({
      mainUrl: origin,
      device: {
        publicKey: deviceKey.publicKey,
        name: hostname().slice(0, 64) || "My computer",
        os: process.platform === "win32" ? "windows" : process.platform === "darwin" ? "darwin" : "linux",
        arch: arch(),
        hostname: hostname(),
        label: await describeOs(process.platform, release(), () => readFile("/etc/os-release", "utf8").catch(() => null)),
        shellVersion: app.getVersion(),
        ...((await layers.currentLayer().catch(() => null))?.version ? { appVersion: (await layers.currentLayer())!.version } : {}),
      },
      open: (url) => shell.openExternal(url),
      onCode: (started) => window?.webContents.send("ucch:sign-in-code", { userCode: started.userCode, expiresAt: started.expiresAt }),
      signal: abort.signal,
    });
    if (result.status !== "approved") return { ok: false, error: result.status };
    if (abort.signal.aborted) return { ok: false, error: "cancelled" };
    settings.mainUrl = origin;
    settings.device = { nodeId: result.nodeId, name: result.name, wsUrl: result.wsUrl };
    await saveSettings(layout.settings, settings);
    refreshTray();
    const current = layers.state.current;
    if (current) runtime.startHeadless(layers.versionDir(current), await layers.layerInfo(current));
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** A revoked device (signed out from Account → Devices): forget the key and the grant, so the next sign-in starts fresh. */
async function forgetDevice(): Promise<void> {
  signInAbort?.abort();
  await runtime.forgetHeadless();
  settings.device = null;
  await saveSettings(layout.settings, settings);
  await forgetDeviceKey(layout.keys);
  deviceKey = await loadOrCreateDeviceKey(layout.keys, safeStorage);
  refreshTray();
}

async function chooseDistro(path: string): Promise<string | null | undefined> {
  if (process.platform !== "win32") return null;
  const unc = /^[/\\]{2}wsl(?:\$|\.localhost)[/\\]([^/\\]+)/i.exec(path);
  const output = await promisify(execFile)("wsl.exe", ["--list", "--verbose"], {
    encoding: "utf16le", windowsHide: true, timeout: 5000,
  }).then(({ stdout }) => stdout, () => "");
  const distros = output.split(/\r?\n/).flatMap((line) => {
    const name = /^\s*\*?\s*([a-z0-9][a-z0-9._-]*)\s+.+\s+2\s*$/i.exec(line)?.[1];
    return name ? [name] : [];
  });
  if (unc) {
    const distro = distros.find((name) => name.toLowerCase() === unc[1]!.toLowerCase());
    if (!distro) throw new Error("Choose a folder in an installed WSL2 distribution");
    return distro;
  }
  if (!distros.length) return null;
  const { response } = await dialog.showMessageBox({
    message: "Where should this project run commands?",
    detail: "Files stay in the selected folder. To store them in Linux, cancel and choose a folder under Linux in File Explorer.",
    buttons: ["Windows", ...distros.map((name) => "WSL2 · " + name), "Cancel"],
    cancelId: distros.length + 1,
  });
  return response === 0 ? null : distros[response - 1];
}

function registerIpc(): void {
  ipcMain.handle("ucch:shell-info", () => ({
    version: app.getVersion(),
    platform: process.platform,
    mainUrl: settings.mainUrl,
    device: settings.device,
    keyProtected: secureDeviceKey(),
    // The headless link's last report (plan14 §4): absent until it has reported.
    ...(settings.device && linkState ? linkState : {}),
  }));
  ipcMain.handle("ucch:sign-in", (_event, mainUrl?: string) => startSignIn(typeof mainUrl === "string" ? mainUrl : undefined));
  ipcMain.handle("ucch:sign-in-cancel", () => signInAbort?.abort());
  ipcMain.handle("ucch:sign-out", () => forgetDevice());
  let selection: string | null = null;
  function checkPicker(event: Electron.IpcMainInvokeEvent) {
    if (!window || event.sender !== window.webContents || event.senderFrame !== event.sender.mainFrame ||
        !isRuntimeUrl(event.sender.mainFrame.url, runtime.origin)) throw new Error("Invalid picker origin");
    return window;
  }
  ipcMain.handle("ucch:pick-folder", async (event) => {
    const owner = checkPicker(event);
    const picked = await dialog.showOpenDialog(owner, { properties: ["openDirectory", "createDirectory"], title: "Open a folder as a project" });
    selection = picked.canceled ? null : (picked.filePaths[0] ?? null);
    return selection;
  });
  ipcMain.handle("ucch:open-folder", async (event, input: { workspaceId: string; path: string; gitInit: boolean }) => {
    checkPicker(event);
    if (!selection || selection !== input.path) throw new Error("Choose the folder again");
    const path = selection;
    selection = null;
    const distro = await chooseDistro(path);
    if (distro === undefined) throw new Error("Folder selection cancelled");
    const response = await fetch(runtime.origin + "/api/native/folders", {
      method: "POST", redirect: "error",
      headers: { "content-type": "application/json", "x-ucch-local": runtime.secret, "x-ucch-picker": runtime.secret, origin: runtime.origin },
      body: JSON.stringify({ workspaceId: input.workspaceId, path, gitInit: input.gitInit, distro }),
    });
    const result = await response.json() as { hash?: string; error?: string };
    if (!response.ok) throw new Error(result.error ?? "Could not open folder");
    return result;
  });
}

app.on("before-quit", () => {
  quitting = true;
  scheduler?.stop();
});
let runtimeStopped = false;
app.on("will-quit", (event) => {
  if (runtimeStopped) return;
  // Stop the runtime first, so PGlite closes cleanly and no agent is left behind.
  event.preventDefault();
  runtimeStopped = true;
  void runtime.stop().finally(() => app.exit(0));
});
app.on("window-all-closed", () => {
  // Stays in the tray; quitting is from the tray menu.
});
