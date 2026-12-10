import { hostname } from "node:os";
import { projectIdOfPath } from "@ucch/workspace-fs";
import type { DockerContainer, DockerContainerAction, DockerContainerSource } from "@ucch/protocol";
import { parseUpstream, upstreamCall, type Upstream } from "./gateway.js";
import { COMPOSE_PROJECT_LABEL, COMPOSE_WORKDIR_LABEL, isLocked, LABEL, volumesOf, type LockedSet } from "./policy.js";
import { DOCKER_TOKEN_HEADER, mintDockerToken } from "./token.js";

/**
 * The server's view of the host's containers, read and controlled through
 * the Docker gateway with an admin token (documentation/architecture.md,
 * "Docker gateway"). Lists are cached for a few seconds: every open usage
 * page and session sidebar polls, and `stats` costs about a second a
 * container.
 */

interface Summary {
  Id: string;
  Names?: string[];
  Image?: string;
  State?: string;
  Status?: string;
  Created?: number;
  Labels?: Record<string, string> | null;
  Ports?: { IP?: string; PrivatePort?: number; PublicPort?: number; Type?: string }[];
  Mounts?: { Type?: string; Name?: string }[];
}

interface Inspect {
  Id: string;
  State?: { StartedAt?: string; Running?: boolean };
  Config?: { Labels?: Record<string, string> | null; Tty?: boolean };
  Mounts?: { Type?: string; Name?: string; Destination?: string }[];
}

interface Stats {
  cpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number; online_cpus?: number };
  precpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number };
  memory_stats?: { usage?: number; limit?: number; stats?: Record<string, number> };
}

export interface DockerListResult {
  connected: boolean;
  reason?: string;
  containers: DockerContainer[];
}

export class DockerActionError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** CPU percent of one core, as `docker stats` shows it. */
export function cpuPercentOf(stats: Stats): number | null {
  const now = stats.cpu_stats;
  const before = stats.precpu_stats;
  const cpu = (now?.cpu_usage?.total_usage ?? 0) - (before?.cpu_usage?.total_usage ?? 0);
  const system = (now?.system_cpu_usage ?? 0) - (before?.system_cpu_usage ?? 0);
  if (!now?.system_cpu_usage || !before?.system_cpu_usage || system <= 0 || cpu < 0) return null;
  return Math.round((cpu / system) * (now.online_cpus || 1) * 1000) / 10;
}

/** Memory in use less reclaimable page cache, as `docker stats` shows it. */
export function memoryOf(stats: Stats): { used: number | null; limit: number | null } {
  const mem = stats.memory_stats;
  if (!mem?.usage) return { used: null, limit: mem?.limit ?? null };
  const cache = mem.stats?.inactive_file ?? mem.stats?.total_inactive_file ?? 0;
  return { used: Math.max(0, mem.usage - cache), limit: mem.limit ?? null };
}

/** `docker logs` output without its 8-byte stream headers (absent when the container has a TTY). */
export function demuxLogs(buf: Buffer): string {
  const out: Buffer[] = [];
  let at = 0;
  while (at + 8 <= buf.length) {
    const stream = buf[at]!;
    if (stream > 2 || buf[at + 1] !== 0 || buf[at + 2] !== 0 || buf[at + 3] !== 0) return buf.toString("utf8");
    const size = buf.readUInt32BE(at + 4);
    out.push(buf.subarray(at + 8, at + 8 + size));
    at += 8 + size;
  }
  if (at === 0 && buf.length > 0) return buf.toString("utf8");
  return Buffer.concat(out).toString("utf8");
}

function portsOf(ports: Summary["Ports"]): string[] {
  const seen = new Set<string>();
  for (const p of ports ?? []) {
    if (!p.PrivatePort) continue;
    seen.add(p.PublicPort ? `${p.IP && p.IP !== "::" ? p.IP : "0.0.0.0"}:${p.PublicPort}->${p.PrivatePort}/${p.Type ?? "tcp"}` : `${p.PrivatePort}/${p.Type ?? "tcp"}`);
  }
  return [...seen];
}

/** Who made a container, from its labels. */
export function attribute(
  labels: Record<string, string>,
  locked: boolean,
  workspaceRoot: string,
): { source: DockerContainerSource; projectId: string | null; threadId: string | null; userId: string | null } {
  if (locked) return { source: "ucch", projectId: null, threadId: null, userId: null };
  const projectId = labels[LABEL.project] ?? null;
  if (projectId) {
    const threadId = labels[LABEL.thread] ?? null;
    return { source: threadId ? "session" : "project", projectId, threadId, userId: labels[LABEL.user] ?? null };
  }
  // Made before the gateway, or by compose from a project's folder: its working directory says whose.
  const dir = labels[COMPOSE_WORKDIR_LABEL];
  const fromDir = dir ? projectIdOfPath(workspaceRoot, dir) : null;
  if (fromDir) return { source: "project", projectId: fromDir, threadId: null, userId: null };
  return { source: "host", projectId: null, threadId: null, userId: null };
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

export interface DockerMonitorOptions {
  gatewayUrl: string;
  secret: string;
  workspaceRoot: string;
  /** UCCH's data volume mount point, `/data`: whatever else mounts that volume is UCCH. */
  dataRoot?: string;
  cacheMs?: number;
  /** This server's own container id; its hostname when unset. */
  self?: string;
  call?: typeof upstreamCall;
  log?(line: string): void;
}

export class DockerMonitor {
  readonly #upstream: Upstream;
  readonly #token: string;
  readonly #options: DockerMonitorOptions;
  readonly #call: typeof upstreamCall;
  #cache: { at: number; result: DockerListResult } | null = null;
  #pending: Promise<DockerListResult> | null = null;
  #locked: LockedSet | null = null;

  constructor(options: DockerMonitorOptions) {
    this.#options = options;
    this.#upstream = parseUpstream(options.gatewayUrl);
    this.#token = mintDockerToken(options.secret, { role: "admin" });
    this.#call = options.call ?? upstreamCall;
  }

  async #request(method: string, path: string): Promise<{ status: number; body: Buffer }> {
    return this.#call(this.#upstream, method, path, undefined, { [DOCKER_TOKEN_HEADER]: this.#token });
  }

  async #json<T>(path: string): Promise<T | null> {
    const answer = await this.#request("GET", path);
    if (answer.status === 404) return null;
    if (answer.status >= 400) throw new Error(`Docker answered ${answer.status}: ${answer.body.toString("utf8").slice(0, 200)}`);
    return JSON.parse(answer.body.toString("utf8")) as T;
  }

  /** UCCH's own: this container and its compose project. Read once; a redeploy restarts the server anyway. */
  async #lockedSet(): Promise<LockedSet> {
    if (this.#locked) return this.#locked;
    const me = await this.#json<Inspect>(`/containers/${encodeURIComponent(this.#options.self ?? hostname())}/json`).catch(() => null);
    const data = me?.Mounts?.find((m) => m.Destination === (this.#options.dataRoot ?? "/data") && m.Type === "volume" && m.Name);
    const locked: LockedSet = {
      ids: new Set(me ? [me.Id] : []),
      composeProject: me?.Config?.Labels?.[COMPOSE_PROJECT_LABEL] ?? null,
      volume: data?.Name ?? null,
    };
    // Outside a container (dev), there is nothing to lock and nothing to remember.
    if (me) this.#locked = locked;
    return locked;
  }

  async #read(): Promise<DockerListResult> {
    let list: Summary[];
    try {
      list = (await this.#json<Summary[]>("/containers/json?all=1")) ?? [];
    } catch (error) {
      return { connected: false, reason: `The Docker gateway did not answer: ${(error as Error).message}`, containers: [] };
    }
    const locked = await this.#lockedSet();
    const containers = await mapLimit(list, 8, async (summary): Promise<DockerContainer> => {
      const labels = summary.Labels ?? {};
      const running = summary.State === "running";
      const [inspect, stats] = await Promise.all([
        running ? this.#json<Inspect>(`/containers/${summary.Id}/json`).catch(() => null) : null,
        running ? this.#json<Stats>(`/containers/${summary.Id}/stats?stream=false`).catch(() => null) : null,
      ]);
      const isUcch = isLocked({ id: summary.Id, labels, volumes: volumesOf(summary.Mounts) }, locked);
      const memory = stats ? memoryOf(stats) : { used: null, limit: null };
      const started = inspect?.State?.StartedAt;
      return {
        id: summary.Id,
        name: (summary.Names?.[0] ?? summary.Id.slice(0, 12)).replace(/^\//, ""),
        image: summary.Image ?? "",
        state: summary.State ?? "unknown",
        status: summary.Status ?? "",
        createdAt: new Date((summary.Created ?? 0) * 1000).toISOString(),
        startedAt: started && !started.startsWith("0001-") ? started : null,
        cpuPercent: stats ? cpuPercentOf(stats) : null,
        memoryBytes: memory.used,
        memoryLimitBytes: memory.limit,
        ports: portsOf(summary.Ports),
        composeProject: labels[COMPOSE_PROJECT_LABEL] ?? null,
        locked: isUcch,
        ...attribute(labels, isUcch, this.#options.workspaceRoot),
      };
    });
    containers.sort((a, b) => Number(b.state === "running") - Number(a.state === "running") || (b.memoryBytes ?? 0) - (a.memoryBytes ?? 0));
    return { connected: true, containers };
  }

  /** Every container on the host. */
  async list(fresh = false): Promise<DockerListResult> {
    const cacheMs = this.#options.cacheMs ?? 10_000;
    if (!fresh && this.#cache && Date.now() - this.#cache.at < cacheMs) return this.#cache.result;
    this.#pending ??= this.#read().finally(() => (this.#pending = null));
    const result = await this.#pending;
    this.#cache = { at: Date.now(), result };
    return result;
  }

  /** One project's containers, the session's first. */
  async forProject(projectId: string, threadId?: string): Promise<DockerListResult> {
    const all = await this.list();
    const mine = all.containers.filter((c) => c.projectId === projectId);
    if (threadId) mine.sort((a, b) => Number(b.threadId === threadId) - Number(a.threadId === threadId));
    return { ...all, containers: mine };
  }

  async #find(id: string): Promise<DockerContainer> {
    const all = await this.list();
    const found = all.containers.find((c) => c.id === id || c.id.startsWith(id)) ?? (await this.list(true)).containers.find((c) => c.id === id);
    if (!found) throw new DockerActionError("no such container", 404);
    return found;
  }

  async action(id: string, action: DockerContainerAction): Promise<void> {
    const container = await this.#find(id);
    if (container.locked) throw new DockerActionError("this is one of UCCH's own containers: it cannot be changed from here", 409);
    if (action === "remove" && container.state === "running") throw new DockerActionError("stop the container before removing it", 409);
    const path =
      action === "remove" ? `/containers/${container.id}?v=false` : `/containers/${container.id}/${action}${action === "start" ? "" : "?t=10"}`;
    const answer = await this.#request(action === "remove" ? "DELETE" : "POST", path);
    // 304: already in that state.
    if (answer.status >= 400) {
      let message = answer.body.toString("utf8");
      try {
        message = (JSON.parse(message) as { message?: string }).message ?? message;
      } catch {
        // plain text
      }
      throw new DockerActionError(message.slice(0, 300) || `Docker answered ${answer.status}`, answer.status === 404 ? 404 : 502);
    }
    this.#cache = null;
  }

  /** The last `tail` lines of a container's output, stdout and stderr together. */
  async logs(id: string, tail = 200): Promise<string> {
    const container = await this.#find(id);
    const n = Math.max(1, Math.min(2000, Math.floor(tail)));
    const answer = await this.#request("GET", `/containers/${container.id}/logs?stdout=1&stderr=1&tail=${n}`);
    if (answer.status >= 400) throw new DockerActionError(`Docker answered ${answer.status}`, 502);
    return demuxLogs(answer.body);
  }

  /** Stops what a session started, when it is archived or deleted. Kept, so an admin can start it again. */
  async stopThread(threadId: string): Promise<number> {
    const all = await this.list(true);
    if (!all.connected) return 0;
    let stopped = 0;
    for (const container of all.containers) {
      if (container.threadId !== threadId || container.state !== "running" || container.locked) continue;
      try {
        await this.action(container.id, "stop");
        stopped++;
      } catch (error) {
        this.#options.log?.(`docker: could not stop ${container.name} for session ${threadId}: ${(error as Error).message}`);
      }
    }
    return stopped;
  }
}
