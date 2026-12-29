import { describe, expect, it } from "vitest";
import {
  FENCED_METHODS,
  MAIN_TO_NODE,
  NODE_METHODS,
  NodeFrame,
  isNodeMethod,
  nodeAuthMessage,
  parseNodeFrame,
  parseNodeParams,
  type NodeFrame as Frame,
} from "./node.js";

const metrics = { diskTotal: 100, diskFree: 50, memTotal: 8, memFree: 4, cpus: 4, load1: 0.5, runs: 0, inflight: 0, journalLag: {} };

const FRAMES: Frame[] = [
  { t: "hello", protocol: 1, version: "1.0.0", os: "linux", arch: "x64", hostname: "vps-1", capabilities: ["pty"] },
  { t: "challenge", nonce: "n".repeat(32) },
  { t: "auth", nodeId: "abc", sig: "c2ln" },
  { t: "ready", nodeId: "abc", name: "vps-1", placements: [{ workspaceId: "w", role: "primary", generation: 3 }], mainVersion: "1" },
  { t: "req", id: "1", method: "fs.list", params: { path: "p" }, generation: 2, deadlineMs: 1000 },
  { t: "res", id: "1", ok: true, result: { entries: [] } },
  { t: "res", id: "2", ok: false, error: { code: "EJAIL", message: "outside" } },
  { t: "stream", id: "1", seq: 0, ch: "out", chunk: "aGk=", end: true },
  { t: "credit", id: "1", ch: "out", bytes: 1024 },
  { t: "cancel", id: "1" },
  { t: "heartbeat", at: 1, metrics },
  { t: "probe", seq: 1 },
  { t: "probe_ack", seq: 1 },
  { t: "event", kind: "proc.exit", payload: { runId: "r", code: 0 } },
];

describe("node frames", () => {
  it("round-trips every frame kind through JSON", () => {
    for (const frame of FRAMES) {
      expect(parseNodeFrame(JSON.stringify(frame))).toEqual(NodeFrame.parse(frame));
    }
  });

  it("rejects garbage, unknown kinds and bad fields", () => {
    expect(parseNodeFrame("not json")).toBeNull();
    expect(parseNodeFrame(JSON.stringify({ t: "nope" }))).toBeNull();
    expect(parseNodeFrame(JSON.stringify({ t: "challenge", nonce: "short" }))).toBeNull();
    expect(parseNodeFrame(JSON.stringify({ t: "res", id: "1", ok: false, error: { code: "EWHAT", message: "" } }))).toBeNull();
    expect(parseNodeFrame(Buffer.from(JSON.stringify(FRAMES[1])))).not.toBeNull();
  });

  it("signs a message bound to the node and the nonce", () => {
    const a = new TextDecoder().decode(nodeAuthMessage("nonce", "node-1"));
    expect(a).toContain("ucch-node-v1");
    expect(a).not.toEqual(new TextDecoder().decode(nodeAuthMessage("nonce", "node-2")));
  });
});

describe("node methods", () => {
  it("knows only registered methods", () => {
    expect(isNodeMethod("fs.read")).toBe(true);
    expect(isNodeMethod("toString")).toBe(false);
    expect(isNodeMethod("shell.exec")).toBe(false);
  });

  it("validates params and names the method on failure", () => {
    expect(parseNodeParams("fs.list", { path: "a/b" })).toEqual({ path: "a/b" });
    expect(() => parseNodeParams("fs.list", { path: "" })).toThrow(/fs.list/);
    expect(() => parseNodeParams("fs.read", { path: "a\0b" })).toThrow(/NUL/);
    expect(() => parseNodeParams("proc.spawn", { argv: [], cwd: "p", env: {}, runId: "r" })).toThrow(/proc.spawn/);
  });

  it("keeps node → main methods out of the main → node set, and fences writes", () => {
    expect(MAIN_TO_NODE.has("bridge.connect")).toBe(false);
    expect(MAIN_TO_NODE.has("creds.writeback")).toBe(false);
    expect(MAIN_TO_NODE.has("fs.write")).toBe(true);
    for (const m of FENCED_METHODS) expect(m in NODE_METHODS).toBe(true);
    expect(FENCED_METHODS.has("fs.read")).toBe(false);
  });
});
