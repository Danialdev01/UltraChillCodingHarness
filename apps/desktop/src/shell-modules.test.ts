import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { forgetDeviceKey, loadRuntimeSecret, loadOrCreateDeviceKey, type Crypt } from "./keys.js";
import { loadSettings, parseSettings, saveSettings } from "./settings.js";
import { describeOs, signIn, type FetchJson, type SignInStarted } from "./sign-in.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
const tmp = async () => {
  const d = await mkdtemp(join(tmpdir(), "ucch-shell-"));
  dirs.push(d);
  return d;
};

/** A stand-in keychain: reversible, but not the plain text. */
const keychain = (available = true): Crypt => ({
  isEncryptionAvailable: () => available,
  encryptString: (plain) => Buffer.from(plain, "utf8").reverse(),
  decryptString: (enc) => Buffer.from(enc).reverse().toString("utf8"),
});

describe("device key", () => {
  it("is made once and kept in the keychain, never in the clear", async () => {
    const dir = await tmp();
    const first = await loadOrCreateDeviceKey(dir, keychain());
    expect(first.protected).toBe(true);
    expect(Buffer.from(first.publicKey, "base64")).toHaveLength(32);
    const stored = await readFile(join(dir, "device.key.enc"), "utf8");
    expect(stored).not.toContain("PRIVATE KEY-----\n");
    await expect(stat(join(dir, "device.key"))).rejects.toThrow();
    const again = await loadOrCreateDeviceKey(dir, keychain());
    expect(again.publicKey).toBe(first.publicKey);
  });

  it("falls back to a 0600 file without a keychain, and moves into one later", async () => {
    const dir = await tmp();
    const plain = await loadOrCreateDeviceKey(dir, keychain(false));
    expect(plain.protected).toBe(false);
    if (process.platform !== "win32") expect((await stat(join(dir, "device.key"))).mode & 0o777).toBe(0o600);
    const moved = await loadOrCreateDeviceKey(dir, keychain(true));
    expect(moved.protected).toBe(true);
    expect(moved.publicKey).toBe(plain.publicKey);
    await expect(stat(join(dir, "device.key"))).rejects.toThrow();
  });

  it("refuses to make a new key when the keychain holding the old one is locked", async () => {
    const dir = await tmp();
    await loadOrCreateDeviceKey(dir, keychain());
    await expect(loadOrCreateDeviceKey(dir, keychain(false))).rejects.toThrow(/keychain/);
  });
});

describe("settings", () => {
  it("round-trips and fills defaults", async () => {
    const file = join(await tmp(), "settings.json");
    const fresh = await loadSettings(file, "https://main.example");
    expect(fresh).toEqual({ mainUrl: "https://main.example", device: null, autostart: true, projectsDir: null, importOffered: false, owner: null, signedInAs: null, linkPaused: false });
    await saveSettings(file, { ...fresh, autostart: false, device: { nodeId: "n1", name: "PC", wsUrl: "wss://main.example/api/nodes/ws" } });
    expect((await loadSettings(file, "x")).device?.nodeId).toBe("n1");
  });

  it("keeps the server an older version saved, and has none before one is chosen", async () => {
    const file = join(await tmp(), "settings.json");
    expect((await loadSettings(file)).mainUrl).toBeNull();
    await writeFile(file, JSON.stringify({ mainUrl: "https://ucch.example.com", owner: "ada", signedInAs: "ada", device: { nodeId: "n1", name: "PC", wsUrl: "wss://ucch.example.com/api/nodes/ws" }, view: "local" }));
    const kept = await loadSettings(file);
    expect(kept).toMatchObject({ mainUrl: "https://ucch.example.com", owner: "ada", signedInAs: "ada", device: { nodeId: "n1" } });
    // The old "local" view is gone: every window opens in the cloud.
    expect(kept).not.toHaveProperty("view");
    await writeFile(file, JSON.stringify({ mainUrl: "http://old.example.com/" }));
    expect((await loadSettings(file)).mainUrl).toBe("http://old.example.com");
  });

  it("ignores junk", async () => {
    expect(parseSettings({ mainUrl: "javascript:alert(1)", autostart: "yes", device: { nodeId: 3 } }, "https://m")).toEqual({ mainUrl: "https://m", device: null, autostart: true, projectsDir: null, importOffered: false, owner: null, signedInAs: null, linkPaused: false });
    const file = join(await tmp(), "settings.json");
    await writeFile(file, "{not json");
    expect((await loadSettings(file, "https://m")).mainUrl).toBe("https://m");
  });
});

describe("signIn", () => {
  const started: SignInStarted = { deviceCode: "dc", userCode: "BCDF-GHJK", verificationUrl: "https://m/pair?device=BCDF-GHJK", expiresAt: new Date(10 * 60_000).toISOString(), interval: 5 };
  const device = { publicKey: "k", name: "PC", os: "linux" as const, arch: "x64" };

  function server(polls: { status: number; body: unknown }[]) {
    const calls: string[] = [];
    const fetch: FetchJson = async (url) => {
      calls.push(url.replace("https://m", ""));
      const next = url.endsWith("/start") ? { status: 200, body: started } : (polls.shift() ?? { status: 200, body: { status: "pending" } });
      return { ok: next.status < 400, status: next.status, json: async () => next.body };
    };
    return { fetch, calls };
  }

  it("refuses a redirected or non-web device approval page", async () => {
    for (const verificationUrl of ["file:///pair?device=BCDF-GHJK", "https://other/pair?device=BCDF-GHJK", "https://m/pair?device=OTHER"]) {
      const fetch: FetchJson = async () => ({ ok: true, status: 200, json: async () => ({ ...started, verificationUrl }) });
      await expect(signIn({ mainUrl: "https://m", device, fetch, open: () => { throw new Error("opened"); } })).rejects.toThrow("Invalid device approval URL");
    }
  });

  it("opens the browser, waits through pending and a dropped poll, and returns the grant", async () => {
    let now = 0;
    const opened: string[] = [];
    const { fetch, calls } = server([
      { status: 200, body: { status: "pending" } },
      { status: 500, body: {} },
      { status: 200, body: { status: "approved", nodeId: "n1", name: "PC", mainUrl: "https://m", wsUrl: "wss://m/api/nodes/ws", protocol: 1 } },
    ]);
    const result = await signIn({ mainUrl: "https://m/", device, open: (u) => void opened.push(u), fetch, now: () => now, sleep: async (ms) => void (now += ms) });
    expect(opened).toEqual([started.verificationUrl]);
    expect(result).toMatchObject({ status: "approved", nodeId: "n1" });
    expect(calls).toEqual(["/api/nodes/device/start", "/api/nodes/device/poll", "/api/nodes/device/poll", "/api/nodes/device/poll"]);
  });

  it("reports denied and expired", async () => {
    let now = 0;
    const sleep = async (ms: number) => void (now += ms);
    expect(await signIn({ mainUrl: "https://m", device, open: () => {}, fetch: server([{ status: 200, body: { status: "denied" } }]).fetch, now: () => now, sleep })).toEqual({ status: "denied" });
    expect(await signIn({ mainUrl: "https://m", device, open: () => {}, fetch: server([{ status: 410, body: {} }]).fetch, now: () => now, sleep })).toEqual({ status: "expired" });
  });

  it("stops when cancelled", async () => {
    const controller = new AbortController();
    const result = await signIn({ mainUrl: "https://m", device, open: () => controller.abort(), fetch: server([]).fetch, now: () => 0, sleep: async () => {}, signal: controller.signal });
    expect(result).toEqual({ status: "cancelled" });
  });
});

describe("describeOs", () => {
  it("names Windows by build and Linux by os-release", async () => {
    expect(await describeOs("win32", "10.0.22631", async () => null)).toBe("Windows 11");
    expect(await describeOs("win32", "10.0.19045", async () => null)).toBe("Windows 10");
    expect(await describeOs("linux", "6.8", async () => 'NAME="Arch Linux"\nPRETTY_NAME="Arch Linux"\n')).toBe("Arch Linux");
    expect(await describeOs("linux", "6.8", async () => null)).toBe("Linux");
  });
});

it("keeps local secrets readable across keychain migration and device revocation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "runtime-key-"));
  dirs.push(dir);
  const first = await loadRuntimeSecret(dir, keychain(false));
  expect(first).toMatch(/^[a-f0-9]{64}$/);
  expect(await loadRuntimeSecret(dir, keychain(true))).toBe(first);
  await expect(readFile(join(dir, "runtime.key"))).rejects.toMatchObject({ code: "ENOENT" });
  await forgetDeviceKey(dir);
  await expect(loadRuntimeSecret(dir, keychain(false))).rejects.toThrow(/keychain/);
  expect(await loadRuntimeSecret(dir, keychain(true))).toBe(first);
});
