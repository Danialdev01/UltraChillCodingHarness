/**
 * Zero-setup sign-in (plan14 §1, D12): the desktop asks main for a device
 * code with its public key, opens `https://<main>/pair?device=<code>` in the
 * default browser, where the person is already signed in, and polls until
 * they approve or deny it. Approving registers this computer as a personal
 * node they own; no admin and no join token are involved.
 *
 * The wire shapes mirror `@ucch/protocol` (DeviceSignInRequest, …); they are
 * repeated here so the shell bundle does not pull in zod.
 */

export interface SignInDevice {
  publicKey: string;
  name: string;
  os: "linux" | "windows" | "darwin";
  arch: string;
  hostname?: string;
  label?: string;
  appVersion?: string;
  shellVersion?: string;
}

export interface SignInStarted {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  expiresAt: string;
  interval: number;
}

export type SignInResult =
  | { status: "approved"; nodeId: string; name: string; mainUrl: string; wsUrl: string; protocol: number }
  | { status: "denied" }
  | { status: "expired" }
  | { status: "cancelled" };

export type FetchJson = (url: string, init: { method: "POST"; body: string; headers: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface SignInOptions {
  mainUrl: string;
  device: SignInDevice;
  /** Opens the approval page: `shell.openExternal`. */
  open: (url: string) => void | Promise<void>;
  /** Shown in the app while waiting: the code to compare with the browser's. */
  onCode?: (started: SignInStarted) => void;
  fetch?: FetchJson;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  signal?: AbortSignal;
}

const post = async (fetcher: FetchJson, url: string, body: unknown, signal?: AbortSignal) => {
  const response = await fetcher(url, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" }, ...(signal ? { signal } : {}) });
  return { status: response.status, ok: response.ok, body: (await response.json().catch(() => ({}))) as Record<string, unknown> };
};

export async function signIn(options: SignInOptions): Promise<SignInResult> {
  const fetcher: FetchJson = options.fetch ?? ((url, init) => fetch(url, init) as unknown as ReturnType<FetchJson>);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const now = options.now ?? Date.now;
  const base = options.mainUrl.replace(/\/+$/, "");

  const origin = new URL(base);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
  if ((origin.protocol !== "https:" && !(loopback && origin.protocol === "http:")) || origin.username || origin.password) throw new Error("Sign-in requires HTTPS or localhost");
  const start = await post(fetcher, `${base}/api/nodes/device/start`, options.device, options.signal);
  if (!start.ok) throw new Error(typeof start.body.error === "string" ? start.body.error : `sign-in could not start (HTTP ${start.status})`);
  const started = start.body as unknown as SignInStarted;
  const approval = new URL(started.verificationUrl);
  if (approval.origin !== origin.origin || approval.pathname !== "/pair" || approval.searchParams.get("device") !== started.userCode || approval.username || approval.password) throw new Error("Invalid device approval URL");
  options.onCode?.(started);
  await options.open(started.verificationUrl);

  const deadline = Date.parse(started.expiresAt);
  const interval = Math.max(1, started.interval) * 1000;
  while (now() < deadline) {
    if (options.signal?.aborted) return { status: "cancelled" };
    await sleep(interval);
    if (options.signal?.aborted) return { status: "cancelled" };
    let poll: Awaited<ReturnType<typeof post>>;
    try {
      poll = await post(fetcher, `${base}/api/nodes/device/poll`, { deviceCode: started.deviceCode }, options.signal);
    } catch {
      // A dropped connection while waiting: keep polling until the code expires.
      continue;
    }
    if (poll.status === 410) return { status: "expired" };
    if (poll.status === 429) {
      await sleep(interval);
      continue;
    }
    if (!poll.ok) continue;
    const status = poll.body.status;
    if (status === "approved") return poll.body as unknown as SignInResult;
    if (status === "denied") return { status: "denied" };
  }
  return { status: "expired" };
}

/** `Windows 11`, `Arch Linux`: what the approval page and Account → Devices show. */
export async function describeOs(platform: NodeJS.Platform, release: string, readOsRelease: () => Promise<string | null>): Promise<string> {
  if (platform === "win32") {
    const build = Number(release.split(".")[2] ?? 0);
    return build >= 22000 ? "Windows 11" : "Windows 10";
  }
  if (platform === "linux") {
    const text = await readOsRelease();
    const name = text?.match(/^PRETTY_NAME="?([^"\n]+)"?/m)?.[1] ?? text?.match(/^NAME="?([^"\n]+)"?/m)?.[1];
    return name ?? "Linux";
  }
  return platform === "darwin" ? "macOS" : platform;
}
