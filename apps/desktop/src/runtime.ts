import { routerRelay, type RouterSession } from "./router-relay.js";
import { prepareDatabase } from "./database-template.js";
import { rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { freePort, runtimeEnvironment } from "./runtime-env.js";
import { join } from "node:path";
import { safeStorage, utilityProcess, type UtilityProcess } from "electron";
import { loadRuntimeSecret } from "./keys.js";
import type { CloudProfile } from "./cloud-session.js";
import type { LayerInfo, Layout } from "./layout.js";
import type { RuntimeControl } from "./update/app-layer.js";

/**
 * The local runtime (plan14 Architecture, §5): the app layer's server, web
 * and headless bundles, each in its own Electron utility process, bound to
 * 127.0.0.1 on random ports.
 *
 * - server: PGlite under `<userData>/db`, the API, `/ws`, and the UI streamed
 *   from the web process (`WEB_UPSTREAM`). It refuses requests without the
 *   per-launch secret header the window adds (§8).
 * - web: Next standalone.
 * - headless: started only once the device is signed in; it dials main as a
 *   personal node with the keychain-held key.
 *
 * Messages from the processes (turn start/end, terminal input, main's
 * protocol) go to `onMessage`; an exit nobody asked for goes to `onCrash`.
 */

export interface RuntimeEnv {
  layout: Layout;
  shellVersion: string;
  /** The device's identity, once signed in. */
  device: () => { nodeId: string; keyPem: string; mainUrl: string } | null;
  onMessage: (message: unknown) => void;
  onCrash: (which: string, code: number) => void;
  log: (message: string) => void;
}

export class UtilityRuntime implements RuntimeControl {
  readonly #env: RuntimeEnv;
  readonly secret = randomBytes(32).toString("base64url");
  routerSession: () => RouterSession | null = () => null;
  #children = new Map<string, UtilityProcess>();
  #stopping = false;
  #serverPort = 0;
  #accountReady = false;
  #pendingAccount: unknown;
  #profile: CloudProfile | null = null;

  constructor(env: RuntimeEnv) {
    this.#env = env;
  }

  /** Where the window loads from: the server, which streams the UI. */
  get origin(): string {
    return `http://127.0.0.1:${this.#serverPort}`;
  }

  async start(dir: string, layer: LayerInfo): Promise<void> {
    const { layout } = this.#env;
    this.#stopping = false;
    const [serverPort, webPort] = await Promise.all([freePort(), freePort()]);
    const encryptionKey = await loadRuntimeSecret(layout.keys, safeStorage);
    this.#serverPort = serverPort;
    const env = runtimeEnvironment({ dir, layout, layer, serverPort, webPort, encryptionKey, secret: this.secret, shellVersion: this.#env.shellVersion });
    await prepareDatabase(dir, layout.db);
    this.#fork("web", join(dir, layer.entries.web), env.web);
    this.#accountReady = false;
    this.#fork("server", join(dir, layer.entries.server), env.server);
    this.startHeadless(dir, layer);
  }

  /** Starts (or restarts) the headless link once a device identity exists. */
  startHeadless(dir: string, layer: LayerInfo): void {
    const device = this.#env.device();
    if (!device || this.#children.has("headless")) return;
    this.#fork("headless", join(dir, layer.entries.headless), {
      NODE_ENV: "production",
      UCCH_DATA_DIR: join(this.#env.layout.root, "node"),
      UCCH_MAIN_URL: device.mainUrl,
      UCCH_ALLOW_INSECURE_MAIN: device.mainUrl.startsWith("http://") ? "1" : "",
      UCCH_NODE_KIND: "personal",
      UCCH_NODE_ID: device.nodeId,
      UCCH_NODE_KEY_PEM: device.keyPem,
      UCCH_APP_VERSION: layer.version,
      UCCH_SHELL_VERSION: this.#env.shellVersion,
    });
  }

  async forgetHeadless(): Promise<void> {
    const child = this.#children.get("headless");
    if (child) {
      this.#children.delete("headless");
      await new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
        child.kill();
      });
    }
    const root = join(this.#env.layout.root, "node");
    for (const name of ["creds-cache", "identity", "run/creds"]) await rm(join(root, name), { recursive: true, force: true });
    this.#postAccount({ type: "device-revoked" });
  }

  /** Whose name, picture and preferences the local server shows; sent again to each new server. */
  setProfile(profile: CloudProfile): void {
    this.#profile = profile;
    if (this.#accountReady) this.#children.get("server")?.postMessage({ type: "cloud-profile", profile });
  }

  #postAccount(message: unknown): void {
    const server = this.#children.get("server");
    if (this.#accountReady && server) {
      server.postMessage(message);
      this.#pendingAccount = undefined;
    } else this.#pendingAccount = message;
  }

  #fork(which: string, entry: string, env: Record<string, string>): void {
    const child = utilityProcess.fork(entry, [], {
      serviceName: `UCCH ${which}`,
      stdio: "pipe",
      env: { ...process.env, ...env },
    });
    child.stdout?.on("data", (d: Buffer) => this.#env.log(`[${which}] ${d.toString().trimEnd()}`));
    child.stderr?.on("data", (d: Buffer) => this.#env.log(`[${which}] ${d.toString().trimEnd()}`));
    const relay = routerRelay(() => this.routerSession(), message => {
      if (this.#children.get(which) === child) child.postMessage(message);
    });
    child.once("exit", () => relay.close());
    child.on("message", (message: unknown) => {
      if (this.#children.get(which) !== child) return;
      const type = (message as { type?: string })?.type;
      if (which === "server" && type === "router-request") {
        relay.request(message as Parameters<typeof relay.request>[0]);
        return;
      }
      if (which === "server" && type === "router-cancel") {
        relay.cancel((message as { id: string }).id);
        return;
      }
      // The server's usage records for the headless roll-up and outbox. With no
      // device signed in there is nobody to upload to; the next write resends the day.
      if (which === "server" && type === "usage-days") {
        this.#children.get("headless")?.postMessage(message);
        return;
      }
      if (which === "headless" && type === "device-account") this.#postAccount(message);
      if (which === "server" && type === "account-ready") {
        this.#accountReady = true;
        if (this.#pendingAccount) this.#postAccount(this.#pendingAccount);
        if (this.#profile) this.setProfile(this.#profile);
      }
      this.#env.onMessage(message);
    });
    child.on("exit", (code: number) => {
      if (this.#children.get(which) !== child) return;
      this.#children.delete(which);
      if (!this.#stopping) this.#env.onCrash(which, code);
    });
    this.#children.set(which, child);
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    const exits = [...this.#children.values()].map(
      (child) =>
        new Promise<void>((done) => {
          const timer = setTimeout(done, 10_000);
          child.once("exit", () => {
            clearTimeout(timer);
            done();
          });
          child.kill();
        }),
    );
    await Promise.all(exits);
    this.#children.clear();
    this.#env.onMessage({ type: "reset" });
  }

  async healthy(): Promise<boolean> {
    if (!this.#serverPort) return false;
    try {
      const response = (await fetch(`${this.origin}/health`, { signal: AbortSignal.timeout(2_000) })) as unknown as { ok: boolean };
      return response.ok;
    } catch {
      return false;
    }
  }
}
