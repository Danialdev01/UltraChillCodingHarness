import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TunnelRuntime, type TunnelRuntimeOptions } from "./tunnel-runtime.js";

const QUICK_URL = "https://quiet-river-1234.trycloudflare.com";
const TOKEN = "eyJhIjoiYWNjb3VudCIsInQiOiJ0dW5uZWwiLCJzIjoic2VjcmV0c2VjcmV0c2VjcmV0c2VjcmV0c2VjcmV0In0=";

/** A `cloudflared` that does what the test says, when it says. */
class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: string | null = null;
  killed: string[] = [];
  constructor(
    readonly args: readonly string[],
    readonly env: NodeJS.ProcessEnv,
  ) {
    super();
  }
  say(line: string) {
    this.stderr.write(`${line}\n`);
  }
  kill(signal: string) {
    this.killed.push(signal);
    this.exit(null, signal);
    return true;
  }
  exit(code: number | null, signal: string | null = null) {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("exit", code, signal);
  }
}

function harness(overrides: Partial<TunnelRuntimeOptions> = {}) {
  const children: FakeChild[] = [];
  let ready = false;
  const onForceHttp2 = vi.fn();
  const runtime = new TunnelRuntime({
    originUrl: "http://127.0.0.1:3001",
    findBinary: async () => ({ path: "/usr/bin/cloudflared", version: "2026.11.0" }),
    spawn: (_command: string, args: readonly string[], options: SpawnOptions) => {
      const child = new FakeChild(args, options.env ?? {});
      children.push(child);
      return child as unknown as ChildProcess;
    },
    fetch: async () => ({ ok: ready }),
    freePort: async () => 45678,
    random: () => 1,
    healthEveryMs: 100,
    killGraceMs: 50,
    onForceHttp2,
    ...overrides,
  });
  return {
    runtime,
    children,
    onForceHttp2,
    setReady: (value: boolean) => {
      ready = value;
    },
    last: () => children[children.length - 1]!,
  };
}

/** Lets stream callbacks and promise chains run. */
const flush = () => vi.advanceTimersByTimeAsync(0);

describe("TunnelRuntime", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("runs a quick tunnel at the server's own address and reads its public URL", async () => {
    const t = harness();
    await t.runtime.start({ mode: "quick" });
    expect(t.runtime.status.state).toBe("starting");
    expect(t.last().args).toEqual([
      "tunnel",
      "--no-autoupdate",
      "--metrics",
      "127.0.0.1:45678",
      "--url",
      "http://127.0.0.1:3001",
    ]);
    expect(t.last().env.TUNNEL_POST_QUANTUM).toBe("true");

    t.last().say("2026-12-03T10:00:00Z INF Requesting new quick Tunnel on trycloudflare.com...");
    t.last().say(`2026-12-03T10:00:01Z INF |  ${QUICK_URL}                                 |`);
    await flush();
    expect(t.runtime.status.url).toBe(QUICK_URL);
    // Not reachable until the edge says so.
    expect(t.runtime.publicUrl).toBeNull();

    t.setReady(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(t.runtime.status.state).toBe("connected");
    expect(t.runtime.publicUrl).toBe(QUICK_URL);
    expect(t.runtime.hostname).toBe("quiet-river-1234.trycloudflare.com");
  });

  it("does not take api.trycloudflare.com, which appears in error lines, for the tunnel's URL", async () => {
    const t = harness();
    await t.runtime.start({ mode: "quick" });
    t.last().say('ERR failed to request quick Tunnel error="Post \\"https://api.trycloudflare.com/tunnel\\": EOF"');
    await flush();
    expect(t.runtime.status.url).toBeNull();
  });

  it("passes a named tunnel's token in the environment, never on the command line", async () => {
    const t = harness();
    await t.runtime.start({ mode: "named", token: TOKEN, hostname: "ucch.example.com" });
    expect(t.last().args).not.toContain(TOKEN);
    expect(t.last().args.at(-1)).toBe("run");
    expect(t.last().env.TUNNEL_TOKEN).toBe(TOKEN);
    expect(t.runtime.status.url).toBe("https://ucch.example.com");
  });

  it("keeps the token out of the status when cloudflared prints it", async () => {
    const t = harness();
    await t.runtime.start({ mode: "named", token: TOKEN, hostname: "ucch.example.com" });
    t.last().say(`ERR could not use token ${TOKEN}`);
    await flush();
    expect(t.runtime.status.lastError).toContain("[redacted]");
    expect(t.runtime.status.lastError).not.toContain(TOKEN);
  });

  it("reports reconnecting when the edge drops, and connected again when it is back", async () => {
    const t = harness();
    await t.runtime.start({ mode: "named", token: TOKEN, hostname: "ucch.example.com" });
    t.setReady(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(t.runtime.status.state).toBe("connected");
    t.setReady(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(t.runtime.status.state).toBe("reconnecting");
    // The hostname still names the tunnel's requests while it recovers.
    expect(t.runtime.hostname).toBe("ucch.example.com");
    t.setReady(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(t.runtime.status.state).toBe("connected");
  });

  it("restarts a crashed child with backoff, and a quick tunnel gets a new address", async () => {
    const t = harness();
    await t.runtime.start({ mode: "quick" });
    t.last().say(`INF ${QUICK_URL}`);
    await flush();
    t.last().exit(1);
    expect(t.runtime.status.state).toBe("reconnecting");
    expect(t.runtime.status.url).toBeNull();
    expect(t.children).toHaveLength(1);
    // First retry after 1 s (random() = 1 → full delay).
    await vi.advanceTimersByTimeAsync(999);
    expect(t.children).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.children).toHaveLength(2);
    // Second after 2 s.
    t.last().exit(1);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(t.children).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.children).toHaveLength(3);
  });

  it("gives up after ten crashes in ten minutes", async () => {
    const t = harness();
    await t.runtime.start({ mode: "quick" });
    for (let i = 0; i < 10; i++) {
      t.last().say("ERR something broke");
      await flush();
      t.last().exit(1);
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(t.runtime.status.state).toBe("error");
    expect(t.runtime.status.lastError).toContain("something broke");
    const spawned = t.children.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(t.children).toHaveLength(spawned);
  });

  it("falls back to HTTP/2 after QUIC keeps failing, and says so once", async () => {
    const t = harness();
    await t.runtime.start({ mode: "quick" });
    const first = t.last();
    for (let i = 0; i < 3; i++) first.say("ERR Failed to dial a quic connection error=\"timeout: no recent network activity\"");
    await flush();
    expect(t.onForceHttp2).toHaveBeenCalledTimes(1);
    expect(first.killed).toEqual(["SIGTERM"]);
    await flush();
    expect(t.last()).not.toBe(first);
    expect(t.last().args).toContain("http2");
    expect(t.runtime.status.protocol).toBe("http2");
    // The old child's exit was a restart, not a crash.
    expect(t.runtime.status.state).toBe("starting");
  });

  it("starts in HTTP/2 when told to", async () => {
    const t = harness();
    await t.runtime.start({ mode: "quick" }, { forceHttp2: true });
    expect(t.last().args).toEqual(expect.arrayContaining(["--protocol", "http2"]));
  });

  it("stops the child and does not restart it", async () => {
    const t = harness();
    await t.runtime.start({ mode: "quick" });
    const child = t.last();
    await t.runtime.stop();
    expect(child.killed).toEqual(["SIGTERM"]);
    expect(t.runtime.status.state).toBe("off");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(t.children).toHaveLength(1);
  });

  it("reports a missing binary without spawning anything", async () => {
    const t = harness({ findBinary: async () => null });
    await t.runtime.start({ mode: "quick" });
    expect(t.runtime.status.state).toBe("binary_missing");
    expect(t.children).toHaveLength(0);
  });

  it("emits each change of state", async () => {
    const t = harness();
    const states: string[] = [];
    t.runtime.on("status", (status: { state: string }) => states.push(status.state));
    await t.runtime.start({ mode: "quick" });
    t.last().say(`INF ${QUICK_URL}`);
    t.setReady(true);
    await vi.advanceTimersByTimeAsync(100);
    await t.runtime.stop();
    expect(states.filter((s, i) => s !== states[i - 1])).toEqual(["starting", "connected", "stopping", "off"]);
  });
});
