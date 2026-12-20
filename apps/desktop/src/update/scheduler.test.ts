import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { AppLayerManager } from "./app-layer.js";
import { signManifestBytes, type FetchLike, type Manifest } from "./manifest.js";
import { CHECK_EVERY_MS, SWAP_POLL_MS, UpdateScheduler } from "./scheduler.js";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

function setup(options: { shellMin?: string; current?: { sha: string; version: string }; fail?: boolean } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const manifest: Manifest = {
    sha: SHA_B,
    version: "0.12.0",
    shellMin: options.shellMin ?? "0.1.0",
    protocol: 1,
    migrations: 90,
    assets: [{ name: `app-${SHA_B}-linux-x64.tar.gz`, sha256: "c".repeat(64), size: 10, platform: "linux-x64" }],
  };
  const bytes = Buffer.from(JSON.stringify(manifest));
  const sig = Buffer.from(signManifestBytes(bytes, privateKey));
  let fetches = 0;
  const fetch: FetchLike = async (url) => {
    fetches += 1;
    if (options.fail) throw new Error("offline");
    const body = url.endsWith(".sig") ? sig : bytes;
    return { ok: true, status: 200, body: null, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.length) as ArrayBuffer };
  };
  const prepared: string[] = [];
  let swaps = 0;
  const layers = {
    state: { current: options.current?.sha ?? SHA_A, history: [], bad: [], backupFor: null },
    currentLayer: async () => ({ sha: options.current?.sha ?? SHA_A, version: options.current?.version ?? "0.11.0", migrations: 89, entries: { server: "", web: "", headless: "" } }),
    prepare: async (m: Manifest) => void prepared.push(m.sha),
    swapIfIdle: async () => {
      swaps += 1;
      return true;
    },
  } as unknown as AppLayerManager;
  const shellChecks: (string | undefined)[] = [];
  const timers: { ms: number; fn: () => void }[] = [];
  const scheduler = new UpdateScheduler({
    layers,
    shell: { check: async (min?: string) => void shellChecks.push(min) },
    repo: "o/r",
    publicKey,
    shellVersion: "0.10.0",
    platform: "linux-x64",
    fetch,
    timers: {
      every: (ms, fn) => {
        timers.push({ ms, fn });
        return () => {};
      },
    },
  });
  return { scheduler, prepared, shellChecks, timers, fetches: () => fetches, swaps: () => swaps };
}

describe("UpdateScheduler", () => {
  it("prepares a newer build, tries a swap, and lets the shell look too", async () => {
    const t = setup();
    expect(await t.scheduler.check()).toMatchObject({ action: "install" });
    expect(t.prepared).toEqual([SHA_B]);
    expect(t.swaps()).toBe(1);
    expect(t.shellChecks).toEqual([undefined]);
  });

  it("waits for a new shell when this one is too old", async () => {
    const t = setup({ shellMin: "0.11.0" });
    expect(await t.scheduler.check()).toEqual({ action: "needs-shell", shellMin: "0.11.0" });
    expect(t.prepared).toEqual([]);
    expect(t.shellChecks).toEqual(["0.11.0"]);
  });

  it("does nothing when already current", async () => {
    const t = setup({ current: { sha: SHA_B, version: "0.12.0" } });
    expect(await t.scheduler.check()).toEqual({ action: "none", reason: "current" });
    expect(t.prepared).toEqual([]);
  });

  it("never throws when offline", async () => {
    const t = setup({ fail: true });
    expect(await t.scheduler.check()).toBeNull();
  });

  it("checks every 15 minutes, polls swaps every 10 s, and shares concurrent checks", async () => {
    const t = setup();
    t.scheduler.start();
    expect(t.timers.map((x) => x.ms).sort((a, b) => a - b)).toEqual([SWAP_POLL_MS, CHECK_EVERY_MS]);
    const [a, b] = [t.scheduler.check(), t.scheduler.check()];
    expect(a).toBe(b);
    await a;
  });

  it("checks when main reports a newer protocol, once per protocol", async () => {
    const t = setup();
    t.scheduler.onMainProtocol(1, 1);
    t.scheduler.onMainProtocol(2, 1);
    await t.scheduler.check();
    const after = t.fetches();
    t.scheduler.onMainProtocol(2, 1);
    await t.scheduler.check();
    // The repeat of protocol 2 started no check of its own; only the explicit one fetched.
    expect(t.fetches() - after).toBe(2);
  });
});
