import { lookup } from "node:dns/promises";
import { statfs } from "node:fs/promises";
import { isIP } from "node:net";
import { arch, release, type } from "node:os";
import { connect as tlsConnect } from "node:tls";
import WebSocket from "ws";
import { NODE_PROTOCOL, NODE_RELEASE, NodeReleaseInfo, type NodeCheck, type NodeDoctorReport, type NodeStatusFile } from "@ucch/protocol";
import { nodeSocketUrl, type NodeConfig } from "./config.js";
import { currentStatus, readStatus, statusPath } from "./status.js";

/**
 * `ucch-node doctor` (plan17 Phase 4), and the same checks for a computer in
 * UCCH Native: each step between this machine and main on its own, so the
 * first one that fails is the one to fix. A check that needs a failed one is
 * skipped, not failed. The report names no project, folder or person.
 */

export interface DoctorProbes {
  lookup(host: string): Promise<string[]>;
  /** Null error: the certificate is good. Throws when nothing answers. */
  tls(host: string, port: number): Promise<{ error: string | null; validTo: string | null }>;
  release(): Promise<{ status: number; date: string | null; body: unknown }>;
  websocket(url: string): Promise<void>;
  disk(): Promise<{ free: number; total: number } | null>;
  status(): Promise<NodeStatusFile | null>;
  now(): number;
}

const TIMEOUT_MS = 10_000;

export function realProbes(config: NodeConfig): DoctorProbes {
  return {
    lookup: async (host) => (await lookup(host, { all: true })).map((a) => a.address),
    tls: (host, port) =>
      new Promise((resolve, reject) => {
        const socket = tlsConnect({ host, port, ...(isIP(host) ? {} : { servername: host }), rejectUnauthorized: false, timeout: TIMEOUT_MS }, () => {
          const error = socket.authorizationError as Error | string | null | undefined;
          const validTo = socket.getPeerCertificate()?.valid_to ?? null;
          socket.destroy();
          resolve({ error: error ? String((error as { code?: string }).code ?? error) : null, validTo });
        });
        socket.on("timeout", () => socket.destroy(new Error("no answer within 10 s")));
        socket.on("error", reject);
      }),
    release: async () => {
      const res = await fetch(`${config.mainUrl}/api/nodes/release`, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "manual" });
      return { status: res.status, date: res.headers.get("date"), body: await res.json().catch(() => null) };
    },
    websocket: (url) =>
      new Promise((resolve, reject) => {
        const socket = new WebSocket(url, { handshakeTimeout: TIMEOUT_MS });
        socket.on("open", () => {
          socket.close();
          resolve();
        });
        socket.on("unexpected-response", (_req, res) => {
          socket.terminate();
          reject(new Error(`HTTP ${res.statusCode}`));
        });
        socket.on("error", reject);
      }),
    disk: async () => {
      const fs = await statfs(config.dataDir).catch(() => null);
      return fs ? { free: Number(fs.bavail) * Number(fs.bsize), total: Number(fs.blocks) * Number(fs.bsize) } : null;
    },
    status: () => readStatus(statusPath(config)),
    now: Date.now,
  };
}

/** The useful part of a Node network error: `fetch failed` hides it in `cause`. */
function reason(error: unknown): string {
  const e = error as Error & { code?: string; cause?: Error & { code?: string } };
  const inner = e.cause ?? e;
  return inner.code && !inner.message.includes(inner.code) ? `${inner.message} (${inner.code})` : inner.message || inner.code || String(error);
}

const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

const CERTIFICATE: Record<string, string> = {
  CERT_HAS_EXPIRED: "main's certificate has expired. Renew it on main.",
  CERT_NOT_YET_VALID: "main's certificate is not valid yet. Check this machine's clock.",
  DEPTH_ZERO_SELF_SIGNED_CERT: "main uses a certificate it signed itself. Give main a certificate from a public authority.",
  SELF_SIGNED_CERT_IN_CHAIN: "Something on the way signs its own certificates, such as a company proxy.",
  ERR_TLS_CERT_ALTNAME_INVALID: "The certificate is for another name. Check main's address and its proxy.",
};

/** Set by `ucch-node`, which looks at Docker before it runs this inside the container. */
export function dockerCheck(env: NodeJS.ProcessEnv): NodeCheck[] {
  const version = env.UCCH_DOCTOR_DOCKER;
  return version ? [{ id: "docker", status: "ok", detail: `Docker ${version.slice(0, 40)} is running` }] : [];
}

export async function runDoctor(config: Pick<NodeConfig, "mainUrl" | "diskReserveBytes" | "kind">, probes: DoctorProbes, before: NodeCheck[] = []): Promise<NodeDoctorReport> {
  const checks: NodeCheck[] = [...before];
  const add = (id: NodeCheck["id"], status: NodeCheck["status"], detail: string, fix?: string) => checks.push({ id, status, detail, ...(fix ? { fix } : {}) });
  const url = new URL(config.mainUrl);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const secure = url.protocol === "https:";
  const personal = config.kind === "personal";
  /** The check that stops the ones after it, by name. */
  let stop: string | null = null;

  if (isIP(host)) add("dns", "ok", `main's address is a number (${host}); no name to look up`);
  else {
    try {
      const found = await probes.lookup(host);
      if (!found.length) throw new Error("no address");
      add("dns", "ok", `${host} is ${found.slice(0, 3).join(", ")}`);
    } catch (error) {
      stop = "DNS";
      add("dns", "fail", `${host} could not be looked up: ${reason(error)}`, "Check this machine's DNS servers and main's address.");
    }
  }

  if (stop) add("tls", "skip", `needs ${stop}`);
  else if (!secure) add("tls", "warn", "main is on plain http: anyone on this network can read what passes", "Give main an https:// address.");
  else {
    try {
      const { error, validTo } = await probes.tls(host, Number(url.port) || 443);
      const days = validTo ? Math.floor((Date.parse(validTo) - probes.now()) / 86_400_000) : null;
      if (error) {
        stop = "TLS";
        add("tls", "fail", `main's certificate is refused: ${error}`, CERTIFICATE[error] ?? "Check main's certificate and any proxy on the way.");
      } else if (days !== null && days < 7) add("tls", "warn", `main's certificate ends in ${Math.max(0, days)} days`, "Check that main renews it.");
      else add("tls", "ok", days === null ? "main's certificate is good" : `main's certificate is good for ${days} days`);
    } catch (error) {
      stop = "TLS";
      add("tls", "fail", `no secure connection to main: ${reason(error)}`, "Check that main is running and that a firewall lets this machine out to port 443.");
    }
  }

  let answer: Awaited<ReturnType<DoctorProbes["release"]>> | null = null;
  if (stop) add("main", "skip", `needs ${stop}`);
  else {
    try {
      const asked = probes.now();
      answer = await probes.release();
      const took = probes.now() - asked;
      if (answer.status === 200 || answer.status === 404) add("main", "ok", `main answered in ${took} ms`);
      else {
        stop = "main";
        add("main", "fail", `main answered ${answer.status}`, answer.status >= 500 ? "Main or its proxy has a problem: look at main's log." : "Something other than UCCH may be at this address, or a sign-in page is in front of it.");
      }
    } catch (error) {
      stop = "main";
      add("main", "fail", `main did not answer: ${reason(error)}`, "Check that main is running and its address is right.");
    }
  }

  const theirs = answer?.date ? Date.parse(answer.date) : NaN;
  if (Number.isNaN(theirs)) add("clock", "skip", stop ? `needs ${stop}` : "main did not send its time");
  else {
    const off = Math.round((probes.now() - theirs) / 1000);
    const said = `this clock is ${Math.abs(off)} s ${off < 0 ? "behind" : "ahead of"} main's`;
    if (Math.abs(off) > 300) add("clock", "fail", said, "Turn on automatic time (NTP). Sign-ins and certificates depend on it.");
    else if (Math.abs(off) > 30) add("clock", "warn", said, "Turn on automatic time (NTP).");
    else add("clock", "ok", "this clock agrees with main's");
  }

  if (stop) add("websocket", "skip", `needs ${stop}`);
  else {
    try {
      await probes.websocket(nodeSocketUrl(config.mainUrl));
      add("websocket", "ok", "a WebSocket to main opens");
    } catch (error) {
      add("websocket", "fail", `a WebSocket to main does not open: ${reason(error)}`, "The proxy in front of main must pass WebSocket upgrades for /api/nodes/ws.");
    }
  }

  const main = NodeReleaseInfo.safeParse(answer?.body);
  if (stop) add("version", "skip", `needs ${stop}`);
  else if (!main.success) add("version", "skip", "main does not say its version");
  else if (main.data.protocol !== NODE_PROTOCOL) {
    const older = main.data.protocol > NODE_PROTOCOL;
    add("version", "fail", `main and this ${personal ? "app" : "server"} speak different protocols (${main.data.protocol} and ${NODE_PROTOCOL})`, older ? (personal ? "Update UCCH on this computer." : "Run `ucch-node update`.") : "Update main.");
  } else if (main.data.release !== NODE_RELEASE && !personal) add("version", "warn", `this server has ${NODE_RELEASE}, main hands out ${main.data.release}`, "Run `ucch-node update`.");
  else add("version", "ok", `release ${NODE_RELEASE}`);

  const disk = await probes.disk();
  if (!disk) add("disk", "fail", "the data folder cannot be read", personal ? "Restart UCCH." : "Check the ucch-node-data volume.");
  else if (disk.free <= config.diskReserveBytes) add("disk", "fail", `${gb(disk.free)} free of ${gb(disk.total)}, under the ${gb(config.diskReserveBytes)} kept free`, "Free some space: no new work is placed here until then.");
  else if (disk.free <= config.diskReserveBytes * 2) add("disk", "warn", `${gb(disk.free)} free of ${gb(disk.total)}`, "Free some space soon.");
  else add("disk", "ok", `${gb(disk.free)} free of ${gb(disk.total)}`);

  const file = await probes.status();
  const status = file && currentStatus(file, probes.now());
  const last = status?.lastError ? `; last problem: ${status.lastError.message}` : "";
  const start = personal ? "Restart UCCH." : "Run `ucch-node up`, then `ucch-node logs`.";
  if (!status) add("link", personal ? "skip" : "fail", personal ? "this computer is not linked, or has not connected yet" : "the node has never run here", personal ? undefined : start);
  else if (status.state === "connected") add("link", "ok", `connected to main as “${status.name}”${status.latencyMs === null ? "" : `, ${status.latencyMs} ms away`}`);
  else if (status.state === "waiting_approval") add("link", "warn", `waiting for a server admin to approve the code ${status.approval?.code ?? ""}`.trim(), status.approval ? `Open ${status.approval.url}` : undefined);
  else if (status.state === "stopped") add("link", "fail", `not running since ${status.since}${last}`, start);
  else if (status.state === "refused") add("link", "fail", "main refuses this server: it is disabled", "Turn it on again in Admin → Servers.");
  else if (status.state === "revoked") add("link", "fail", "main removed this machine", personal ? "Sign in again in UCCH." : "Run `ucch-node restart` to ask to join again.");
  else if (status.state === "denied") add("link", "fail", "a server admin turned this server down", "Run `ucch-node restart` to ask again.");
  else add("link", "fail", `not connected (${status.state}) since ${status.since}${last}`, stop ? `Fix ${stop} first.` : personal ? "Restart UCCH." : "Run `ucch-node logs`.");

  return { v: 1, at: new Date(probes.now()).toISOString(), version: NODE_RELEASE, system: `${type()} ${release()} ${arch()}`, checks };
}

const MARK: Record<NodeCheck["status"], string> = { ok: "ok  ", warn: "warn", fail: "FAIL", skip: "-   " };
const TITLE: Record<NodeCheck["id"], string> = { docker: "Docker", dns: "DNS", tls: "TLS", main: "Main", clock: "Clock", websocket: "WebSocket", version: "Version", disk: "Disk", link: "Link" };

export function printReport(report: NodeDoctorReport): string {
  const lines = report.checks.flatMap((c) => [`${MARK[c.status]}  ${TITLE[c.id].padEnd(10)} ${c.detail}`, ...(c.fix && c.status !== "ok" ? [`      ${" ".repeat(10)} → ${c.fix}`] : [])]);
  const failed = report.checks.filter((c) => c.status === "fail");
  return [...lines, "", failed.length ? `Fix first: ${TITLE[failed[0]!.id]}.` : "Nothing is in the way."].join("\n");
}
