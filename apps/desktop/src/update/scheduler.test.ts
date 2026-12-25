import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { AppLayerManager } from "./app-layer.js";
import { signManifestBytes, type FetchLike, type Manifest } from "./manifest.js";
import { CHECK_EVERY_MS, SWAP_POLL_MS, UpdateScheduler } from "./scheduler.js";
import type { ShellState } from "./shell.js";
import type { UpdateStatus } from "./status.js";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

function setup(options: { shellMin?: string; current?: { sha: string; version: string }; fail?: boolean; shell?: ShellState; turn?: boolean; broken?: boolean } = {}) {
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
  let pending: string | null = null;
  let version = options.current?.version ?? "0.11.0";
  const layers = {
    get pending() {
      return pending;
    },
    state: { current: options.current?.sha ?? SHA_A, history: [], bad: [], backupFor: null },
    currentLayer: async () => ({ sha: options.current?.sha ?? SHA_A, version, migrations: 89, entries: { server: "", web: "", headless: "" } }),
    prepare: async (m: Manifest, _asset: unknown, progress: { onPercent(n: number): void; onUnpack(): void }) => {
      prepared.push(m.sha);
      for (const n of [0, 60, 100]) progress.onPercent(n);
      progress.onUnpack();
      pending = m.sha;
    },
    swapIfIdle: async () => {
      if (!pending || options.turn) return false;
      swaps += 1;
      pending = null;
      if (options.broken) return false;
      version = manifest.version;
      return true;
    },
  } as unknown as AppLayerManager;
  const shellChecks: (string | undefined)[] = [];
  const timers: { ms: number; fn: () => void }[] = [];
  const statuses: UpdateStatus[] = [];
  const scheduler: UpdateScheduler = new UpdateScheduler({
    layers,
    shell: {
      check: async (min?: string) => {
        shellChecks.push(min);
        if (options.shell) scheduler.onShellState(options.shell);
      },
    },
    onStatus: (status) => statuses.push(status),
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
  return { scheduler, options, statuses, prepared, shellChecks, timers, fetches: () => fetches, swaps: () => swaps };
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

  it("tells a person who asks that the app is up to date", async () => {
    const t = setup({ current: { sha: SHA_B, version: "0.12.0" } });
    await t.scheduler.checkNow();
    expect(t.statuses).toEqual([{ state: "checking" }, { state: "current", version: "0.12.0" }]);
    expect(t.shellChecks).toEqual([undefined]);
  });

  it("shows an asked update from download to installed", async () => {
    const t = setup();
    await t.scheduler.checkNow();
    expect(t.statuses).toEqual([
      { state: "checking" },
      ...[0, 60, 100].map((percent) => ({ state: "downloading", percent })),
      { state: "installing" },
      { state: "updated", version: "0.12.0" },
    ]);
  });

  it("waits for a running agent, then installs", async () => {
    const t = setup({ turn: true });
    await t.scheduler.checkNow();
    expect(t.scheduler.status).toEqual({ state: "waiting" });
    t.options.turn = false;
    await t.scheduler.checkNow();
    expect(t.scheduler.status).toEqual({ state: "updated", version: "0.12.0" });
  });

  it("follows a shell download to the restart", async () => {
    const t = setup({ current: { sha: SHA_B, version: "0.12.0" }, shell: { kind: "downloading", wanted: null, percent: 0 } });
    await t.scheduler.checkNow();
    t.scheduler.onShellState({ kind: "downloading", wanted: null, percent: 40 });
    expect(t.scheduler.status).toEqual({ state: "downloading", percent: 40 });
    t.scheduler.onShellState({ kind: "ready", version: "0.12.0", required: false });
    expect(t.scheduler.status).toEqual({ state: "restart", version: "0.12.0" });
  });

  it("explains a failure to a person who asked, and stays quiet otherwise", async () => {
    const offline = setup({ fail: true });
    await offline.scheduler.checkNow();
    expect(offline.scheduler.status).toMatchObject({ state: "error", message: expect.stringContaining("connection") });
    const broken = setup({ broken: true });
    await broken.scheduler.checkNow();
    expect(broken.scheduler.status).toMatchObject({ state: "error", message: expect.stringContaining("restored") });

    const quiet = setup({ fail: true });
    await quiet.scheduler.check();
    expect(quiet.scheduler.status).toEqual({ state: "idle" });
    const optional = setup({ current: { sha: SHA_B, version: "0.12.0" } });
    optional.scheduler.onShellState({ kind: "ready", version: "0.13.0", required: false });
    expect(optional.statuses).toEqual([]);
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
