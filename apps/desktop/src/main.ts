import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { open, readFile } from "node:fs/promises";
import { arch, hostname, release } from "node:os";
import { join } from "node:path";
import { app, BaseWindow, dialog, ipcMain, Menu, nativeImage, Notification, powerMonitor, safeStorage, session, shell, Tray, WebContentsView } from "electron";
import electronUpdater from "electron-updater";
import { accountErrorPage, accountNavigation, accountPermission, changeServerUrl, openLocalUrl } from "./account.js";
import { checkServer, connectPage } from "./connect.js";
import { nativeSync } from "./native-sync.js";
import { CloudImports, type ImportInput } from "./cloud-import.js";
import { CloudSession, type CloudFetch } from "./cloud-session.js";
import { forgetDeviceKey, loadOrCreateDeviceKey, type DeviceKey } from "./keys.js";
import { isRuntimeUrl, localHeaders } from "./local-request.js";
import { layoutFor } from "./layout.js";
import { cloudPath, creationPath, listProjects, moveFrom, peerPath, workspaceOf, type PeerList, type PeerPlaces } from "./peer.js";
import { UtilityRuntime } from "./runtime.js";
import { loadSettings, saveSettings, type ShellSettings } from "./settings.js";
import { describeOs, signIn } from "./sign-in.js";
import { AppLayerManager } from "./update/app-layer.js";
import { IdleTracker } from "./update/idle.js";
import { DEFAULT_RELEASE_REPO, parsePublicKey } from "./update/manifest.js";
import { UpdateScheduler } from "./update/scheduler.js";
import { ShellUpdater, type AutoUpdaterLike } from "./update/shell.js";
import type { UpdateStatus } from "./update/status.js";

/**
 * UCCH Native's main process (plan14 Architecture, §1, §6, §8): one
 * instance, a tray icon, one window, and the two update layers. The window
 * holds two pages and shows one: the cloud account, where the person signs
 * in, and this computer's projects, served by the local runtime. The local
 * page opens only for the account that owns this computer's projects.
 *
 * Build-time constants (esbuild `define`): the suggested main URL, the release
 * repository, the release public key and the link protocol.
 */

declare const __UCCH_DEFAULT_MAIN__: string;
declare const __UCCH_RELEASE_REPO__: string;
declare const __UCCH_RELEASE_PUBLIC_KEY__: string;
declare const __UCCH_PROTOCOL__: number;

/** Only pre-fills the "which server?" screen; the person chooses. */
const SUGGESTED_MAIN = typeof __UCCH_DEFAULT_MAIN__ === "string" ? __UCCH_DEFAULT_MAIN__ : "";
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
let window: BaseWindow | null = null;
/** The page of this computer's projects: the local runtime, with the full preload. */
let localView: WebContentsView | null = null;
/** The cloud account: a remote site, so a small preload and cookies of its own. */
let cloudView: WebContentsView | null = null;
/** "Which server?" (connect.ts), over the other two while it is open. */
let connectView: WebContentsView | null = null;
let tray: Tray | null = null;
let quitting = false;
/** Set once the runtime has been started; a second launch can ask for the window before that. */
let runtimeStarted = false;
let showWhenStarted = !HIDDEN_START;
let scheduler: UpdateScheduler | null = null;
let shellUpdater: ShellUpdater | null = null;
let signInAbort: AbortController | null = null;

// Under a window manager Chromium does not recognise, it skips a running
// Secret Service and keeps keys in plain text, and sign-in is then refused.
if (process.platform === "linux" && !/KDE/i.test(process.env.XDG_CURRENT_DESKTOP ?? "") && !app.commandLine.hasSwitch("password-store")) {
  app.commandLine.appendSwitch("password-store", "gnome-libsecret");
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => showLastView());
  void app.whenReady().then(boot).catch((error: unknown) => {
    log(`failed to start: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    if (SMOKE) app.exit(1);
    else dialog.showErrorBox("UCCH could not start", error instanceof Error ? error.message : String(error));
  });
}

/** The headless runtime's latest `link-state`, for the web app's offline indicator. */
let linkState: { online: boolean; queuedUsage: number; outboxFull: boolean } | null = null;

/** What the cloud has done on this computer now, for the tray (plan17 Phase 6). */
let cloudWork = { waiting: 0, running: 0 };

function showCloudWork(message: unknown): void {
  const { waiting, running } = message as { waiting?: unknown; running?: unknown };
  cloudWork = { waiting: Number(waiting) || 0, running: Number(running) || 0 };
  if (tray) refreshTray();
}

/** Someone's word is needed: said outside the window too, which may be closed. Allowing it happens only in the window. */
function askCloudWork(message: unknown): void {
  const { title, body } = message as { title?: unknown; body?: unknown };
  if (!Notification.isSupported()) return;
  const notice = new Notification({ title: String(title ?? "").slice(0, 100), body: String(body ?? "").slice(0, 500) });
  notice.on("click", () => showLocal("/"));
  notice.show();
}

const runtime = new UtilityRuntime({
  layout,
  shellVersion: app.getVersion(),
  device: () => (settings?.device && settings.mainUrl && secureDeviceKey() ? { nodeId: settings.device.nodeId, keyPem: deviceKey.privateKeyPem, mainUrl: settings.mainUrl } : null),
  onMessage: (message) => {
    idle.onMessage(message);
    const m = message as { type?: string; protocol?: number; online?: unknown; queuedUsage?: unknown; outboxFull?: unknown };
    if (m?.type === "device-revoked") void forgetDevice(true);
    if (m?.type === "link-state") linkState = { online: m.online === true, queuedUsage: Number(m.queuedUsage) || 0, outboxFull: m.outboxFull === true };
    if (m?.type === "sync-approval") void approveSync(message).catch((error: unknown) => log(`sync approval: ${String(error)}`));
    if (m?.type === "delegate-activity") showCloudWork(message);
    if (m?.type === "delegate-consent") askCloudWork(message);
    if (m?.type === "reset") {
      linkState = null;
      cloudWork = { waiting: 0, running: 0 };
      if (tray) refreshTray();
    }
    if (m?.type === "main-protocol" && typeof m.protocol === "number") scheduler?.onMainProtocol(m.protocol, PROTOCOL);
  },
  onCrash: (which, code) => {
    log(`${which} exited with ${code}`);
    void layers.onRuntimeCrash().then(async (outcome) => {
      if (outcome === "restart" && !quitting) {
        await runtime.stop();
        await layers.startCurrent();
        localView?.webContents.reload();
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
    if (localView) void loadLocal("/");
    localView?.webContents.send("ucch:updated", { sha: layer.sha, version: layer.version, changelog: `https://github.com/${RELEASE_REPO}/commits/${layer.sha}` });
  },
  onRolledBack: (sha, reason) => log(`rolled back ${sha.slice(0, 12)}: ${reason}`),
});

async function boot(): Promise<void> {
  settings = await loadSettings(layout.settings);
  deviceKey = await loadOrCreateDeviceKey(layout.keys, safeStorage);
  if (!deviceKey.protected) log("no OS keychain: the device key is kept in a 0600 file");
  app.setLoginItemSettings({ openAtLogin: settings.autostart, args: ["--hidden"] });

  // The window's requests carry the launch secret; nothing else may drive the runtime (§8).
  session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
    callback({ requestHeaders: localHeaders(details.requestHeaders, details.url, runtime.origin, runtime.secret) });
  });

  await layers.init();
  // A swap that fails has already gone back to the version before it.
  const layer = (await adoptBundledLayer()) ? await layers.swapPending().then(() => layers.currentLayer()) : await layers.startCurrent();
  if (SMOKE) {
    const ok = layer !== null && (await runtime.healthy());
    log(ok ? "smoke: runtime up, /health OK" : "smoke: runtime did not come up");
    await runtime.stop();
    app.exit(ok ? 0 : 1);
    return;
  }

  runtimeStarted = true;
  createTray();
  createMenu();
  registerIpc();
  if (showWhenStarted) showLastView();
  startUpdates();
  powerMonitor.on("resume", () => {
    runtime.postHeadless({ type: "check-link" });
    scheduler?.onOnline();
    void syncAccount();
  });
  // Signing in or out replaces this cookie; the timer catches a session ended elsewhere.
  accountSession().cookies.on("changed", (_event, cookie) => {
    if (cookie.name !== "ucch_session") return;
    clearTimeout(cookieTimer);
    cookieTimer = setTimeout(() => void syncAccount(), 500);
  });
  setInterval(() => void syncAccount(), 60_000).unref();
  void syncAccount();
}

/** The layer the shell was built with (`<resources>/app-layer`), so the app works before it has been online. */
async function adoptBundledLayer(): Promise<boolean> {
  const dir = join(process.resourcesPath, "app-layer");
  const info = await readFile(join(dir, "app-layer.json"), "utf8")
    .then((t) => JSON.parse(t) as { sha: string; version: string; sha256?: string })
    .catch(() => null);
  return info ? layers.adoptBundled(join(dir, "app-layer.tar.gz"), info) : false;
}

function startUpdates(): void {
  if (!RELEASE_KEY) {
    log("no release key built in: updates are off");
    return;
  }
  shellUpdater = new ShellUpdater({
    // The slice ShellUpdater uses; electron-updater types `on` through a typed emitter.
    updater: electronUpdater.autoUpdater as unknown as AutoUpdaterLike,
    version: app.getVersion(),
    log: { warn: log },
    onState: (state) => scheduler?.onShellState(state),
  });
  scheduler = new UpdateScheduler({
    layers,
    shell: shellUpdater,
    repo: RELEASE_REPO,
    publicKey: parsePublicKey(RELEASE_KEY),
    shellVersion: app.getVersion(),
    log: { info: log, warn: log },
    onStatus: sendUpdateStatus,
  });
  scheduler.start();
}

function sendUpdateStatus(status: UpdateStatus): void {
  for (const view of [localView, cloudView]) view?.webContents.send("ucch:update-status", status);
}

function checkForUpdates(): void {
  if (scheduler) void scheduler.checkNow();
  else sendUpdateStatus({ state: "error", message: "This copy was built from source, so it cannot update itself. Run the install script again to update." });
}

/** Installs the downloaded shell and starts it again. */
async function restartForUpdate(): Promise<void> {
  if (shellUpdater?.state.kind !== "ready" || quitting) return;
  quitting = true;
  scheduler?.stop();
  // Everything is closed and the lock released first: the new copy starts while this one is still
  // quitting, and would take it for a running app and exit.
  await runtime.stop();
  runtimeStopped = true;
  app.releaseSingleInstanceLock();
  shellUpdater.restartNow();
  // An install that failed does not quit by itself, and there is no runtime left to show.
  setTimeout(() => app.exit(0), 15_000).unref();
}

// -- The cloud account ---------------------------------------------------------

const mainOrigin = () => {
  if (!settings.mainUrl) throw new Error("Choose a server first");
  return new URL(settings.mainUrl).origin;
};
const accountSession = () => session.fromPartition("persist:account");
let cookieTimer: ReturnType<typeof setTimeout> | undefined;

/** A request to main as the person signed in to the cloud page. */
const cloudFetch: CloudFetch = async (path, init = {}) => {
  const origin = mainOrigin();
  return accountSession().fetch(origin + path, {
    method: init.method ?? "GET",
    credentials: "include",
    redirect: "error",
    headers: { accept: "application/json", origin, ...init.headers },
    ...(init.body !== undefined ? { body: init.body as string } : {}),
    signal: AbortSignal.timeout(init.timeoutMs ?? 15_000),
  });
};

/** The same for the local runtime. */
const localFetch: CloudFetch = async (path, init = {}) => {
  return fetch(runtime.origin + path, {
    method: init.method ?? "GET",
    redirect: "error",
    headers: { accept: "application/json", "x-ucch-local": runtime.secret, origin: runtime.origin, ...init.headers },
    ...(init.body !== undefined ? { body: init.body as string } : {}),
    signal: AbortSignal.timeout(init.timeoutMs ?? 15_000),
  });
};

const imports = new CloudImports({
  cloud: cloudFetch,
  local: localFetch,
  read: async (file, offset, length) => {
    const handle = await open(file, "r");
    try {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, offset);
      return buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  },
});

const getJson = (request: (path: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>) => async (path: string) => {
  const response = await request(path);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
};

const cloud = new CloudSession(cloudFetch, () => settings, () => saveSettings(layout.settings, settings));

runtime.routerSession = () => cloud.access === "owner" && settings.owner && settings.mainUrl
  ? { session: accountSession(), origin: mainOrigin(), owner: settings.owner } : null;

/** Learns who is signed in, then follows: the local page's name and lock, and this computer's link. */
async function syncAccount(): Promise<void> {
  if (!settings.mainUrl || changingServer) return;
  await cloud.refresh();
  if (changingServer) return;
  if (cloud.access !== "owner") {
    cloudProjects = [];
    places.cloud.clear();
    places.local.clear();
    closeLocal();
    // Hidden in the tray, the next opening checks for itself (showLastView).
    if (settings.view === "local" && window?.isVisible()) showCloud();
    return;
  }
  if (cloud.profile) runtime.setProfile(cloud.profile);
  if (cloud.online && cloud.profile) await linkDevice().catch((error: unknown) => log(`linking failed: ${String(error)}`));
}

function closeLocal(): void {
  if (!localView) return;
  window?.contentView.removeChildView(localView);
  localView.webContents.close();
  localView = null;
}

let linkChecked = false;
let keychainWarned = false;

/** Links this computer to the account just signed in, with no second approval. */
async function linkDevice(): Promise<void> {
  if (settings.device) {
    if (linkChecked) return;
    const { devices } = (await getJson(cloudFetch)("/api/account/device-nodes")) as { devices: { id: string }[] };
    linkChecked = true;
    // Signed out from the web, or linked to another account by an older version.
    if (!devices.some((d) => d.id === settings.device?.nodeId)) await forgetDevice(true);
    return;
  }
  if (settings.linkPaused || signInAbort) return;
  const result = await startSignIn();
  if (result.ok || result.error === "cancelled") return;
  log(`this computer was not linked: ${result.error ?? "unknown"}`);
  if (!secureDeviceKey() && !keychainWarned) {
    keychainWarned = true;
    dialog.showErrorBox("This computer is not linked to your account", `${result.error}. Your projects on this computer still open, but device synchronization is unavailable.`);
  }
}

// -- The window ------------------------------------------------------------------

/** Opens what was open last; a launch still in progress shows it once the runtime is up. */
function showLastView(): void {
  if (!runtimeStarted) showWhenStarted = true;
  else if (settings.view === "local" && settings.mainUrl && cloud.access === "owner") showLocal();
  else showCloud();
}

function ensureWindow(): BaseWindow {
  if (window) return window;
  const made = new BaseWindow({
    width: 1400,
    height: 900,
    minWidth: 720,
    minHeight: 480,
    title: "UCCH",
    backgroundColor: "#0b0b0c",
    autoHideMenuBar: true,
  });
  window = made;
  made.on("resize", fitViews);
  made.on("focus", () => void syncAccount());
  made.on("close", (event) => {
    if (quitting || !settings.autostart) return;
    // Minimise to the tray: work on this computer carries on (§1 Autostart).
    event.preventDefault();
    made.hide();
  });
  made.on("hide", () => {
    idle.setHidden(true);
    scheduler?.onHidden();
  });
  made.on("show", () => idle.setHidden(false));
  made.on("closed", () => {
    window = null;
    // A BaseWindow does not close its views' pages itself.
    for (const view of [localView, cloudView, connectView]) view?.webContents.close();
    localView = null;
    cloudView = null;
    connectView = null;
    idle.setHidden(true);
  });
  return made;
}

function fitViews(): void {
  if (!window) return;
  const [width = 0, height = 0] = window.getContentSize();
  for (const view of [localView, cloudView, connectView]) view?.setBounds({ x: 0, y: 0, width, height });
}

function showSide(view: ShellSettings["view"]): void {
  const target = ensureWindow();
  closeConnect();
  cloudView?.setVisible(view === "account");
  localView?.setVisible(view === "local");
  fitViews();
  if (settings.view !== view) {
    settings.view = view;
    void saveSettings(layout.settings, settings);
  }
  if (target.isMinimized()) target.restore();
  target.show();
  target.focus();
  (view === "local" ? localView : cloudView)?.webContents.focus();
}

/**
 * The person's account on the main server, as in a browser: they sign in on
 * main's own page. It is a remote site, so it never gets the local preload
 * or the launch secret; `account-preload.ts` is all it can ask of the shell.
 */
function showCloud(path?: string): void {
  if (!settings.mainUrl) return showConnect();
  const origin = mainOrigin();
  if (cloudView) {
    if (path) void cloudView.webContents.loadURL(origin + path).catch(() => {});
    showSide("account");
    return;
  }
  const view = new WebContentsView({
    webPreferences: { preload: join(__dirname, "account-preload.cjs"), partition: "persist:account", contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  cloudView = view;
  view.setBackgroundColor("#0b0b0c");
  ensureWindow().contentView.addChildView(view);
  const contents = view.webContents;
  contents.session.setPermissionRequestHandler((_contents, permission, done, details) => done(accountPermission(permission, details.requestingUrl, origin)));
  contents.session.setPermissionCheckHandler((_contents, permission, requesting) => accountPermission(permission, requesting, origin));
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  const guard = (event: { preventDefault(): void }, url: string) => {
    if (url === openLocalUrl(origin) && contents.getURL().startsWith("data:")) {
      event.preventDefault();
      if (cloud.access === "owner") showLocal();
      return;
    }
    if (url === changeServerUrl(origin) && contents.getURL().startsWith("data:")) {
      event.preventDefault();
      showConnect();
      return;
    }
    const where = accountNavigation(url, origin);
    if (where === "here") return;
    event.preventDefault();
    if (where === "browser") void shell.openExternal(url);
  };
  contents.on("will-navigate", guard);
  contents.on("will-redirect", (event) => {
    if (event.isMainFrame) guard(event, event.url);
  });
  // No connection at launch: straight to the work that needs none. Asked for later, the reason is shown.
  let launching = path === undefined;
  contents.on("did-finish-load", () => {
    launching = false;
  });
  contents.on("did-fail-load", (_event, code, reason, _url, isMainFrame) => {
    // -3: a load replaced by the next one.
    if (!isMainFrame || code === -3) return;
    const local = cloud.access === "owner";
    if (launching && local) showLocal();
    launching = false;
    void contents.loadURL(accountErrorPage(origin, reason, local));
  });
  // did-fail-load shows the failure.
  contents.loadURL(origin + (path ?? "/")).catch(() => {});
  showSide("account");
}

// -- Which server ------------------------------------------------------------------

let changingServer = false;

function closeConnect(): void {
  if (!connectView) return;
  window?.contentView.removeChildView(connectView);
  connectView.webContents.close();
  connectView = null;
}

/** Asks for the server: the first thing on a new install, and from Change server after that. */
function showConnect(): void {
  const target = ensureWindow();
  if (!connectView) {
    const view = new WebContentsView({
      webPreferences: { preload: join(__dirname, "connect-preload.cjs"), partition: "connect", contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    connectView = view;
    view.setBackgroundColor("#0b0b0c");
    target.contentView.addChildView(view);
    view.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    view.webContents.on("will-navigate", (event) => event.preventDefault());
    void view.webContents.loadURL(connectPage({ value: settings.mainUrl ?? SUGGESTED_MAIN, canCancel: settings.mainUrl !== null })).catch(() => {});
  }
  cloudView?.setVisible(false);
  localView?.setVisible(false);
  fitViews();
  if (target.isMinimized()) target.restore();
  target.show();
  target.focus();
  connectView.webContents.focus();
}

/** The address entered on that page. An error is shown there; "" means the person thought better of it. */
async function connectTo(input: unknown): Promise<{ error?: string }> {
  const asked = connectView;
  const result = await checkServer(input, (url) =>
    accountSession().fetch(url, { credentials: "omit", redirect: "error", headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) }),
  );
  // Closed or cancelled while the server was being asked.
  if (!asked || connectView !== asked || changingServer) return {};
  if (!result.ok) return { error: result.error };
  if (!settings.mainUrl) {
    settings.mainUrl = result.origin;
    await saveSettings(layout.settings, settings);
    refreshTray();
  } else if (mainOrigin() !== result.origin) {
    if (imports.running) return { error: "A project is still being imported to the cloud. Wait for it to finish, then change server." };
    const { response } = await dialog.showMessageBox(ensureWindow(), {
      type: "warning",
      message: `Change server to ${new URL(result.origin).host}?`,
      detail:
        `You will be signed out of ${new URL(mainOrigin()).host}, and this computer will be unlinked from it.\n\n` +
        "Projects on this computer stay where they are, and will belong to the first account that signs in on the new server. File sync with the old server stops.",
      buttons: ["Change server", "Cancel"],
      defaultId: 1,
      cancelId: 1,
    });
    if (response !== 0 || connectView !== asked) return {};
    if (imports.running) return { error: "A project is being imported to the cloud. Wait for it to finish, then change server." };
    await changeServer(result.origin);
  }
  showCloud();
  void syncAccount();
  return {};
}

/** Leaves the old server for good, and starts on the new one as a fresh install would. Local files are not touched. */
async function changeServer(origin: string): Promise<void> {
  changingServer = true;
  try {
    const device = settings.device;
    await forgetDevice(false);
    // Tells the old server too, if it can still be reached; it lists the computer until then.
    if (device) await cloudFetch(`/api/account/device-nodes/${encodeURIComponent(device.nodeId)}`, { method: "DELETE", timeoutMs: 5_000 }).catch(() => {});
    if (cloudView) {
      window?.contentView.removeChildView(cloudView);
      cloudView.webContents.close();
      cloudView = null;
    }
    closeLocal();
    await accountSession().clearStorageData();
    await accountSession().clearCache();
    cloud.reset();
    imports.clear();
    cloudProjects = [];
    places.cloud.clear();
    places.local.clear();
    linkChecked = false;
    keychainWarned = false;
    linkState = null;
    Object.assign(settings, { mainUrl: origin, owner: null, signedInAs: null, view: "account", linkPaused: false } satisfies Partial<ShellSettings>);
    await saveSettings(layout.settings, settings);
    refreshTray();
  } finally {
    changingServer = false;
  }
}

async function loadLocal(path: string): Promise<void> {
  await localView?.webContents.loadURL(runtime.origin + path).catch((error: unknown) => log(`window failed to load: ${String(error)}`));
}

/** This computer's projects. Callers have checked that their owner is signed in. */
function showLocal(path?: string): void {
  if (localView) {
    if (path) void loadLocal(path);
    showSide("local");
    return;
  }
  const view = new WebContentsView({
    webPreferences: { preload: join(__dirname, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  localView = view;
  view.setBackgroundColor("#0b0b0c");
  ensureWindow().contentView.addChildView(view);
  const contents = view.webContents;
  // Links out of the app open in the default browser, never in this window.
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url) && !isRuntimeUrl(url, runtime.origin)) void shell.openExternal(url);
    return { action: "deny" };
  });
  contents.on("will-redirect", (event, url) => {
    if (!isRuntimeUrl(url, runtime.origin)) event.preventDefault();
  });
  contents.on("will-navigate", (event, url) => {
    if (!isRuntimeUrl(url, runtime.origin)) {
      event.preventDefault();
      if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    }
  });
  void loadLocal(path ?? "/");
  showSide("local");
}

function createMenu(): void {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([{ label: "UCCH", submenu: [{ role: "quit" }] }, { role: "editMenu" }, { role: "viewMenu" }, { role: "windowMenu" }]),
  );
}

// -- Between the two pages -----------------------------------------------------------

type Side = PeerList["side"];
const places: Record<Side, PeerPlaces> = { cloud: new Map(), local: new Map() };
/** The cloud's list as last read, still named in the sidebar while offline. */
let cloudProjects: PeerList["projects"] = [];

/** Which of the two pages is asking. Anything else -- a frame, another site, an error page -- is refused. */
function sideOf(event: Electron.IpcMainInvokeEvent): Side {
  const frame = event.senderFrame;
  if (frame && frame === event.sender.mainFrame) {
    if (event.sender === localView?.webContents && isRuntimeUrl(frame.url, runtime.origin)) return "local";
    if (event.sender === cloudView?.webContents && accountNavigation(frame.url, mainOrigin()) === "here" && URL.parse(frame.url)?.origin === mainOrigin()) return "cloud";
  }
  throw new Error("Invalid sender");
}

async function peersFor(side: Side): Promise<PeerList> {
  if (side === "cloud") {
    if (cloud.access !== "owner") await cloud.refresh();
    if (cloud.access !== "owner") return { side: "local", unavailable: cloud.access, projects: [] };
    const listed = await listProjects(getJson(localFetch), "all");
    places.local = listed.places;
    return { side: "local", unavailable: null, projects: listed.projects };
  }
  try {
    const listed = await listProjects(getJson(cloudFetch), { workspace: cloudView ? workspaceOf(cloudView.webContents.getURL(), mainOrigin()) : null });
    places.cloud = listed.places;
    cloudProjects = listed.projects;
    return { side: "cloud", unavailable: null, projects: cloudProjects };
  } catch {
    return { side: "cloud", unavailable: "offline", projects: cloudProjects };
  }
}

async function openPeer(side: Side, input: unknown): Promise<void> {
  const other = side === "cloud" ? "local" : "cloud";
  if (other === "local" && cloud.access !== "owner") throw new Error("Sign in with the account that owns this computer's projects");
  let path = peerPath(places[other], input);
  if (!path) {
    await peersFor(side);
    path = peerPath(places[other], input);
  }
  if (!path) throw new Error("That project is no longer there");
  if (other === "local") showLocal(path);
  else showCloud(path);
}

function createTray(): void {
  const icon = nativeImage.createFromPath(join(process.resourcesPath, "icon.png"));
  tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon.resize({ width: 16, height: 16 }));
  tray.setToolTip("UCCH");
  tray.on("click", () => showLastView());
  refreshTray();
}

function refreshTray(): void {
  tray?.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Open UCCH", click: () => showLastView() },
      { type: "separator" },
      ...(cloudWork.waiting ? [{ label: cloudWork.waiting === 1 ? "The cloud asks to run a task…" : `The cloud asks to run ${cloudWork.waiting} tasks…`, click: () => showLocal("/") }] : []),
      ...(cloudWork.running
        ? [
            { label: cloudWork.running === 1 ? "1 task from the cloud is running" : `${cloudWork.running} tasks from the cloud are running`, click: () => showLocal("/setting/account") },
            { label: "Stop all", click: () => runtime.postServer({ type: "delegate-stop-all" }) },
          ]
        : []),
      ...(cloudWork.waiting || cloudWork.running ? [{ type: "separator" as const }] : []),
      ...(settings.device ? [{ label: "Move a session to the cloud…", click: () => void moveFromTray() }] : []),
      { label: settings.device ? `Linked as ${settings.device.name}` : "Link this computer…", enabled: !settings.device, click: () => void linkFromTray() },
      { label: settings.mainUrl ? "Change server…" : "Choose server…", click: () => showConnect() },
      { label: "Check for updates", click: () => checkForUpdates() },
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

/** Before the lid closes: opens the session on screen, or the last one, where it asks what goes along (plan17 D8). */
async function moveFromTray(): Promise<void> {
  const listed = await listProjects(getJson(localFetch), "all").catch(() => null);
  showLocal((listed && moveFrom(localView?.webContents.getURL() ?? null, runtime.origin, listed)) ?? "/");
}

/** The tray has nowhere to show why linking failed, so it says so in a dialog. */
async function linkFromTray(): Promise<void> {
  await cloud.refresh();
  if (cloud.access !== "owner") return showCloud();
  const result = await startSignIn();
  if (!result.ok && result.error !== "cancelled") dialog.showErrorBox("This computer was not linked", result.error ?? "Try again.");
}

/** Links this computer (§1): a device code, approved with the cloud page's own sign-in. */
async function startSignIn(): Promise<{ ok: boolean; error?: string }> {
  signInAbort?.abort();
  const abort = (signInAbort = new AbortController());
  if (!secureDeviceKey()) return { ok: false, error: "Unlock your OS keychain and restart UCCH before signing in" };
  if (settings.device) return { ok: false, error: "Sign out before changing accounts" };
  if (cloud.access !== "owner") return { ok: false, error: "Sign in to your cloud account first" };
  const origin = mainOrigin();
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
      open: async (url) => {
        const approved = await cloudFetch("/api/nodes/device/approve", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: new URL(url).searchParams.get("device") }),
        });
        if (!approved.ok) throw new Error("Your account did not accept this computer");
      },
      onCode: (started) => localView?.webContents.send("ucch:sign-in-code", { userCode: started.userCode, expiresAt: started.expiresAt }),
      signal: abort.signal,
    });
    if (result.status !== "approved") return { ok: false, error: result.status };
    if (abort.signal.aborted) return { ok: false, error: "cancelled" };
    settings.linkPaused = false;
    linkChecked = true;
    settings.device = { nodeId: result.nodeId, name: result.name, wsUrl: result.wsUrl };
    await saveSettings(layout.settings, settings);
    refreshTray();
    const current = layers.state.current;
    if (current) runtime.startHeadless(layers.versionDir(current), await layers.layerInfo(current));
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    if (signInAbort === abort) signInAbort = null;
  }
}

/** A revoked device (signed out from Account → Devices): forget the key and the grant, so the next sign-in starts fresh. */
async function forgetDevice(paused = false): Promise<void> {
  signInAbort?.abort();
  await runtime.forgetHeadless();
  settings.device = null;
  settings.linkPaused = paused;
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

/**
 * The server asks this computer to sync a folder nobody here approved yet
 * (plan17 Phase 1). The server cannot answer for the person: only this window can.
 */
async function approveSync(message: unknown): Promise<void> {
  const { projectId, path } = message as { projectId?: unknown; path?: unknown };
  if (typeof projectId !== "string" || typeof path !== "string") return;
  const { response } = await dialog.showMessageBox(ensureWindow(), {
    type: "question",
    message: "Sync this folder with your server?",
    detail: `${path}\n\nMembers of the project's workspace will be able to read and change the files in it. Allow this only if you chose this folder yourself.`,
    buttons: ["Do not sync", "Sync this folder"],
    defaultId: 0,
    cancelId: 0,
  });
  if (response === 1) runtime.postHeadless({ type: "sync-approved", projectId, path });
}

/** The folder last picked, so a page can only open what the person chose in the system dialog. */
let selection: string | null = null;

async function pickFolder(): Promise<string | null> {
  const picked = await dialog.showOpenDialog(ensureWindow(), { properties: ["openDirectory", "createDirectory"], title: "Open a folder as a project" });
  return picked.canceled ? null : (picked.filePaths[0] ?? null);
}

async function openFolder(path: string, workspaceId: string, gitInit: boolean, create?: { name: string; remote?: string }): Promise<{ hash: string }> {
  const distro = await chooseDistro(path);
  if (distro === undefined) throw new Error("Folder selection cancelled");
  const response = await localFetch("/api/native/folders", {
    method: "POST",
    headers: { "content-type": "application/json", "x-ucch-picker": runtime.secret },
    body: JSON.stringify({ workspaceId, path, gitInit, distro, create }),
    timeoutMs: create?.remote ? 630_000 : 60_000,
  });
  const result = (await response.json()) as { hash?: string; error?: string };
  if (!response.ok || !result.hash) throw new Error(result.error ?? "Could not open folder");
  return { hash: result.hash };
}

function registerIpc(): void {
  // Both pages.
  ipcMain.handle("ucch:create-peer-project", async (event) => {
    const side = sideOf(event);
    await cloud.refresh();
    if (cloud.access !== "owner") throw new Error("Sign in with this computer’s owner account");
    if (side === "cloud") {
      const path = await creationPath(getJson(localFetch), null);
      if (cloud.access === "owner" && sideOf(event) === side) showLocal(path);
    } else {
      if (!cloud.online) throw new Error("Reconnect to create a cloud project");
      const path = await creationPath(getJson(cloudFetch), cloudView ? workspaceOf(cloudView.webContents.getURL(), mainOrigin()) : null);
      if (cloud.access === "owner" && sideOf(event) === side) showCloud(path);
    }
  });
  ipcMain.handle("ucch:peers", (event) => peersFor(sideOf(event)));
  ipcMain.handle("ucch:open-peer", (event, input: unknown) => openPeer(sideOf(event), input));
  ipcMain.handle("ucch:open-local-folder", async (event, input: { gitInit?: unknown } | undefined) => {
    sideOf(event);
    if (cloud.access !== "owner") throw new Error("Sign in with the account that owns this computer's projects");
    const path = await pickFolder();
    if (!path) return false;
    const { workspaceId } = await listProjects(getJson(localFetch), "all");
    if (!workspaceId) throw new Error("There is no workspace on this computer");
    const { hash } = await openFolder(path, workspaceId, input?.gitInit === true);
    places.local = (await listProjects(getJson(localFetch), "all")).places;
    const address = peerPath(places.local, { project: hash });
    if (address) showLocal(address);
    return true;
  });

  ipcMain.handle("ucch:update-status", (event): UpdateStatus => {
    sideOf(event);
    return scheduler?.status ?? { state: "idle" };
  });
  ipcMain.handle("ucch:update-check", (event) => {
    sideOf(event);
    checkForUpdates();
  });
  ipcMain.handle("ucch:restart-for-update", (event) => {
    sideOf(event);
    return restartForUpdate();
  });

  // The "which server?" page only.
  const fromConnect = (event: Electron.IpcMainInvokeEvent) => {
    if (!connectView || event.sender !== connectView.webContents || event.senderFrame !== event.sender.mainFrame) throw new Error("Invalid sender");
  };
  ipcMain.handle("ucch:connect", (event, url: unknown) => {
    fromConnect(event);
    return connectTo(url);
  });
  ipcMain.handle("ucch:connect-cancel", (event) => {
    fromConnect(event);
    if (settings.mainUrl) showLastView();
  });

  // This computer's page only.
  const local = <A extends unknown[], R>(channel: string, run: (...args: A) => R) =>
    ipcMain.handle(channel, (event, ...args) => {
      if (sideOf(event) !== "local") throw new Error("Invalid sender");
      return run(...(args as A));
    });
  local("ucch:native-sync", async (hash: string, action: "status" | "enable" | "disable", workspaceId?: string) => {
    if (cloud.access !== "owner" || !settings.owner || !settings.device) throw new Error("Link this device to your cloud account.");
    return nativeSync({
      root: layout.root, owner: settings.owner, origin: mainOrigin(), nodeId: settings.device.nodeId, cloud: cloudFetch,
      local: (path) => localFetch(path, { headers: { "x-ucch-picker": runtime.secret } }),
    }, hash, action, workspaceId);
  });
  local("ucch:shell-info", () => ({
    version: app.getVersion(),
    platform: process.platform,
    mainUrl: settings.mainUrl,
    device: settings.device,
    keyProtected: secureDeviceKey(),
    // The headless link's last report (plan14 §4): absent until it has reported.
    ...(settings.device && linkState ? linkState : {}),
  }));
  local("ucch:doctor", () => {
    if (!settings.mainUrl) throw new Error("Connect this app to a server first.");
    return runtime.doctor(settings.mainUrl);
  });
  local("ucch:sign-in", async () => {
    await cloud.refresh();
    if (cloud.access === "owner") return startSignIn();
    showCloud("/");
    return { ok: false, error: "Sign in to your cloud account first" };
  });
  local("ucch:sign-in-cancel", () => signInAbort?.abort());
  local("ucch:open-account", (path: unknown) => showCloud(cloudPath(path)));
  local("ucch:sign-out", () => forgetDevice(true));
  local("ucch:import-options", () => imports.options());
  local("ucch:import-owners", (accountId: string) => imports.owners(accountId));
  local("ucch:import-check", (project: string) => imports.check(project));
  local("ucch:import-start", (project: string, input: ImportInput) => {
    if (cloud.access !== "owner") throw new Error("Sign in to your cloud account first");
    return imports.start(project, input);
  });
  local("ucch:import-state", (project: string) => imports.state(project));
  local("ucch:import-reset", (project: string) => imports.reset(project));
  local("ucch:import-open", (project: string) => showCloud(imports.projectPath(project) ?? "/"));
  local("ucch:pick-folder", async () => {
    selection = await pickFolder();
    return selection;
  });
  local("ucch:open-folder", async (input: { workspaceId: string; path: string; gitInit: boolean; create?: { name: string; remote?: string } }) => {
    if (!selection || selection !== input.path) throw new Error("Choose the folder again");
    const path = selection;
    selection = null;
    return openFolder(path, input.workspaceId, input.gitInit === true, input.create);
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
