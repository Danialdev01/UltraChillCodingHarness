import { describe, expect, it } from "vitest";
import { NODE_PROTOCOL, NODE_RELEASE, NodeDoctorReport, type NodeStatusFile } from "@ucch/protocol";
import { commandOf, waitForNode } from "./cli.js";
import { printReport, runDoctor, type DoctorProbes } from "./doctor.js";
import { currentStatus } from "./status.js";

const NOW = Date.parse("2026-12-29T12:00:00Z");
const GB = 1024 ** 3;

function file(patch: Partial<NodeStatusFile> = {}): NodeStatusFile {
  const at = new Date(NOW - 5_000).toISOString();
  return { v: 1, state: "connected", since: at, updatedAt: at, name: "vps-1", nodeId: "n1", mainUrl: "https://main.example", version: NODE_RELEASE, protocol: NODE_PROTOCOL, latencyMs: 12, lastError: null, runs: 0, maxRuns: 4, approval: null, ...patch };
}

const failing = (message: string, code?: string) => async () => {
  throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(message), code ? { code } : {}) });
};

async function doctor(probes: Partial<DoctorProbes> = {}, config: { mainUrl?: string; kind?: "server" | "personal" } = {}) {
  const report = await runDoctor(
    { mainUrl: "https://main.example", diskReserveBytes: 5 * GB, kind: "server", ...config },
    {
      lookup: async () => ["192.0.2.1"],
      tls: async () => ({ error: null, validTo: "Mar 29 12:00:00 2027 GMT" }),
      release: async () => ({ status: 200, date: new Date(NOW).toUTCString(), body: { release: NODE_RELEASE, protocol: NODE_PROTOCOL } }),
      websocket: async () => {},
      disk: async () => ({ free: 50 * GB, total: 100 * GB }),
      status: async () => file(),
      now: () => NOW,
      ...probes,
    },
  );
  NodeDoctorReport.parse(report);
  const of = (id: string) => report.checks.find((c) => c.id === id)!;
  const failed = report.checks.filter((c) => c.status === "fail").map((c) => c.id);
  return { report, of, failed };
}

describe("doctor", () => {
  it("finds nothing wrong with a healthy server", async () => {
    const { report, failed } = await doctor();
    expect(failed).toEqual([]);
    expect(report.checks.every((c) => c.status === "ok")).toBe(true);
    expect(printReport(report)).toContain("Nothing is in the way.");
  });

  it("names DNS when the name cannot be looked up, and skips what needs it", async () => {
    const { report, of, failed } = await doctor({ lookup: failing("getaddrinfo ENOTFOUND main.example", "ENOTFOUND"), status: async () => file({ state: "connecting", latencyMs: null }) });
    expect(failed).toEqual(["dns", "link"]);
    for (const id of ["tls", "main", "clock", "websocket", "version"]) expect(of(id).status).toBe("skip");
    expect(of("disk").status).toBe("ok");
    expect(printReport(report)).toContain("Fix first: DNS.");
  });

  it("tells a bad certificate from no connection", async () => {
    const expired = await doctor({ tls: async () => ({ error: "CERT_HAS_EXPIRED", validTo: "Dec 1 00:00:00 2026 GMT" }) });
    expect(expired.failed).toEqual(["tls"]);
    expect(expired.of("tls").fix).toContain("Renew");
    const closed = await doctor({ tls: failing("connect ECONNREFUSED 192.0.2.1:443", "ECONNREFUSED") });
    expect(closed.of("tls").detail).toContain("ECONNREFUSED");
    expect((await doctor({ tls: async () => ({ error: null, validTo: "Dec 31 12:00:00 2026 GMT" }) })).of("tls")).toMatchObject({ status: "warn", detail: expect.stringContaining("2 days") });
    expect((await doctor({}, { mainUrl: "http://192.168.1.5:3000" })).of("tls").status).toBe("warn");
  });

  it("tells a main that is down from one behind a sign-in page", async () => {
    expect((await doctor({ release: async () => ({ status: 502, date: null, body: null }) })).of("main")).toMatchObject({ status: "fail", fix: expect.stringContaining("main's log") });
    expect((await doctor({ release: async () => ({ status: 302, date: null, body: null }) })).of("main").fix).toContain("sign-in page");
    expect((await doctor({ release: failing("socket hang up") })).failed).toEqual(["main"]);
  });

  it("measures the clock against main's", async () => {
    const at = (s: number) => ({ release: async () => ({ status: 200, date: new Date(NOW - s * 1000).toUTCString(), body: { release: NODE_RELEASE, protocol: NODE_PROTOCOL } }) });
    expect((await doctor(at(3))).of("clock").status).toBe("ok");
    expect((await doctor(at(60))).of("clock")).toMatchObject({ status: "warn", detail: "this clock is 60 s ahead of main's" });
    expect((await doctor(at(-900))).of("clock")).toMatchObject({ status: "fail", detail: "this clock is 900 s behind main's" });
  });

  it("names a proxy that does not pass WebSockets", async () => {
    const { failed, of } = await doctor({ websocket: async () => Promise.reject(new Error("HTTP 400")) });
    expect(failed).toEqual(["websocket"]);
    expect(of("websocket").detail).toContain("HTTP 400");
  });

  it("compares versions, and does without them on an older main", async () => {
    const says = (body: unknown, status = 200) => ({ release: async () => ({ status, date: null, body }) });
    expect((await doctor(says({ release: "9.9.9", protocol: NODE_PROTOCOL }))).of("version").status).toBe("warn");
    expect((await doctor(says({ release: "9.9.9", protocol: NODE_PROTOCOL + 1 }))).of("version")).toMatchObject({ status: "fail", fix: "Run `ucch-node update`." });
    expect((await doctor(says({ error: "not found" }, 404))).of("version").status).toBe("skip");
  });

  it("looks at the disk the way placement does", async () => {
    expect((await doctor({ disk: async () => ({ free: 4 * GB, total: 100 * GB }) })).failed).toEqual(["disk"]);
    expect((await doctor({ disk: async () => ({ free: 8 * GB, total: 100 * GB }) })).of("disk").status).toBe("warn");
    expect((await doctor({ disk: async () => null })).failed).toEqual(["disk"]);
  });

  it("says what the node itself is doing", async () => {
    const link = async (s: NodeStatusFile | null, kind: "server" | "personal" = "server") => (await doctor({ status: async () => s }, { kind })).of("link");
    expect(await link(null)).toMatchObject({ status: "fail" });
    expect(await link(null, "personal")).toMatchObject({ status: "skip" });
    expect(await link(file({ updatedAt: new Date(NOW - 120_000).toISOString() }))).toMatchObject({ status: "fail", detail: expect.stringContaining("not running") });
    expect(await link(file({ state: "refused" }))).toMatchObject({ status: "fail", detail: expect.stringContaining("disabled") });
    expect(await link(file({ state: "waiting_approval", approval: { code: "ABCD-EFGH", url: "https://main.example/pair?device=ABCD-EFGH", expiresAt: "" } }))).toMatchObject({ status: "warn", detail: expect.stringContaining("ABCD-EFGH") });
  });
});

describe("the commands", () => {
  it("run instead of the node only when they are asked for", () => {
    expect(commandOf([], {})).toBeNull();
    expect(commandOf(["status", "--json"], {})).toEqual({ command: "status", json: true });
    expect(commandOf([], { UCCH_NODE_COMMAND: "doctor --json" })).toEqual({ command: "doctor", json: true });
    expect(() => commandOf(["statsu"], {})).toThrow(/unknown command/);
  });

  it("a node that stopped writing is stopped, one that was refused for good stays so", () => {
    const old = new Date(NOW - 3_600_000).toISOString();
    expect(currentStatus(file({ updatedAt: old }), NOW)).toMatchObject({ state: "stopped", since: old, latencyMs: null });
    expect(currentStatus(file({ state: "revoked", updatedAt: old }), NOW).state).toBe("revoked");
  });

  it("wait shows each code once, ignores what was written before it, and gives up on a node that says nothing", async () => {
    let now = NOW;
    const at = (patch: Partial<NodeStatusFile>) => file({ updatedAt: new Date(now).toISOString(), ...patch });
    const approval = (code: string) => ({ state: "waiting_approval" as const, approval: { code, url: `https://main.example/pair?device=${code}`, expiresAt: "" } });
    // Refused before the restart; then two codes, the first of which expired; then in.
    const steps = [() => file({ state: "denied" }), () => at(approval("AAAA-AAAA")), () => at(approval("AAAA-AAAA")), () => at(approval("BBBB-BBBB")), () => at({})];
    const said: string[] = [];
    const wait = (read: () => NodeStatusFile | null) => waitForNode({ read: async () => read(), say: (t) => said.push(t), sleep: async (ms) => void (now += ms), now: () => now });
    expect(await wait(() => steps.shift()!())).toBe(0);
    expect(said.filter((s) => s.includes("Code"))).toHaveLength(2);
    expect(said.at(-1)).toContain("Connected");
    expect(await wait(() => null)).toBe(1);
    expect(said.at(-1)).toContain("two minutes");
  });
});
