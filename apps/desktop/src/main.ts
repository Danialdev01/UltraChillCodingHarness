import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, realpath, stat } from "node:fs/promises";
import { arch, homedir, hostname, release } from "node:os";
import { basename, join } from "node:path";
import { app, BaseWindow, dialog, ipcMain, Menu, nativeImage, Notification, powerMonitor, safeStorage, session, shell, Tray, WebContentsView } from "electron";
import electronUpdater from "electron-updater";
import { accountErrorPage, accountNavigation, accountPermission, changeServerUrl } from "./account.js";
import { cloudProjects, folderName, folderRefusal, isHere, withCloud, type CloudProject, type ComputerProject, type LocalProject } from "./computer.js";
import { areaFor, DEVICE_PATH, isDevicePage, type Area } from "./device-area.js";
import { LocalProjects, type FolderAccess } from "./local-project.js";
import { checkServer, connectPage } from "./connect.js";
import { nativeSync } from "./native-sync.js";
import { CloudImports, type ImportInput } from "./cloud-import.js";
import { CloudSession, type CloudFetch } from "./cloud-session.js";
import { forgetDeviceKey, loadOrCreateDeviceKey, type DeviceKey } from "./keys.js";
import { isRuntimeUrl, localHeaders } from "./local-request.js";
import { layoutFor } from "./layout.js";
import { cloudPath } from "./peer.js";
import type { ComputerLink, ThisDevice } from "./peer-bridge.js";
import { UtilityRuntime } from "./runtime.js";
import { loadSettings, saveSettings, type ShellSettings } from "./settings.js";
import { describeOs, signIn } from "./sign-in.js";
import { AppLayerManager } from "./update/app-layer.js";
import { IdleTracker } from "./update/idle.js";
import { DEFAULT_RELEASE_REPO, parsePublicKey } from "./update/manifest.js";
import { UpdateScheduler } from "./update/scheduler.js";
import { ShellUpdater, type AutoUpdaterLike } from "./update/shell.js";
import { InstallScript, newestCommit, releaseVersion } from "./update/source-install.js";
import { outsideEnv, SourceUpdater } from "./update/source.js";
import type { UpdateStatus } from "./update/status.js";

/**
 * UCCH Native's main process (plan14 Architecture, §1, §6, §8): one
 * instance, a tray icon, one window, and the two update layers. The window
 * shows the cloud account, as a browser does, with the projects of this
 * computer in it. The local runtime works in the background, for sessions
 * that run here. What only its owner may decide -- who may use it, its
 * sign-ins, its folders -- is asked in system dialogs, or on a page the
 * runtime serves, which is drawn in Settings, under "This device", and only
 * for the account that owns this computer.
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
/** A clone, or a folder being opened, for `connectProject`. */
let opening = 0;
const idle = new IdleTracker({ busy: () => opening > 0 || imports.running || newProjects.busy });
let settings: ShellSettings;
let deviceKey: DeviceKey;
let window: BaseWindow | null = null;
/** "This device" (`/computer` of the local runtime), with the full preload, over the cloud page's Settings. */
let deviceView: WebContentsView | null = null;
/** The cloud account: a remote site, so a small preload and cookies of its own. */
let cloudView: WebContentsView | null = null;
/** "Which server?" (connect.ts), over the cloud page while it is open. */
let connectView: WebContentsView | null = null;
let tray: Tray | null = null;
let quitting = false;
/** Set once the runtime has been started; a second launch can ask for the window before that. */
let runtimeStarted = false;
let showWhenStarted = !HIDDEN_START;
let scheduler: UpdateScheduler | null = null;
let shellUpdater: ShellUpdater | null = null;
/** Instead of the two above, in a copy built from source. */
let sourceUpdater: SourceUpdater | null = null;
let installScript: InstallScript | null = null;
let signInAbort: AbortController | null = null;

// Under a window manager Chromium does not recognise, it skips a running
// Secret Service and keeps keys in plain text, and sign-in is then refused.
if (process.platform === "linux" && !/KDE/i.test(process.env.XDG_CURRENT_DESKTOP ?? "") && !app.commandLine.hasSwitch("password-store")) {
  app.commandLine.appendSwitch("password-store", "gnome-libsecret");
}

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

/** What the cloud has done on this computer now, for the tray (plan17 Phase 6). */
let cloudWork = { waiting: 0, running: 0 };

function showCloudWork(message: unknown): void {
  const { waiting, running } = message as { waiting?: unknown; running?: unknown };
  cloudWork = { waiting: Number(waiting) || 0, running: Number(running) || 0 };
  if (tray) refreshTray();
}

/** Someone's word is needed: said outside the app too, which may be hidden. Allowing it happens only in the shell's own dialog. */
function askCloudWork(message: unknown): void {
  const { title, body } = message as { title?: unknown; body?: unknown };
  if (window?.isVisible()) answerCloudWork();
  if (!Notification.isSupported()) return;
  const notice = new Notification({ title: String(title ?? "").slice(0, 100), body: String(body ?? "").slice(0, 500) });
  notice.on("click", () => {
    showWindow();
    answerCloudWork();
  });
  notice.show();
}

type WaitingWork = { id: string; title: string; kind: string; access: FolderAccess | "strict"; project: string; from: string | null };
let answering = false;

/** Asks about each piece of work that waits, one after the other. "Later" leaves it waiting, until it ends by itself. */
function answerCloudWork(): void {
  if (answering || cloud.access !== "owner") return;
  answering = true;
  void (async () => {
    const asked = new Set<string>();
    for (;;) {
      const { waiting } = (await getJson(localFetch)("/api/native/delegation")) as { waiting: WaitingWork[] };
      const work = waiting.find((w) => !asked.has(w.id));
      if (!work) return;
      asked.add(work.id);
      const moves = work.kind === "move";
      const { response } = await dialog.showMessageBox(ensureWindow(), {
        type: "question",
        message: moves ? "Move this session to your computer?" : "Run this on your computer?",
        detail:
          `${work.title.slice(0, 300)}\n\nProject: ${work.project}\nFrom: your account on ${work.from ?? "the lead server"}\n` +
          (moves ? "It becomes a session of your own here, in its own copy of the project." : `Permission: ${work.access === "allow_all" ? "any command, without asking" : work.access === "normal" ? "asks before risky commands" : "asks before every change"}. It runs as your user; this is not a sandbox.`),
        buttons: ["Refuse", "Allow", "Later"],
        defaultId: 0,
        cancelId: 2,
      });
      if (response === 2) continue;
      const answer = await localFetch(`/api/native/delegation/requests/${encodeURIComponent(work.id)}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-ucch-picker": runtime.secret },
        body: JSON.stringify({ allow: response === 1 }),
      });
      if (!answer.ok && answer.status !== 409) throw new Error(`HTTP ${answer.status}`);
      deviceView?.webContents.send("ucch:computer-changed");
    }
  })()
    .catch((error: unknown) => log(`asking about cloud work: ${String(error)}`))
    .finally(() => {
      answering = false;
    });
}

const runtime = new UtilityRuntime({
  layout,
  shellVersion: app.getVersion(),
  device: () => (settings?.device && settings.mainUrl && secureDeviceKey() ? { nodeId: settings.device.nodeId, keyPem: deviceKey.privateKeyPem, mainUrl: settings.mainUrl } : null),
  onMessage: (message) => {
    idle.onMessage(message);
    const m = message as { type?: string; protocol?: number };
    if (m?.type === "device-revoked") void forgetDevice(true);
    if (m?.type === "sync-approval") void approveSync(message).catch((error: unknown) => log(`sync approval: ${String(error)}`));
    if (m?.type === "delegate-activity") showCloudWork(message);
    if (m?.type === "delegate-consent") askCloudWork(message);
    if (m?.type === "reset") {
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
        if (deviceView) loadDevice(deviceView);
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
    log(`running ${layer.version}`);
    if (deviceView) loadDevice(deviceView);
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
  if (showWhenStarted) showWindow();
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
    startSourceUpdates();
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
    restart: () => void restartForUpdate(),
    working: () => idle.working,
  });
  scheduler.start();
}

/** Where `scripts/arch.sh` installs the app. */
const INSTALLED_APP = join(homedir(), ".local", "bin", "UCCH.AppImage");

/** A copy built from source has no release key: it updates by running the install script again. */
function startSourceUpdates(): void {
  const script = join(process.resourcesPath, "arch.sh");
  if (!app.isPackaged || process.platform !== "linux" || !existsSync(script) || !existsSync("/usr/bin/pacman")) {
    log("no release key built in: updates are off");
    return;
  }
  installScript = new InstallScript({ script, repo: RELEASE_REPO, logFile: join(layout.root, "update.log") });
  sourceUpdater = new SourceUpdater({
    release: () => releaseVersion(RELEASE_REPO),
    newest: () => newestCommit(RELEASE_REPO),
    current: () => layers.currentLayer().catch(() => null),
    install: () => installScript!.run(),
    restart: () => void restartInstalled(),
    working: () => idle.working,
    onStatus: sendUpdateStatus,
    log,
  });
}

/** Starts the copy the install script put in place, once this one is closed. */
async function restartInstalled(): Promise<void> {
  if (quitting) return;
  quitting = true;
  // As in `restartForUpdate`: the new copy must not find this one running.
  await runtime.stop();
  runtimeStopped = true;
  app.releaseSingleInstanceLock();
  const next = spawn(INSTALLED_APP, [], { env: outsideEnv(process.env), detached: true, stdio: "ignore" });
  next.on("error", (error) => {
    log(`could not start the new version: ${error.message}`);
    app.exit(1);
  });
  next.on("spawn", () => {
    next.unref();
    app.exit(0);
  });
}

function sendUpdateStatus(status: UpdateStatus): void {
  for (const page of [cloudView, deviceView]) page?.webContents.send("ucch:update-status", status);
}

function checkForUpdates(): void {
  if (scheduler) void scheduler.checkNow();
  else if (sourceUpdater) void sourceUpdater.checkNow();
  else sendUpdateStatus({ state: "error", message: "This copy cannot update itself. Install UCCH again from the download page." });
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
    accountProjects = null;
    closeDevice();
    return;
  }
  if (cloud.profile) runtime.setProfile(cloud.profile);
  if (cloud.online && cloud.profile) {
    await linkDevice().catch((error: unknown) => log(`linking failed: ${String(error)}`));
    await offerLocal().catch((error: unknown) => log(`offering local projects: ${String(error)}`));
  }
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
    dialog.showErrorBox("This computer is not linked to your account", `${result.error}. Your cloud projects still open, but sessions cannot run on this computer.`);
  }
}

// -- The window ------------------------------------------------------------------

/** Opens the app; a launch still in progress shows it once the runtime is up. */
function showWindow(): void {
  if (!runtimeStarted) showWhenStarted = true;
  else showCloud();
}

const showsNothing = () => idle.setHidden(!window?.isVisible());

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
    showsNothing();
    scheduler?.onHidden();
  });
  made.on("show", () => idle.setHidden(false));
  made.on("closed", () => {
    window = null;
    // A BaseWindow does not close its views' pages itself.
    for (const view of [cloudView, connectView, deviceView]) view?.webContents.close();
    cloudView = null;
    connectView = null;
    deviceView = null;
    deviceArea = null;
    deviceFull = false;
    showsNothing();
  });
  return made;
}

function fitViews(): void {
  if (!window) return;
  const [width = 0, height = 0] = window.getContentSize();
  for (const view of [cloudView, connectView]) view?.setBounds({ x: 0, y: 0, width, height });
  fitDevice();
}

function showCloudView(): void {
  const target = ensureWindow();
  closeConnect();
  cloudView?.setVisible(true);
  fitViews();
  if (target.isMinimized()) target.restore();
  target.show();
  target.focus();
  cloudView?.webContents.focus();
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
    // Everything of the cloud is behind it.
    deviceFull = false;
    if (path) void cloudView.webContents.loadURL(origin + path).catch(() => {});
    showCloudView();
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
  contents.on("did-navigate", (_event, url) => leaveDevice(url));
  contents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
    if (!isMainFrame) return;
    // The person went on to another page, so "This device" is no longer waited for.
    clearTimeout(deviceTimer);
    leaveDevice(url);
  });
  contents.on("render-process-gone", () => leaveDevice(""));
  contents.on("did-fail-load", (_event, code, reason, _url, isMainFrame) => {
    // -3: a load replaced by the next one.
    if (!isMainFrame || code === -3) return;
    void contents.loadURL(accountErrorPage(origin, reason));
  });
  // did-fail-load shows the failure.
  contents.loadURL(origin + (path ?? "/")).catch(() => {});
  showCloudView();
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
    closeDevice();
    await accountSession().clearStorageData();
    await accountSession().clearCache();
    cloud.reset();
    imports.clear();
    accountProjects = null;
    linkChecked = false;
    keychainWarned = false;
    Object.assign(settings, { mainUrl: origin, owner: null, signedInAs: null, addOffered: false, linkPaused: false } satisfies Partial<ShellSettings>);
    await saveSettings(layout.settings, settings);
    refreshTray();
  } finally {
    changingServer = false;
  }
}

// -- "This device": this computer's own page, inside the main window -------------------

let deviceArea: Area | null = null;
/** It fills the window, with a Back button: the cloud page cannot be reached, or is too old to have room for it. */
let deviceFull = false;
/** The cloud page was sent to its "This device" page, and has not answered for it yet. */
let deviceTimer: ReturnType<typeof setTimeout> | undefined;
let deviceTheme: "light" | "dark" = "dark";

function loadDevice(view: WebContentsView): void {
  void view.webContents.loadURL(`${runtime.origin}/computer`).catch((error: unknown) => log(`This device failed to load: ${String(error)}`));
}

function closeDevice(): void {
  clearTimeout(deviceTimer);
  deviceArea = null;
  deviceFull = false;
  if (!deviceView) return;
  window?.contentView.removeChildView(deviceView);
  deviceView.webContents.close();
  deviceView = null;
}

/** Shows or hides it where it now belongs. It stays loaded while hidden: a sign-in may be under way in it. */
function fitDevice(): void {
  if (!deviceView || !window) return;
  const [width = 0, height = 0] = window.getContentSize();
  const area = connectView ? null : deviceFull ? { x: 0, y: 0, width, height } : deviceArea;
  deviceView.setVisible(area !== null);
  if (area) deviceView.setBounds(area);
}

function openDevice(): void {
  if (!deviceView) {
    const view = new WebContentsView({
      webPreferences: { preload: join(__dirname, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    deviceView = view;
    view.setVisible(false);
    view.setBackgroundColor(deviceTheme === "dark" ? "#0b0b0c" : "#ffffff");
    ensureWindow().contentView.addChildView(view);
    const contents = view.webContents;
    // Links out of the app open in the default browser, never in this page.
    contents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//.test(url) && !isRuntimeUrl(url, runtime.origin)) void shell.openExternal(url);
      return { action: "deny" };
    });
    const guard = (event: { preventDefault(): void }, url: string) => {
      // The runtime serves the whole app; this view is for its one page.
      if (isRuntimeUrl(url, runtime.origin) && new URL(url).pathname === "/computer") return;
      event.preventDefault();
      if (/^https?:\/\//.test(url) && !isRuntimeUrl(url, runtime.origin)) void shell.openExternal(url);
    };
    contents.on("will-navigate", guard);
    contents.on("will-redirect", (event) => {
      if (event.isMainFrame) guard(event, event.url);
    });
    contents.on("did-finish-load", () => contents.send("ucch:device-theme", deviceTheme));
    loadDevice(view);
  }
  fitDevice();
}

/** The cloud page is on "This device" and says where it has room; null while something of its own covers that. */
function placeDevice(area: unknown, theme: unknown): void {
  if (!cloudView || !window || cloud.access !== "owner" || !isDevicePage(cloudView.webContents.getURL(), mainOrigin())) return;
  clearTimeout(deviceTimer);
  if (theme === "light" || theme === "dark") {
    if (theme !== deviceTheme) deviceView?.webContents.send("ucch:device-theme", theme);
    deviceTheme = theme;
  }
  const [width = 0, height = 0] = window.getContentSize();
  deviceArea = areaFor(area, cloudView.webContents.getZoomFactor(), { width, height });
  if (deviceArea) openDevice();
  else fitDevice();
}

/** The cloud page went elsewhere, so there is no room for it. */
function leaveDevice(url: string): void {
  if (settings.mainUrl && isDevicePage(url, mainOrigin())) return;
  deviceArea = null;
  fitDevice();
}

function showDeviceFull(): void {
  clearTimeout(deviceTimer);
  deviceFull = true;
  openDevice();
  deviceView?.webContents.send("ucch:computer-changed");
  deviceView?.webContents.focus();
}

/** What only this computer's owner may decide. The cloud page can ask for it to open, and for nothing in it. */
function showComputer(): void {
  if (!runtimeStarted || cloud.access !== "owner") return showWindow();
  const there = cloudView !== null && isDevicePage(cloudView.webContents.getURL(), mainOrigin());
  showCloud(there || !cloud.online ? undefined : DEVICE_PATH);
  if (!cloud.online) return showDeviceFull();
  if (there) return;
  clearTimeout(deviceTimer);
  deviceTimer = setTimeout(() => {
    if (cloudView && !deviceArea && window?.isVisible() && !connectView) showDeviceFull();
  }, 10_000);
}

function createMenu(): void {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([{ label: "UCCH", submenu: [{ role: "quit" }] }, { role: "editMenu" }, { role: "viewMenu" }, { role: "windowMenu" }]),
  );
}

// -- Between the two pages -----------------------------------------------------------

type Side = "cloud" | "local";

/** The account's projects as last read: asked for by each open dialog, so kept for a moment. */
let accountProjects: { at: number; list: CloudProject[] } | null = null;

async function cloudList(fresh = false): Promise<CloudProject[]> {
  if (!fresh && accountProjects && Date.now() - accountProjects.at < 15_000) return accountProjects.list;
  const list = await cloudProjects(getJson(cloudFetch));
  accountProjects = { at: Date.now(), list };
  return list;
}

const localProjects = async () => ((await getJson(localFetch)("/api/native/delegation/projects")) as { projects: LocalProject[] }).projects;

/** What "This device" shows. Offline, which projects are in the cloud is not known. */
async function computerState(): Promise<{ offline: boolean; full: boolean; projects: ComputerProject[]; workspaces: { id: string; name: string }[] }> {
  const [local, listed, workspaces] = await Promise.all([localProjects(), cloudList().catch(() => null), cloudWorkspaces().catch(() => [])]);
  return { offline: listed === null, full: deviceFull, projects: withCloud(local, listed ?? []), workspaces };
}

/** The account's workspaces a project can be added to. */
async function cloudWorkspaces(): Promise<{ id: string; name: string }[]> {
  type Boot = { workspaces: { id: string; name: string; kind?: string; archived?: boolean; permissions?: string[] }[] };
  const boot = (await getJson(cloudFetch)("/api/bootstrap")) as Boot;
  return boot.workspaces.filter((w) => !w.archived && w.kind !== "skills" && w.kind !== "session" && w.permissions?.includes("project.create")).map(({ id, name }) => ({ id, name }));
}

const projectsDir = () => settings.projectsDir ?? join(homedir(), "UCCH");

/** For the cloud page's new-session dialog. It learns whether its project is here, never where. */
async function computerFor(hash: unknown): Promise<ComputerLink | null> {
  if (cloud.access !== "owner" || !settings.device) return null;
  const { nodeId, name } = settings.device;
  const [listed, local, work] = await Promise.all([
    cloudList(),
    localProjects(),
    getJson(localFetch)("/api/native/delegation") as Promise<{ enabled: boolean; grants: { projectId: string | null; remoteApproval: boolean }[] }>,
  ]);
  const project = listed.find((p) => p.hash === hash);
  if (!project) return null;
  const here = local.filter((p) => isHere(project, [p]));
  // The project's own permission comes before the one for all, as when work arrives (`grants.ts`).
  const grant = work.grants.find((g) => here.some((p) => p.id === g.projectId)) ?? work.grants.find((g) => g.projectId === null);
  const allowed = work.enabled && grant?.remoteApproval === true;
  return { nodeId, name, connected: here.length > 0, allowed };
}

const git = (path: string, ...args: string[]) => promisify(execFile)("git", ["-C", path, ...args], { windowsHide: true, timeout: 10_000 }).then(({ stdout }) => stdout.trim(), () => null);

/** The person's word for work in one folder, given once per project. Only this dialog gives it. */
async function askFolder({ name, path }: { name: string; path: string }): Promise<FolderAccess | null> {
  const { response } = await dialog.showMessageBox(ensureWindow(), {
    type: "question",
    message: `Let your UCCH account work in “${name}”?`,
    detail:
      `${path}\n\nPrompts you send from ${new URL(mainOrigin()).host}, on any device where you are signed in, will run on this computer in this folder. ` +
      "Agents run as your user and can read your files: this is not a sandbox. Their questions are answered in the session. " +
      "Chats, with any code in them, are kept on the server.\n\nThis stays allowed until you remove it under Settings, This device.",
    buttons: ["Ask before risky commands", "Full access", "Cancel"],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  });
  return response === 0 ? "normal" : response === 1 ? "allow_all" : null;
}

/** The local server's own workspace, where every folder of this computer is. */
async function localWorkspace(): Promise<string> {
  const id = ((await getJson(localFetch)("/api/bootstrap")) as { activeWorkspaceId: string | null }).activeWorkspaceId;
  if (!id) throw new Error("UCCH is not ready on this computer. Restart it and try again");
  return id;
}

/** The local server with the secret the shell alone has: folders, and what they allow. */
const localOwner: CloudFetch = (path, init = {}) => localFetch(path, { ...init, headers: { ...init.headers, "x-ucch-picker": runtime.secret } });

const newProjects = new LocalProjects({
  cloud: cloudFetch,
  local: localOwner,
  root: layout.root,
  identity: () => (cloud.access === "owner" && settings.owner && settings.device ? { nodeId: settings.device.nodeId, owner: settings.owner, origin: mainOrigin() } : null),
  pick: pickFolder,
  isRepo: async (path) => (await git(path, "rev-parse", "--git-dir")) !== null,
  ask: askFolder,
  projectsDir: () => projectsDir(),
  open: async (path, gitInit, create) => openFolder(path, await localWorkspace(), gitInit, create),
  projects: localProjects,
  sync: (hash) => syncProject(hash, "enable"),
  newId: randomUUID,
});

/** What the "This device" choice of a new project shows. */
function thisDevice(): ThisDevice {
  const problem =
    cloud.access === "other-account" ? "This computer belongs to another account. Sign in with that one to add projects from it."
    : cloud.access !== "owner" ? "Sign in to your account first."
    : !settings.device ? (secureDeviceKey() ? "This computer is not linked to your account yet." : "Unlock your system's keychain and restart UCCH to link this computer.")
    : null;
  return { nodeId: settings.device?.nodeId ?? null, name: settings.device?.name || hostname(), problem, folder: basename(projectsDir()) };
}

function syncProject(hash: string, action: "status" | "enable" | "disable", workspaceId?: string) {
  if (cloud.access !== "owner" || !settings.owner || !settings.device) throw new Error("Link this device to your cloud account.");
  return nativeSync({ root: layout.root, owner: settings.owner, origin: mainOrigin(), nodeId: settings.device.nodeId, cloud: cloudFetch, local: localOwner }, hash, action, workspaceId);
}

/** A cloud project gets a folder here and the permission to use it, asked in system dialogs. */
async function connectCloudProject(hash: unknown): Promise<boolean> {
  const link = await computerFor(hash);
  if (!link) throw new Error(thisDevice().problem ?? "That project is no longer in your cloud account");
  const project = (await cloudList()).find((p) => p.hash === hash)!;
  if (!link.connected) {
    const { response } = await dialog.showMessageBox(ensureWindow(), {
      type: "question",
      message: `Where is “${project.name}” on this computer?`,
      detail: `Clone it into ${join(projectsDir(), folderName(project))}, with this computer's Git sign-in, or choose a clone you already have. Sessions work in a separate copy of it, never in the folder itself.`,
      buttons: ["Clone it", "Choose a folder…", "Cancel"],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    });
    if (response === 2 || !(await connectProject(hash, response === 0 ? "clone" : "folder"))) return false;
  }
  const here = (await localProjects()).find((p) => isHere(project, [p]));
  if (!here) throw new Error("The folder was added, but it does not match this project");
  const access = await askFolder({ name: project.name, path: here.path });
  if (!access) return false;
  await newProjects.allow(here.id, access);
  return true;
}

/** A wider permission than one folder's, set on "This device": said again in a system dialog, which no page can answer. */
async function allowGrant(value: unknown): Promise<boolean> {
  const grant = (value ?? {}) as { projectId?: unknown; access?: unknown; askEachTime?: unknown };
  const name = grant.projectId === null ? "every project on this computer" : (await localProjects()).find((p) => p.id === grant.projectId)?.name;
  if (!name) throw new Error("That project is not on this computer.");
  const { response } = await dialog.showMessageBox(ensureWindow(), {
    type: grant.access === "allow_all" ? "warning" : "question",
    message: `Allow work from your account in ${name}?`,
    detail:
      (grant.access === "allow_all" ? "Agents run any command as you, on this whole computer, without asking." : "Agents run as your user and can read your files: this is not a sandbox. Their questions are answered in the session.") +
      (grant.askEachTime === true ? " You are asked here before each task." : " Tasks start without asking here."),
    buttons: ["Cancel", "Allow"],
    defaultId: 0,
    cancelId: 0,
  });
  if (response !== 1) return false;
  const answer = await localOwner("/api/native/delegation/grants", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
  if (!answer.ok) throw new Error(((await answer.json().catch(() => ({}))) as { error?: string }).error ?? "It could not be allowed.");
  return true;
}

/** Gives a cloud project a folder on this computer: a clone, or one the person picks. The address comes from the account, never from a page. */
async function connectProject(hash: unknown, how: "clone" | "folder"): Promise<boolean> {
  if (cloud.access !== "owner") throw new Error("Sign in to your cloud account first");
  const project = (await cloudList(true)).find((p) => p.hash === hash);
  if (!project) throw new Error("That project is no longer in your cloud account");
  const workspaceId = await localWorkspace();
  if (how === "clone") {
    if (!project.repoUrl) throw new Error(folderRefusal(null, project)!);
    const parent = projectsDir();
    await mkdir(parent, { recursive: true });
    const name = folderName(project);
    if (await stat(join(parent, name)).then(() => true, () => false)) {
      throw new Error(`There is already a folder at ${join(parent, name)}. Choose “Use a folder I have” if it is this project, or move it away first`);
    }
    opening++;
    try {
      await openFolder(parent, workspaceId, false, { name, remote: project.repoUrl });
    } finally {
      opening--;
    }
  } else {
    const path = await pickFolder("Choose the project's folder");
    if (!path) return false;
    const [origin, top] = await Promise.all([git(path, "remote", "get-url", "origin"), git(path, "rev-parse", "--show-toplevel")]);
    // Compared as the disk knows them: git resolves links, and writes Windows paths its own way.
    const inside = top !== null && (await realpath(top)) !== (await realpath(path));
    const refusal = folderRefusal(origin, project, inside ? top : null);
    if (refusal) throw new Error(refusal);
    await openFolder(path, workspaceId, false);
  }
  return true;
}

let offering = false;

/** Once: projects that are only on this computer are shown, with a list to tick for the account. */
async function offerLocal(): Promise<void> {
  if (settings.addOffered || !settings.device || offering || !window?.isVisible()) return;
  offering = true;
  try {
    const projects = withCloud(await localProjects(), await cloudList(true));
    settings.addOffered = true;
    await saveSettings(layout.settings, settings);
    if (projects.some((project) => !project.cloud)) showComputer();
  } finally {
    offering = false;
  }
}

/** Which of the two pages is asking. Anything else -- a frame, another site, an error page -- is refused. */
function sideOf(event: Electron.IpcMainInvokeEvent): Side {
  const frame = event.senderFrame;
  if (frame && frame === event.sender.mainFrame) {
    if (event.sender === deviceView?.webContents && isRuntimeUrl(frame.url, runtime.origin)) return "local";
    if (event.sender === cloudView?.webContents && accountNavigation(frame.url, mainOrigin()) === "here" && URL.parse(frame.url)?.origin === mainOrigin()) return "cloud";
  }
  throw new Error("Invalid sender");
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
      { label: "This device…", enabled: settings.mainUrl !== null, click: () => showComputer() },
      { type: "separator" },
      ...(cloudWork.waiting ? [{ label: cloudWork.waiting === 1 ? "The cloud asks to run a task…" : `The cloud asks to run ${cloudWork.waiting} tasks…`, click: () => { showWindow(); answerCloudWork(); } }] : []),
      ...(cloudWork.running
        ? [
            { label: cloudWork.running === 1 ? "1 task from the cloud is running" : `${cloudWork.running} tasks from the cloud are running`, click: () => showComputer() },
            { label: "Stop all", click: () => runtime.postServer({ type: "delegate-stop-all" }) },
          ]
        : []),
      ...(cloudWork.waiting || cloudWork.running ? [{ type: "separator" as const }] : []),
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

async function pickFolder(title: string): Promise<string | null> {
  const picked = await dialog.showOpenDialog(ensureWindow(), { properties: ["openDirectory", "createDirectory"], title });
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
  ipcMain.handle("ucch:open-computer", (event) => {
    sideOf(event);
    showComputer();
  });
  ipcMain.handle("ucch:computer-for", (event, project: unknown) => {
    sideOf(event);
    return computerFor(project);
  });

  ipcMain.handle("ucch:update-status", (event): UpdateStatus => {
    sideOf(event);
    return (scheduler ?? sourceUpdater)?.status ?? { state: "idle" };
  });
  ipcMain.handle("ucch:update-check", (event) => {
    sideOf(event);
    checkForUpdates();
  });
  ipcMain.handle("ucch:restart-for-update", (event) => {
    sideOf(event);
    (scheduler ?? sourceUpdater)?.restartNow();
  });

  // The cloud page only. It asks; the person answers in system dialogs.
  const fromCloud = <A extends unknown[], R>(channel: string, run: (...args: A) => R) =>
    ipcMain.handle(channel, (event, ...args) => {
      if (sideOf(event) !== "cloud") throw new Error("Invalid sender");
      return run(...(args as A));
    });
  fromCloud("ucch:this-device", () => thisDevice());
  fromCloud("ucch:choose-folder", () => {
    if (cloud.access !== "owner") throw new Error("Sign in to your cloud account first");
    return newProjects.choose();
  });
  fromCloud("ucch:create-project", async (input: unknown) => {
    const made = await newProjects.create(input);
    accountProjects = null;
    return made;
  });
  fromCloud("ucch:connect-project", (hash: unknown) => connectCloudProject(hash));
  fromCloud("ucch:place-device", (area: unknown, theme: unknown) => placeDevice(area, theme));
  fromCloud("ucch:server-host", () => new URL(mainOrigin()).host);
  fromCloud("ucch:server-change", () => showConnect());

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
    if (settings.mainUrl) showWindow();
  });

  // "This device" only.
  const local = <A extends unknown[], R>(channel: string, run: (...args: A) => R) =>
    ipcMain.handle(channel, (event, ...args) => {
      if (sideOf(event) !== "local") throw new Error("Invalid sender");
      return run(...(args as A));
    });
  local("ucch:native-sync", async (hash: string, action: "status" | "enable" | "disable", workspaceId?: string) => syncProject(hash, action, workspaceId));
  local("ucch:doctor", () => {
    if (!settings.mainUrl) throw new Error("Connect this app to a server first.");
    return runtime.doctor(settings.mainUrl);
  });
  local("ucch:open-account", (path: unknown) => showCloud(cloudPath(path)));
  local("ucch:import-options", () => imports.options());
  local("ucch:import-owners", (accountId: string) => imports.owners(accountId));
  local("ucch:import-check", (project: string) => imports.check(project));
  local("ucch:import-start", (project: string, input: ImportInput) => {
    if (cloud.access !== "owner") throw new Error("Sign in to your cloud account first");
    return imports.start(project, input);
  });
  local("ucch:import-state", (project: string) => imports.state(project));
  local("ucch:import-reset", (project: string) => imports.reset(project));
  local("ucch:import-open", (project: string) => {
    accountProjects = null;
    showCloud(imports.projectPath(project) ?? "/");
  });
  local("ucch:computer-state", () => computerState());
  local("ucch:computer-add", async (hash: unknown, workspaceId: unknown) => {
    const made = await newProjects.add(hash, workspaceId);
    accountProjects = null;
    return made;
  });
  local("ucch:computer-allow", (grant: unknown) => allowGrant(grant));
  local("ucch:computer-answer", () => answerCloudWork());
  local("ucch:computer-back", () => {
    deviceFull = false;
    fitDevice();
    cloudView?.webContents.focus();
  });
}

app.on("before-quit", () => {
  quitting = true;
  scheduler?.stop();
  sourceUpdater?.stop();
  installScript?.stop();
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
