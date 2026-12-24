import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { layoutFor, type LayerInfo, type Layout } from "../layout.js";
import { AppLayerManager, type RuntimeControl } from "./app-layer.js";
import type { FetchLike, Manifest } from "./manifest.js";
import { packTarGz } from "./tar.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function tmp(prefix: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

const sha = (n: number) => n.toString(16).padStart(40, "0");

/** A tarball holding a layer.json for `n` (version 0.n.0) and one file. */
async function buildLayer(n: number, migrations = 89): Promise<{ file: string; bytes: Buffer }> {
  const src = await tmp("layer-src-");
  await writeFile(join(src, "layer.json"), JSON.stringify({ sha: sha(n), version: `0.${n}.0`, migrations }));
  await mkdir(join(src, "server", "dist"), { recursive: true });
  await writeFile(join(src, "server", "dist", "server.mjs"), `// build ${n}\n`);
  const out = join(await tmp("layer-out-"), `app-${n}.tar.gz`);
  await packTarGz(src, out);
  return { file: out, bytes: await readFile(out) };
}

function manifestFor(n: number, bytes: Buffer): Manifest {
  return {
    sha: sha(n),
    version: `0.${n}.0`,
    shellMin: "0.0.0",
    protocol: 1,
    migrations: 89,
    assets: [{ name: `app-${n}.tar.gz`, sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length, platform: "linux-x64" }],
  };
}

class FakeRuntime implements RuntimeControl {
  started: string[] = [];
  stops = 0;
  /** Shas that never answer /health. */
  broken = new Set<string>();
  running: string | null = null;
  async start(_dir: string, layer: LayerInfo) {
    this.started.push(layer.sha);
    this.running = layer.sha;
  }
  async stop() {
    this.stops += 1;
    this.running = null;
  }
  async healthy() {
    return this.running !== null && !this.broken.has(this.running);
  }
}

async function setup(options: { idle?: boolean } = {}) {
  const layout: Layout = layoutFor(await tmp("ucch-native-"));
  const runtime = new FakeRuntime();
  let clock = 1_000_000;
  const idle = { value: options.idle ?? true, isIdle: () => idle.value };
  const served = new Map<string, Buffer>();
  const fetch: FetchLike = async (url) => {
    const name = decodeURIComponent(url.split("/").pop()!);
    const body = served.get(name);
    if (!body) return { ok: false, status: 404, body: null, arrayBuffer: async () => new ArrayBuffer(0) };
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.length) as ArrayBuffer,
      body: (async function* () {
        yield new Uint8Array(body);
      })(),
    };
  };
  const swapped: string[] = [];
  const rolledBack: string[] = [];
  const manager = new AppLayerManager({
    layout,
    runtime,
    idle,
    repo: "o/r",
    fetch,
    now: () => clock,
    // Every health wait advances the fake clock, so a broken build times out at once.
    sleep: async (ms) => {
      clock += ms;
    },
    healthTimeoutMs: 2_000,
    healthIntervalMs: 500,
    onSwapped: (l) => swapped.push(l.sha),
    onRolledBack: (s, why) => rolledBack.push(`${s}:${why}`),
  });
  await manager.init();
  const publish = async (n: number, migrations = 89) => {
    const { bytes } = await buildLayer(n, migrations);
    const m = manifestFor(n, bytes);
    served.set(m.assets[0]!.name, bytes);
    return m;
  };
  const install = async (n: number) => {
    const m = await publish(n);
    await manager.prepare(m, m.assets[0]!);
    return manager.swapIfIdle();
  };
  return { layout, runtime, manager, idle, publish, install, swapped, rolledBack, advance: (ms: number) => (clock += ms) };
}

describe("AppLayerManager", () => {
  it("downloads, verifies, unpacks and swaps when idle", async () => {
    const t = await setup();
    expect(await t.install(1)).toBe(true);
    expect(t.manager.state.current).toBe(sha(1));
    expect(t.runtime.started).toEqual([sha(1)]);
    expect(t.swapped).toEqual([sha(1)]);
    expect(await readFile(join(t.manager.versionDir(sha(1)), "server/dist/server.mjs"), "utf8")).toContain("build 1");
    // The state survives a restart.
    const saved = JSON.parse(await readFile(t.layout.state, "utf8"));
    expect(saved.current).toBe(sha(1));
  });

  it("waits while a turn is running, then swaps", async () => {
    const t = await setup({ idle: false });
    const m = await t.publish(1);
    await t.manager.prepare(m, m.assets[0]!);
    expect(await t.manager.swapIfIdle()).toBe(false);
    expect(t.manager.pending).toBe(sha(1));
    t.idle.value = true;
    expect(await t.manager.swapIfIdle()).toBe(true);
  });

  it("refuses a download whose sha256 does not match", async () => {
    const t = await setup();
    const m = await t.publish(1);
    const bad = { ...m.assets[0]!, sha256: "0".repeat(64) };
    await expect(t.manager.prepare(m, bad)).rejects.toThrow(/sha256/);
    expect(t.manager.pending).toBeNull();
    expect(await readdir(t.layout.versions)).toEqual([]);
  });

  it("rolls back after a failed health check, restores the database, and never retries the sha", async () => {
    const t = await setup();
    await t.install(1);
    await mkdir(t.layout.db, { recursive: true });
    await writeFile(join(t.layout.db, "PG_VERSION"), "before");
    t.runtime.broken.add(sha(2));
    // The broken build's migrations would have changed the database.
    const realStart = t.runtime.start.bind(t.runtime);
    t.runtime.start = async (dir, layer) => {
      if (layer.sha === sha(2)) await writeFile(join(t.layout.db, "PG_VERSION"), "migrated");
      return realStart(dir, layer);
    };
    const m2 = await t.publish(2, 90);
    await t.manager.prepare(m2, m2.assets[0]!);
    expect(await t.manager.swapIfIdle()).toBe(false);
    expect(t.manager.state.current).toBe(sha(1));
    expect(t.manager.isBad(sha(2))).toBe(true);
    expect(t.rolledBack).toEqual([`${sha(2)}:health check failed`]);
    expect(t.runtime.running).toBe(sha(1));
    expect(await readFile(join(t.layout.db, "PG_VERSION"), "utf8")).toBe("before");
    // A bad sha is skipped from now on.
    await t.manager.prepare(m2, m2.assets[0]!);
    expect(t.manager.pending).toBeNull();
  });

  it("rolls back a swapped version that crashes twice within 5 minutes", async () => {
    const t = await setup();
    await t.install(1);
    await t.install(2);
    expect(await t.manager.onRuntimeCrash()).toBe("restart");
    t.advance(60_000);
    expect(await t.manager.onRuntimeCrash()).toBe("rolled-back");
    expect(t.manager.state.current).toBe(sha(1));
    expect(t.manager.isBad(sha(2))).toBe(true);
  });

  it("restarts rather than rolls back when crashes are far apart", async () => {
    const t = await setup();
    await t.install(1);
    await t.install(2);
    expect(await t.manager.onRuntimeCrash()).toBe("restart");
    t.advance(6 * 60_000);
    expect(await t.manager.onRuntimeCrash()).toBe("restart");
  });

  it("keeps the newest three versions", async () => {
    const t = await setup();
    for (const n of [1, 2, 3, 4, 5]) await t.install(n);
    expect((await readdir(t.layout.versions)).sort()).toEqual([sha(3), sha(4), sha(5)]);
    expect(t.manager.state.history).toEqual([sha(4), sha(3)]);
  });

  it("adopts the bundled layer on a first run, before ever going online", async () => {
    const t = await setup();
    const { file, bytes } = await buildLayer(7);
    const became = await t.manager.adoptBundled(file, { sha: sha(7), version: "0.7.0", sha256: createHash("sha256").update(bytes).digest("hex") });
    expect(became).toBe(false);
    expect(t.manager.state.current).toBe(sha(7));
    expect(await t.manager.startCurrent()).toMatchObject({ sha: sha(7) });
    await expect(stat(join(t.manager.versionDir(sha(7)), "layer.json"))).resolves.toBeTruthy();
  });

  it("applies a newer bundled layer at launch, and a rebuild of the same commit", async () => {
    const t = await setup({ idle: false });
    const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
    const first = await buildLayer(1);
    await t.manager.adoptBundled(first.file, { sha: sha(1), version: "0.1.0", sha256: digest(first.bytes) });
    const next = await buildLayer(2);
    expect(await t.manager.adoptBundled(next.file, { sha: sha(2), version: "0.2.0", sha256: digest(next.bytes) })).toBe(true);
    expect(await t.manager.swapPending()).toBe(true);
    expect(t.manager.state.current).toBe(sha(2));

    const server = join(t.manager.versionDir(sha(2)), "server/dist/server.mjs");
    await writeFile(server, "// stale\n");
    const info = { sha: sha(2), version: "0.2.0", sha256: digest(next.bytes) };
    await t.manager.adoptBundled(next.file, info);
    expect(await readFile(server, "utf8")).toContain("stale");
    const rebuilt = await buildLayer(2, 90);
    expect(await t.manager.adoptBundled(rebuilt.file, { ...info, sha256: digest(rebuilt.bytes) })).toBe(false);
    expect(await readFile(server, "utf8")).toContain("build 2");
  });
});
