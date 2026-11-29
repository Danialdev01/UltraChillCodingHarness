import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { ServerCodeIndexSettings } from "@ucch/protocol";
import { readServerCodeIndex } from "@ucch/protocol";
import { CbmClient, cbmEnv, cbmPaths, CodeIndexError, prepareCbmRoot, probeCodeIndex } from "./cbm-client.js";
import { cbmConfig, ensureConfig, memoryChanged } from "./setup.js";

/** A stand-in for codebase-memory-mcp: an MCP server in memory with the tools a test needs. */
function fakeCbm(setup: (server: McpServer) => void) {
  const servers: { server: McpServer; transport: InMemoryTransport }[] = [];
  return {
    servers,
    transport: () => {
      const server = new McpServer({ name: "codebase-memory-mcp", version: "0.12.1" });
      setup(server);
      const [client, side] = InMemoryTransport.createLinkedPair();
      void server.connect(side);
      servers.push({ server, transport: side });
      return client;
    },
  };
}

describe("CbmClient", () => {
  let root: string;
  let clock: number;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ucch-cbm-"));
    clock = 1_000_000;
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const client = (transport: () => InMemoryTransport, extra: Partial<ConstructorParameters<typeof CbmClient>[0]> = {}) =>
    new CbmClient({
      bin: "codebase-memory-mcp",
      paths: cbmPaths(root),
      allowedRoot: "/srv/workspaces",
      transport,
      runCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
      now: () => clock,
      ...extra,
    });

  it("starts on first use and answers a tool call as text", async () => {
    const cbm = fakeCbm((server) => {
      server.registerTool("search_graph", { inputSchema: { query: z.string(), project: z.string() } }, async ({ query, project }) => ({
        content: [{ type: "text", text: JSON.stringify({ query, project }) }],
      }));
    });
    const c = client(cbm.transport);
    expect(c.running).toBe(false);
    expect(await c.call("search_graph", { query: "getUser", project: "ucch_x" })).toEqual({
      text: '{"query":"getUser","project":"ucch_x"}',
      isError: false,
    });
    expect(c.running).toBe(true);
    // One session, reused.
    await c.call("search_graph", { query: "b", project: "p" });
    expect(cbm.servers).toHaveLength(1);
    await c.dispose();
  });

  it("passes a tool's own error through as isError", async () => {
    const cbm = fakeCbm((server) => {
      server.registerTool("index_status", { inputSchema: { project: z.string() } }, async () => ({
        content: [{ type: "text", text: '{"error":"project not found"}' }],
        isError: true,
      }));
    });
    const c = client(cbm.transport);
    expect(await c.call("index_status", { project: "nope" })).toEqual({ text: '{"error":"project not found"}', isError: true });
    await c.dispose();
  });

  it("gives up on a call after its deadline, retryably", async () => {
    const cbm = fakeCbm((server) => {
      server.registerTool("trace_path", { inputSchema: {} }, () => new Promise(() => {}));
    });
    const c = client(cbm.transport);
    const error = await c.call("trace_path", {}, { timeoutMs: 50 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CodeIndexError);
    expect((error as CodeIndexError).retryable).toBe(true);
    expect((error as CodeIndexError).message).toMatch(/took longer than/);
    await c.dispose();
  });

  it("honours an abort", async () => {
    const cbm = fakeCbm((server) => {
      server.registerTool("trace_path", { inputSchema: {} }, () => new Promise(() => {}));
    });
    const c = client(cbm.transport);
    const controller = new AbortController();
    const pending = c.call("trace_path", {}, { signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    const error = await pending.catch((e: unknown) => e);
    expect((error as CodeIndexError).message).toMatch(/cancelled/);
    expect((error as CodeIndexError).retryable).toBe(false);
    await c.dispose();
  });

  it("waits out a backoff after the process dies, doubling up to a minute", async () => {
    const logs: Record<string, unknown>[] = [];
    const cbm = fakeCbm((server) => {
      server.registerTool("ping", { inputSchema: {} }, async () => ({ content: [{ type: "text", text: "pong" }] }));
    });
    const c = client(cbm.transport, { log: (_m, details) => void logs.push(details ?? {}) });
    await c.call("ping", {});
    const kill = async () => {
      await cbm.servers.at(-1)!.transport.close();
      await new Promise((resolve) => setTimeout(resolve, 10));
    };
    await kill();
    expect(c.running).toBe(false);
    expect(logs.at(-1)).toMatchObject({ retryInMs: 1_000, crashes: 1 });
    const early = await c.call("ping", {}).catch((e: unknown) => e);
    expect((early as CodeIndexError).message).toMatch(/restarting/);
    expect((early as CodeIndexError).retryable).toBe(true);
    clock += 1_000;
    expect((await c.call("ping", {})).text).toBe("pong");
    await kill();
    expect(logs.at(-1)).toMatchObject({ retryInMs: 2_000, crashes: 2 });
    // Each restart dies at once, so the count keeps climbing: 4 s, 8 s, ... capped at 60 s.
    for (let i = 0; i < 8; i++) {
      clock += 60_000;
      await c.call("ping", {});
      await kill();
    }
    expect(logs.at(-1)!.retryInMs).toBe(60_000);
    // A process that stayed up a minute starts the count again.
    clock += 60_000;
    await c.call("ping", {});
    clock += 60_000;
    await kill();
    expect(logs.at(-1)).toMatchObject({ retryInMs: 1_000, crashes: 1 });
    await c.dispose();
  });

  it("refuses calls once disposed, and stops the daemon", async () => {
    const commands: string[][] = [];
    const cbm = fakeCbm((server) => {
      server.registerTool("ping", { inputSchema: {} }, async () => ({ content: [{ type: "text", text: "pong" }] }));
    });
    const c = client(cbm.transport, {
      runCommand: async (args) => {
        commands.push(args);
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    await c.call("ping", {});
    await c.dispose();
    expect(commands).toEqual([["daemon", "stop"]]);
    expect(await c.call("ping", {}).catch((e: unknown) => (e as Error).message)).toMatch(/shutting down/);
  });

  it("restarts the daemon on demand, without counting a crash", async () => {
    const commands: string[][] = [];
    const logs: string[] = [];
    const cbm = fakeCbm((server) => {
      server.registerTool("ping", { inputSchema: {} }, async () => ({ content: [{ type: "text", text: "pong" }] }));
    });
    const c = client(cbm.transport, {
      log: (message) => void logs.push(message),
      runCommand: async (args) => {
        commands.push(args);
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    await c.call("ping", {});
    await c.restart();
    expect(commands).toEqual([["daemon", "stop"]]);
    expect(logs).toEqual([]);
    expect((await c.call("ping", {})).text).toBe("pong");
    expect(cbm.servers).toHaveLength(2);
    await c.dispose();
  });
});

describe("CbmClient over stdio", () => {
  it("spawns the binary with the built environment alone, and survives its crash", async () => {
    const root = await mkdtemp(join(tmpdir(), "ucch-cbm-stdio-"));
    const previous = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "ghp_secret";
    try {
      const paths = cbmPaths(join(root, "code-index"));
      await prepareCbmRoot(paths);
      const bin = join(root, "codebase-memory-mcp");
      const script = join(import.meta.dirname, "fixtures", "fake-cbm.mjs");
      await writeFile(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)}\n`);
      await chmod(bin, 0o755);
      const logs: Record<string, unknown>[] = [];
      let clock = 0;
      const c = new CbmClient({
        bin,
        paths,
        allowedRoot: "/srv/workspaces",
        memBudgetMb: () => 1024,
        now: () => clock,
        log: (_m, details) => void logs.push(details ?? {}),
      });
      const env = JSON.parse((await c.call("env", {})).text) as Record<string, string>;
      expect(c.pid).toBeGreaterThan(0);
      expect(env.HOME).toBe(paths.home);
      expect(env.CBM_CACHE_DIR).toBe(paths.cache);
      expect(env.CBM_MEM_BUDGET_MB).toBe("1024");
      expect(env.PATH!.split(":")[0]).toBe(paths.shim);
      expect(env.GITHUB_TOKEN).toBeUndefined();
      expect(JSON.stringify(env)).not.toContain("ghp_secret");

      const crashed = await c.call("exit", {}).catch((e: unknown) => e);
      expect(crashed).toBeInstanceOf(CodeIndexError);
      expect((crashed as CodeIndexError).retryable).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(logs.at(-1)).toMatchObject({ retryInMs: 1_000 });
      clock += 1_000;
      expect(JSON.parse((await c.call("env", {})).text).HOME).toBe(paths.home);
      await c.dispose();
    } finally {
      if (previous === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = previous;
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);
});

describe("the environment every CBM process runs with", () => {
  it("is built from nothing: no credential or real home gets through", () => {
    const previous = { ...process.env };
    process.env.GITHUB_TOKEN = "ghp_secret";
    process.env.OPENROUTER_API_KEY = "sk-or-secret";
    try {
      const env = cbmEnv({ paths: cbmPaths("/data/code-index"), allowedRoot: "/data/workspaces", workers: 2, memBudgetMb: 2048 });
      expect(env).toEqual({
        HOME: "/data/code-index/home",
        XDG_CONFIG_HOME: "/data/code-index/home/.config",
        XDG_CACHE_HOME: "/data/code-index/home/.cache",
        PATH: "/data/code-index/bin:/usr/local/bin:/usr/bin:/bin",
        LANG: "C.UTF-8",
        TMPDIR: "/data/code-index/run",
        CBM_CACHE_DIR: "/data/code-index/cache",
        CBM_RUNTIME_DIR: "/data/code-index/run",
        CBM_ALLOWED_ROOT: "/data/workspaces",
        CBM_LOG_LEVEL: "warn",
        CBM_WORKERS: "2",
        CBM_MEM_BUDGET_MB: "2048",
      });
      expect(JSON.stringify(env)).not.toMatch(/secret/);
    } finally {
      process.env = previous;
    }
  });

  it("puts a curl first on PATH that fails every update check", async () => {
    const root = await mkdtemp(join(tmpdir(), "ucch-cbm-root-"));
    try {
      const paths = cbmPaths(join(root, "code-index"));
      await prepareCbmRoot(paths);
      for (const dir of [paths.root, paths.cache, paths.run, paths.home, paths.shim]) {
        expect((await stat(dir)).mode & 0o777).toBe(0o700);
      }
      const curl = join(paths.shim, "curl");
      expect(await readFile(curl, "utf8")).toMatch(/^#!\/bin\/sh\n[\s\S]*exit 7\n$/);
      expect((await stat(curl)).mode & 0o111).not.toBe(0);
      // Idempotent: a second start finds it all in place.
      await prepareCbmRoot(paths);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("probeCodeIndex", () => {
  it("reads the version, or says why it cannot", async () => {
    expect(await probeCodeIndex("cbm", {}, async () => ({ code: 0, stdout: "codebase-memory-mcp 0.12.1\n", stderr: "" }))).toEqual({
      ok: true,
      version: "0.12.1",
    });
    expect(await probeCodeIndex("cbm", {}, async () => ({ code: 1, stdout: "", stderr: "spawn cbm ENOENT" }))).toEqual({
      ok: false,
      reason: "cbm --version failed: spawn cbm ENOENT",
    });
    expect((await probeCodeIndex("cbm", {}, async () => ({ code: 0, stdout: "hello", stderr: "" }))).ok).toBe(false);
  });
});

describe("CBM's settings", () => {
  const settings: ServerCodeIndexSettings = { ...readServerCodeIndex({}), maxFiles: 5000 };

  it("switch off everything automatic and listening, and carry the file cap", () => {
    expect(cbmConfig(settings)).toEqual([
      ["auto_index", "false"],
      ["auto_watch", "false"],
      ["watcher_enabled", "false"],
      ["watch_non_git", "false"],
      ["ui_enabled", "false"],
      ["index_max_files", "5000"],
    ]);
  });

  it("are written one at a time with config set, and a failure is reported", async () => {
    const commands: string[][] = [];
    const logs: string[] = [];
    const ok = await ensureConfig(
      {
        command: async (args) => {
          commands.push(args);
          return args[2] === "ui_enabled" ? { code: 1, stdout: "", stderr: "error: unknown config key" } : { code: 0, stdout: "", stderr: "" };
        },
      },
      settings,
      (message) => void logs.push(message),
    );
    expect(ok).toBe(false);
    expect(commands.map((c) => c.slice(0, 3).join(" "))).toEqual([
      "config set auto_index",
      "config set auto_watch",
      "config set watcher_enabled",
      "config set watch_non_git",
      "config set ui_enabled",
      "config set index_max_files",
    ]);
    expect(logs).toEqual(["code index config set failed"]);
  });

  it("restart the daemon only for a new memory budget", () => {
    expect(memoryChanged({ ...settings, maxRssMb: 4096 }, settings)).toBe(true);
    expect(memoryChanged({ ...settings, maxFiles: 1000 }, settings)).toBe(false);
  });
});
