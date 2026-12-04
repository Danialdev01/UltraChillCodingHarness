import { describe, expect, it } from "vitest";
import { LinkChannel, NodeCallError, asFsError, collect, memoryTransportPair, toWireError, type Handlers } from "./channel.js";

function pair(handlers: Handlers, options: Partial<ConstructorParameters<typeof LinkChannel>[1]> = {}) {
  const [a, b] = memoryTransportPair();
  const main = new LinkChannel(a, { defaultDeadlineMs: 2000 });
  const node = new LinkChannel(b, { handlers, ...options });
  return { main, node };
}

describe("LinkChannel calls", () => {
  it("answers a call with its handler's result", async () => {
    const { main } = pair({ "fs.list": async (p) => ({ entries: [{ name: p.path, type: "file", size: 1, mtimeMs: 0 }] }) });
    await expect(main.call("fs.list", { path: "a" })).resolves.toEqual({ entries: [{ name: "a", type: "file", size: 1, mtimeMs: 0 }] });
  });

  it("refuses methods it does not serve, and bad params", async () => {
    const { main } = pair({ "fs.list": async () => ({ entries: [] }) }, { serves: new Set(["fs.list"]) });
    await expect(main.call("fs.stat", { path: "a" })).rejects.toMatchObject({ code: "EUNSUPPORTED" });
    await expect(main.call("fs.list", { path: "" } as never)).rejects.toMatchObject({ code: "EINVAL" });
  });

  it("carries fs error codes across", async () => {
    const { main } = pair({
      "fs.stat": async () => {
        throw Object.assign(new Error("nope"), { code: "ENOENT" });
      },
    });
    const e = await main.call("fs.stat", { path: "x" }).catch((x) => x);
    expect(e).toBeInstanceOf(NodeCallError);
    expect(e.code).toBe("ENOENT");
    expect((asFsError(e) as { code?: string }).code).toBe("ENOENT");
  });

  it("checks the generation fence on write methods only", async () => {
    const seen: (number | undefined)[] = [];
    const { main } = pair(
      { "fs.mkdir": async () => ({}), "fs.list": async () => ({ entries: [] }) },
      {
        checkFence: (_m, _p, g) => {
          seen.push(g);
          if ((g ?? 0) < 5) throw new NodeCallError("ESTALE_GENERATION", "old");
        },
      },
    );
    await expect(main.call("fs.mkdir", { path: "a" }, { generation: 4 })).rejects.toMatchObject({ code: "ESTALE_GENERATION" });
    await expect(main.call("fs.mkdir", { path: "a" }, { generation: 5 })).resolves.toEqual({});
    await main.call("fs.list", { path: "a" });
    expect(seen).toEqual([4, 5]);
  });
});

describe("LinkChannel streams", () => {
  it("streams output larger than the window, in order", async () => {
    const big = Buffer.alloc(3 * 1024 * 1024 + 17, 7);
    big.writeUInt32BE(0xdeadbeef, big.length - 4);
    const { main } = pair({
      "fs.read": async (_p, ctx) => {
        await ctx.out.write(big);
        return { size: big.length };
      },
    });
    const call = main.open("fs.read", { path: "f" });
    const body = await collect(call.out);
    await expect(call.result).resolves.toEqual({ size: big.length });
    expect(body.equals(big)).toBe(true);
  });

  it("uploads through the input stream with back-pressure", async () => {
    let received = 0;
    const { main } = pair(
      {
        "fs.write": async (_p, ctx) => {
          for await (const chunk of ctx.input) received += chunk.length;
          return { size: received };
        },
      },
      { window: 64 * 1024 },
    );
    const call = main.open("fs.write", { path: "f" });
    for (let i = 0; i < 20; i++) await call.input.write(Buffer.alloc(32 * 1024));
    call.input.end();
    await expect(call.result).resolves.toEqual({ size: 20 * 32 * 1024 });
  });

  it("keeps stdout and stderr apart", async () => {
    const { main } = pair({
      "git.exec": async (_p, ctx) => {
        await ctx.out.write("o1");
        await ctx.err.write("e1");
        await ctx.out.write("o2");
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const call = main.open("git.exec", { cwd: "p", args: ["status"] });
    const [out, err] = await Promise.all([collect(call.out), collect(call.err)]);
    expect(out.toString()).toBe("o1o2");
    expect(err.toString()).toBe("e1");
  });
});

describe("LinkChannel failure", () => {
  it("times out, and the handler sees the cancel", async () => {
    let aborted = false;
    const { main } = pair({
      "fs.du": (_p, ctx) =>
        new Promise((_r, reject) =>
          ctx.signal.addEventListener("abort", () => {
            aborted = true;
            reject(ctx.signal.reason);
          }),
        ),
    });
    await expect(main.call("fs.du", { path: "a" }, { deadlineMs: 30 })).rejects.toMatchObject({ code: "ETIMEOUT" });
    await new Promise((r) => setTimeout(r, 10));
    expect(aborted).toBe(true);
  });

  it("cancels on an abort signal", async () => {
    const { main } = pair({ "fs.du": () => new Promise(() => {}) });
    const ac = new AbortController();
    const p = main.call("fs.du", { path: "a" }, { signal: ac.signal });
    ac.abort();
    await expect(p).rejects.toMatchObject({ code: "ECANCELLED" });
  });

  it("rejects every pending call when the link closes, and refuses new ones", async () => {
    const { main, node } = pair({ "fs.du": () => new Promise(() => {}) });
    const calls = [main.call("fs.du", { path: "a" }), main.call("fs.du", { path: "b" })];
    await new Promise((r) => setTimeout(r, 5));
    node.close(1006, "gone");
    for (const c of calls) await expect(c).rejects.toMatchObject({ code: "ENODE_DOWN" });
    await expect(main.call("fs.du", { path: "c" })).rejects.toMatchObject({ code: "ENODE_DOWN" });
    expect(main.isOpen).toBe(false);
  });

  it("refuses work beyond its concurrency limit", async () => {
    const { main } = pair({ "fs.du": () => new Promise(() => {}) }, { maxConcurrent: 1 });
    void main.call("fs.du", { path: "a" }).catch(() => {});
    await new Promise((r) => setTimeout(r, 5));
    await expect(main.call("fs.du", { path: "b" })).rejects.toMatchObject({ code: "EBUSY" });
  });

  it("maps disk-full and permission errors", () => {
    expect(toWireError(Object.assign(new Error("x"), { code: "ENOSPC" }), "EINTERNAL").code).toBe("EFULL");
    expect(toWireError(Object.assign(new Error("x"), { code: "EPERM" }), "EINTERNAL").code).toBe("EACCES");
    expect(toWireError(new Error("x"), "EINTERNAL").code).toBe("EINTERNAL");
  });
});

describe("events and heartbeats", () => {
  it("delivers both to the other end", async () => {
    const events: unknown[] = [];
    const beats: number[] = [];
    const [a, b] = memoryTransportPair();
    new LinkChannel(a, { onEvent: (k, p) => events.push([k, p]), onHeartbeat: (m) => beats.push(m.diskFree) });
    const node = new LinkChannel(b);
    node.event("proc.exit", { code: 0 });
    node.heartbeat({ diskTotal: 1, diskFree: 9, memTotal: 1, memFree: 1, cpus: 1, load1: 0, runs: 0, inflight: 0, journalLag: {} });
    await new Promise((r) => setTimeout(r, 5));
    expect(events).toEqual([["proc.exit", { code: 0 }]]);
    expect(beats).toEqual([9]);
  });
});
