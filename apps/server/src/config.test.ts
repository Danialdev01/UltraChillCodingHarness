import { describe, expect, it, vi } from "vitest";
import { CHECKOUT_BRIDGE_BIN, IMAGE_BRIDGE_BIN, cliProvidersEnabled, defaultCliTotal, defaultGateParallel, loadConfig, readHostCapacity, logLevel, resolveBridgeBin, shellPluginEnabled, webOrigin } from "./config.js";

const base = {
  DATABASE_URL: "postgres://u:p@localhost:5432/ucch",
  NODE_ENV: "test",
  DEV_AUTH_BYPASS: "true",
};

const load = (over: Record<string, string> = {}) => loadConfig({ ...base, ...over });

describe("agent configuration", () => {
  it("caps the loop at 25 iterations unless told otherwise", () => {
    expect(load().AGENT_MAX_ITERATIONS).toBe(25);
    expect(load({ AGENT_MAX_ITERATIONS: "4" }).AGENT_MAX_ITERATIONS).toBe(4);
  });

  // A cap of zero would answer nothing; a fractional one is a typo.
  it("refuses a nonsensical cap rather than clamping it", () => {
    expect(() => load({ AGENT_MAX_ITERATIONS: "0" })).toThrow(/AGENT_MAX_ITERATIONS/);
    expect(() => load({ AGENT_MAX_ITERATIONS: "-1" })).toThrow(/AGENT_MAX_ITERATIONS/);
    expect(() => load({ AGENT_MAX_ITERATIONS: "2.5" })).toThrow(/AGENT_MAX_ITERATIONS/);
  });

  it("treats host shell access as off unless explicitly turned on", () => {
    expect(load().AGENT_ALLOW_HOST_SHELL).toBe(false);
    expect(load({ AGENT_ALLOW_HOST_SHELL: "yes" }).AGENT_ALLOW_HOST_SHELL).toBe(false);
    expect(load({ AGENT_ALLOW_HOST_SHELL: "true" }).AGENT_ALLOW_HOST_SHELL).toBe(true);
    expect(load({ AGENT_ALLOW_HOST_SHELL: "1" }).AGENT_ALLOW_HOST_SHELL).toBe(true);
  });
});

describe("memory pressure admission", () => {
  it("is off by default and checks the resume line against the pause line", () => {
    expect(load().AGENT_MEMORY_PAUSE_PERCENT).toBeUndefined();
    expect(load().AGENT_MEMORY_STALE_MS).toBe(60_000);
    expect(load({ AGENT_MEMORY_PAUSE_PERCENT: "85", AGENT_MEMORY_RESUME_PERCENT: "75" }).AGENT_MEMORY_RESUME_PERCENT).toBe(75);
    expect(() => load({ AGENT_MEMORY_PAUSE_PERCENT: "101" })).toThrow(/AGENT_MEMORY_PAUSE_PERCENT/);
    expect(() => load({ AGENT_MEMORY_PAUSE_PERCENT: "70", AGENT_MEMORY_RESUME_PERCENT: "80" })).toThrow(/RESUME/);
    expect(() => load({ AGENT_MEMORY_RESUME_PERCENT: "80" })).toThrow(/RESUME/);
  });
});

describe("shellPluginEnabled", () => {
  const production = {
    NODE_ENV: "production",
    DEV_AUTH_BYPASS: "false",
    GITHUB_CLIENT_ID: "id",
    GITHUB_CLIENT_SECRET: "secret",
  };

  it("loads the plugin in development without being asked", () => {
    expect(shellPluginEnabled(load())).toBe(true);
    expect(shellPluginEnabled(load({ NODE_ENV: "test" }))).toBe(true);
  });

  // In production the server holds the Docker socket, so bash on the host is
  // root on the host. It has to be chosen.
  it("refuses the plugin in production until the flag is set", () => {
    expect(shellPluginEnabled(load(production))).toBe(false);
    expect(shellPluginEnabled(load({ ...production, AGENT_ALLOW_HOST_SHELL: "true" }))).toBe(true);
  });
});

describe("provider configuration", () => {
  it("has a credential root and a per-user concurrency cap by default", () => {
    expect(load().CREDS_ROOT).toBe("/srv/ucch/creds");
    expect(load().AGENT_MAX_CONCURRENT_PER_USER).toBe(2);
    expect(load({ AGENT_MAX_CONCURRENT_PER_USER: "5" }).AGENT_MAX_CONCURRENT_PER_USER).toBe(5);
    expect(() => load({ AGENT_MAX_CONCURRENT_PER_USER: "0" })).toThrow(/CONCURRENT/);
  });

  it("caps the turns running on the whole server", () => {
    expect(load().AGENT_MAX_CONCURRENT_TOTAL).toBeGreaterThanOrEqual(1);
    expect(load().AGENT_MAX_NATIVE_TOTAL).toBe(32);
    expect(load({ AGENT_MAX_CONCURRENT_TOTAL: "8" }).AGENT_MAX_CONCURRENT_TOTAL).toBe(8);
    expect(() => load({ AGENT_MAX_NATIVE_TOTAL: "0" })).toThrow(/NATIVE_TOTAL/);
  });

  // plan15 Phase 1: sized for memory alone, five turns crowded six cores.
  it("derives the turn and gate-check limits from memory and cores, unless set", () => {
    const GB = 1024 ** 3;
    const on = (cores: number, memoryGb: number, over: Record<string, string> = {}) =>
      loadConfig({ ...base, ...over }, () => ({ cores, memoryBytes: memoryGb * GB }));
    // 7 GB holds five turns; six cores leave five beside the checks.
    expect(on(6, 7).AGENT_MAX_CONCURRENT_TOTAL).toBe(5);
    // Memory to spare: the cores decide.
    expect(on(6, 11).AGENT_MAX_CONCURRENT_TOTAL).toBe(5);
    expect(on(16, 64).AGENT_MAX_CONCURRENT_TOTAL).toBe(15);
    // Cores to spare: memory decides.
    expect(on(16, 7).AGENT_MAX_CONCURRENT_TOTAL).toBe(5);
    // Never none.
    expect(on(1, 2).AGENT_MAX_CONCURRENT_TOTAL).toBe(1);
    expect(on(6, 7).GATE_MAX_PARALLEL).toBe(3);
    expect(on(1, 7).GATE_MAX_PARALLEL).toBe(1);
    expect(on(5, 7).GATE_MAX_PARALLEL).toBe(2);
    // An explicit setting wins, and the machine is not read for it.
    const host = vi.fn(() => ({ cores: 2, memoryBytes: 2 * GB }));
    const set = loadConfig({ ...base, AGENT_MAX_CONCURRENT_TOTAL: "9", GATE_MAX_PARALLEL: "4" }, host);
    expect([set.AGENT_MAX_CONCURRENT_TOTAL, set.GATE_MAX_PARALLEL]).toEqual([9, 4]);
    expect(host).not.toHaveBeenCalled();
    expect(on(2, 2, { GATE_MAX_PARALLEL: "6" }).GATE_MAX_PARALLEL).toBe(6);
    expect(() => load({ GATE_MAX_PARALLEL: "0" })).toThrow(/GATE_MAX_PARALLEL/);
  });

  it("reads this machine's capacity", () => {
    const host = readHostCapacity();
    expect(host.cores).toBeGreaterThanOrEqual(1);
    expect(host.memoryBytes).toBeGreaterThan(0);
    expect(defaultCliTotal(host)).toBeGreaterThanOrEqual(1);
    expect(defaultGateParallel(host)).toBeGreaterThanOrEqual(1);
  });

  it("talks to OpenRouter unless pointed at a mock", () => {
    expect(load().OPENROUTER_BASE_URL).toBe("https://openrouter.ai/api/v1");
    expect(load({ OPENROUTER_BASE_URL: "http://127.0.0.1:4010/api/v1/" }).OPENROUTER_BASE_URL).toBe(
      "http://127.0.0.1:4010/api/v1",
    );
    expect(() => load({ OPENROUTER_BASE_URL: "not a url" })).toThrow(/OPENROUTER_BASE_URL/);
  });

  it("transcribes dictation with an audio-capable OpenRouter model", () => {
    expect(load({ TRANSCRIBE_MODEL: "" }).TRANSCRIBE_MODEL).toBe("google/gemini-3.8-flash");
    expect(load({ TRANSCRIBE_MODEL: "openai/gpt-4o-audio-preview" }).TRANSCRIBE_MODEL).toBe(
      "openai/gpt-4o-audio-preview",
    );
  });

  it("resolves the CLIs through PATH unless pinned", () => {
    expect(load().CLAUDE_BIN).toBe("claude");
    expect(load({ CODEX_BIN: "/opt/codex/bin/codex" }).CODEX_BIN).toBe("/opt/codex/bin/codex");
    expect(load().OMP_BIN).toBe("omp");
    expect(load({ OMP_BIN: "/opt/omp/bin/omp" }).OMP_BIN).toBe("/opt/omp/bin/omp");
  });

  it("keeps OMP off and the native loop available unless told otherwise", () => {
    expect(load().OMP_ENABLED).toBe(false);
    expect(load({ OMP_ENABLED: "true" }).OMP_ENABLED).toBe(true);
    expect(load({ OMP_ENABLED: "1" }).OMP_ENABLED).toBe(true);
    expect(load().NATIVE_LOOP_FALLBACK).toBe(true);
    // Compose passes an unset variable through as "".
    expect(load({ NATIVE_LOOP_FALLBACK: "" }).NATIVE_LOOP_FALLBACK).toBe(true);
    expect(load({ NATIVE_LOOP_FALLBACK: "false" }).NATIVE_LOOP_FALLBACK).toBe(false);
    expect(load({ NATIVE_LOOP_FALLBACK: "0" }).NATIVE_LOOP_FALLBACK).toBe(false);
  });

  it("finds the bridge bundle in the image, then in this checkout", () => {
    expect(resolveBridgeBin("/set/by/env.mjs", () => false)).toBe("/set/by/env.mjs");
    expect(resolveBridgeBin(undefined, (path) => path === IMAGE_BRIDGE_BIN)).toBe(IMAGE_BRIDGE_BIN);
    expect(resolveBridgeBin(undefined, (path) => path === CHECKOUT_BRIDGE_BIN)).toBe(CHECKOUT_BRIDGE_BIN);
    expect(resolveBridgeBin("packages/omp-bridge/dist/omp-bridge.mjs", () => false)).toBe(CHECKOUT_BRIDGE_BIN);
    expect(CHECKOUT_BRIDGE_BIN).toMatch(/packages\/omp-bridge\/dist\/omp-bridge\.mjs$/);
    // Nothing found: the image's path, which the startup check reports missing.
    expect(resolveBridgeBin(undefined, () => false)).toBe(IMAGE_BRIDGE_BIN);
  });

  it("caps OMP processes, subagents and bridge calls", () => {
    expect(load().OMP_TURN_TOTAL).toBe(6);
    expect(load().OMP_WORKERS_PER_TURN).toBe(4);
    expect(load().OMP_BRIDGE_MAX_SECONDS).toBe(300);
    expect(load({ OMP_BRIDGE_BIN: "/x/bridge.mjs" }).OMP_BRIDGE_BIN).toBe("/x/bridge.mjs");
    expect(load({ OMP_TURN_TOTAL: "3" }).OMP_TURN_TOTAL).toBe(3);
    expect(() => load({ OMP_TURN_TOTAL: "0" })).toThrow(/OMP_TURN_TOTAL/);
    expect(() => load({ OMP_WORKERS_PER_TURN: "1.5" })).toThrow(/OMP_WORKERS_PER_TURN/);
  });

  // A CLI provider hands the model a host shell, which is what the shell
  // plugin is; one gate for both.
  it("follows the host-shell gate exactly", () => {
    const production = {
      NODE_ENV: "production",
      DEV_AUTH_BYPASS: "false",
      GITHUB_CLIENT_ID: "id",
      GITHUB_CLIENT_SECRET: "secret",
    };
    expect(cliProvidersEnabled(load())).toBe(true);
    expect(cliProvidersEnabled(load(production))).toBe(false);
    expect(cliProvidersEnabled(load({ ...production, AGENT_ALLOW_HOST_SHELL: "1" }))).toBe(true);
  });
});

describe("empty values", () => {
  it("treats a blank variable as unset rather than as a bad value", () => {
    const config = load({ DEFAULT_USER_EMAIL: "", DEFAULT_MODEL: "", PUBLIC_PREVIEW_PORT: "" });
    expect(config.DEFAULT_USER_EMAIL).toBeUndefined();
    expect(config.DEFAULT_MODEL).toBe("anthropic/claude-sonnet-4.5");
    expect(config.PUBLIC_PREVIEW_PORT).toBeUndefined();
  });
});

describe("preview configuration", () => {
  it("derives the web origin from the root domain unless told otherwise", () => {
    expect(webOrigin(load())).toBe("http://ucch.localhost");
    expect(webOrigin(load({ PUBLIC_WEB_ORIGIN: "http://localhost:3000" }))).toBe(
      "http://localhost:3000",
    );
    expect(() => load({ PUBLIC_WEB_ORIGIN: "not a url" })).toThrow(/PUBLIC_WEB_ORIGIN/);
  });

  it("leaves the preview port off unless set, and refuses a bad one", () => {
    expect(load().PUBLIC_PREVIEW_PORT).toBeUndefined();
    expect(load({ PUBLIC_PREVIEW_PORT: "3001" }).PUBLIC_PREVIEW_PORT).toBe(3001);
    expect(() => load({ PUBLIC_PREVIEW_PORT: "70000" })).toThrow(/PUBLIC_PREVIEW_PORT/);
  });
});

describe("the server's address", () => {
  it("is the environment's only when it names a domain or an origin", () => {
    expect(load().ADDRESS_FROM_ENV).toBe(false);
    expect(load({ ROOT_DOMAIN: "", PUBLIC_WEB_ORIGIN: "", PUBLIC_SCHEME: "https" }).ADDRESS_FROM_ENV).toBe(false);
    expect(load({ ROOT_DOMAIN: "ucch.example.com" }).ADDRESS_FROM_ENV).toBe(true);
    expect(load({ PUBLIC_WEB_ORIGIN: "http://localhost:3000" }).ADDRESS_FROM_ENV).toBe(true);
  });
});

describe("DEV_AUTH_BYPASS", () => {
  it("is refused unless the environment says development or test", () => {
    const { NODE_ENV: _, ...withoutEnv } = base;
    expect(() => loadConfig(withoutEnv)).toThrow(/DEV_AUTH_BYPASS/);
    expect(() => load({ NODE_ENV: "production" })).toThrow(/DEV_AUTH_BYPASS/);
    expect(load({ NODE_ENV: "development" }).DEV_AUTH_BYPASS).toBe(true);
  });
});

describe("runtime settings", () => {
  it("opens 20 database connections unless told otherwise", () => {
    expect(load().DB_POOL_MAX).toBe(20);
    expect(load({ DB_POOL_MAX: "40" }).DB_POOL_MAX).toBe(40);
    expect(() => load({ DB_POOL_MAX: "4" })).toThrow(/DB_POOL_MAX/);
  });

  // Every command in flight can hold a connection; the routes need the rest.
  it("refuses more engine commands at once than the pool leaves room for", () => {
    expect(load({ DB_POOL_MAX: "12", ENGINE_MAX_PARALLEL: "8" }).ENGINE_MAX_PARALLEL).toBe(8);
    expect(() => load({ DB_POOL_MAX: "11", ENGINE_MAX_PARALLEL: "8" })).toThrow(/ENGINE_MAX_PARALLEL \(8\) must be at most DB_POOL_MAX - 4 \(7\)/);
    expect(() => load({ ENGINE_MAX_PARALLEL: "17" })).toThrow(/ENGINE_MAX_PARALLEL/);
  });

  it("starts children at OOM score 800 and nice 10, within the kernel's ranges", () => {
    expect(load().CHILD_OOM_ADJ).toBe(800);
    expect(load().CHILD_NICE).toBe(10);
    expect(() => load({ CHILD_OOM_ADJ: "1001" })).toThrow(/CHILD_OOM_ADJ/);
    expect(() => load({ CHILD_OOM_ADJ: "-100" })).toThrow(/CHILD_OOM_ADJ/);
    expect(() => load({ CHILD_NICE: "20" })).toThrow(/CHILD_NICE/);
  });

  it("logs at info in production and debug otherwise, unless told", () => {
    const production = { NODE_ENV: "production", DEV_AUTH_BYPASS: "false", GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "s" };
    expect(logLevel(load(production))).toBe("info");
    expect(logLevel(load())).toBe("debug");
    expect(logLevel(load({ LOG_LEVEL: "warn" }))).toBe("warn");
    expect(() => load({ LOG_LEVEL: "loud" })).toThrow(/LOG_LEVEL/);
    expect(load().LOG_SLOW_MS).toBe(1000);
  });
});
