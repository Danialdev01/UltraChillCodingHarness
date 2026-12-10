import { realpathSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect } from "node:net";
import { hostname } from "node:os";
import { posix } from "node:path";
import type { Duplex } from "node:stream";
import {
  checkBuild,
  checkCreate,
  checkExec,
  checkNetworkCreate,
  checkVolumeCreate,
  COMPOSE_PROJECT_LABEL,
  isLocked,
  ownedBy,
  routeOf,
  stripVersion,
  volumesOf,
  type LockedSet,
  type PolicyContext,
} from "./policy.js";
import { DOCKER_TOKEN_HEADER, verifyDockerToken, type DockerCaller } from "./token.js";

/**
 * The Docker gateway (documentation/architecture.md, "Docker gateway"): an
 * HTTP proxy in front of the socket proxy, run as its own container so that
 * nothing in UCCH's container can reach the daemon except through it. Every
 * request carries a token (`token.ts`); the gateway checks it against the
 * policy (`policy.ts`), rewrites what it must (labels, caps, bind paths) and
 * forwards it. Streams -- logs, events, attach, exec -- pass through as they
 * are, upgraded connections included.
 */

export interface Upstream {
  host: string;
  port: number;
}

export interface GatewayOptions {
  secret: string;
  upstream: Upstream;
  /** `/data/workspaces`, as UCCH's containers see it. */
  workspaceRoot: string;
  /** `/data`. */
  dataRoot: string;
  /** Where `/data` is on the host; null until found. */
  hostDataPath(): string | null;
  /** UCCH's own containers. */
  locked(): LockedSet;
  realpath?(path: string): string;
  log?(line: string): void;
}

const MAX_BODY = 16 * 1024 * 1024;
const PROJECT_ID = /^[A-Za-z0-9_-]+$/;

/** `tcp://docker-proxy:2375` or `http://...`. */
export function parseUpstream(url: string): Upstream {
  const parsed = new URL(url.replace(/^tcp:/, "http:"));
  return { host: parsed.hostname, port: Number(parsed.port || 2375) };
}

/** `realpath` for a path whose tail may not exist yet: Docker creates a missing bind source. */
export function realpathExisting(path: string, real: (p: string) => string = realpathSync): string {
  let head = path;
  const tail: string[] = [];
  for (;;) {
    try {
      return posix.join(real(head), ...tail.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || head === "/") throw error;
      tail.push(posix.basename(head));
      head = posix.dirname(head);
    }
  }
}

interface Answer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

/** One request to the daemon, answered whole. */
export function upstreamCall(upstream: Upstream, method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = httpRequest(
      {
        host: upstream.host,
        port: upstream.port,
        method,
        path,
        headers: { ...extraHeaders, ...(payload ? { "content-type": "application/json", "content-length": String(payload.length) } : {}) },
        timeout: 30_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 502, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error("the Docker daemon did not answer in time")));
    req.on("error", reject);
    req.end(payload);
  });
}

/** A JSON answer from the daemon, or null when it has no such thing (404). */
export async function upstreamJson<T>(upstream: Upstream, path: string): Promise<T | null> {
  const answer = await upstreamCall(upstream, "GET", path);
  if (answer.status === 404) return null;
  if (answer.status >= 400) throw new Error(`Docker answered ${answer.status} for ${path}: ${answer.body.toString("utf8").slice(0, 200)}`);
  return JSON.parse(answer.body.toString("utf8")) as T;
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function parseJson(buf: Buffer): unknown {
  if (buf.length === 0) return {};
  return JSON.parse(buf.toString("utf8"));
}

type Decision =
  | { kind: "forward"; body?: Buffer; filterList?: boolean }
  | { kind: "refuse"; status: number; message: string };

const refuse = (status: number, message: string): Decision => ({ kind: "refuse", status, message });

interface ContainerInspect {
  Id: string;
  Config?: { Labels?: Record<string, string> | null };
  Mounts?: { Type?: string; Name?: string; Source?: string; Destination?: string }[];
}

export class DockerGateway {
  readonly #options: GatewayOptions;

  constructor(options: GatewayOptions) {
    this.#options = options;
  }

  #context(caller: DockerCaller): PolicyContext {
    const { workspaceRoot, dataRoot } = this.#options;
    const id = caller.projectId && PROJECT_ID.test(caller.projectId) ? caller.projectId : null;
    return {
      projectRoots: id ? [posix.join(workspaceRoot, id), posix.join(workspaceRoot, ".worktrees", id)] : [],
      dataRoot,
      hostDataPath: this.#options.hostDataPath(),
      realpath: (p) => realpathExisting(p, this.#options.realpath ?? realpathSync),
    };
  }

  /** Whether `caller` may touch a container: hidden when not theirs, refused when it is UCCH's own. */
  async #container(id: string, caller: DockerCaller, mutate: boolean): Promise<Decision | null> {
    const found = await upstreamJson<ContainerInspect>(this.#options.upstream, `/containers/${encodeURIComponent(id)}/json`);
    if (!found) return null; // let the daemon answer its own 404
    const labels = found.Config?.Labels ?? {};
    if (mutate && isLocked({ id: found.Id, labels, volumes: volumesOf(found.Mounts) }, this.#options.locked())) {
      return refuse(403, "this is one of UCCH's own containers: it cannot be changed from here");
    }
    if (!ownedBy(labels, caller)) return refuse(404, `No such container: ${id}`);
    return null;
  }

  async decide(method: string, url: string, caller: DockerCaller, body: () => Promise<Buffer>): Promise<Decision> {
    const { upstream } = this.#options;
    const parsed = new URL(url, "http://gateway");
    const route = routeOf(method, stripVersion(parsed.pathname), caller);
    switch (route.kind) {
      case "allow":
        return { kind: "forward" };
      case "deny":
        return refuse(403, route.reason);
      case "list-containers":
        return { kind: "forward", filterList: caller.role !== "admin" };
      case "build": {
        const checked = checkBuild(parsed.searchParams, caller);
        return checked.ok ? { kind: "forward" } : refuse(403, checked.error);
      }
      case "create-container": {
        const checked = checkCreate(parseJson(await body()), caller, this.#context(caller));
        if (!checked.ok) return refuse(403, checked.error);
        return { kind: "forward", body: Buffer.from(JSON.stringify(checked.value)) };
      }
      case "create-volume": {
        const checked = checkVolumeCreate(parseJson(await body()), caller);
        return checked.ok ? { kind: "forward", body: Buffer.from(JSON.stringify(checked.value)) } : refuse(403, checked.error);
      }
      case "create-network": {
        const checked = checkNetworkCreate(parseJson(await body()), caller);
        return checked.ok ? { kind: "forward", body: Buffer.from(JSON.stringify(checked.value)) } : refuse(403, checked.error);
      }
      case "container": {
        const denied = await this.#container(route.id, caller, route.mutate);
        if (denied) return denied;
        if (route.exec) {
          const raw = await body();
          const checked = checkExec(parseJson(raw), caller);
          return checked.ok ? { kind: "forward", body: raw } : refuse(403, checked.error);
        }
        return { kind: "forward" };
      }
      case "exec": {
        const exec = await upstreamJson<{ ContainerID?: string }>(upstream, `/exec/${encodeURIComponent(route.id)}/json`);
        if (!exec?.ContainerID) return { kind: "forward" };
        const denied = await this.#container(exec.ContainerID, caller, true);
        return denied ?? { kind: "forward" };
      }
      case "volume": {
        if (caller.role === "admin") return { kind: "forward" };
        const volume = await upstreamJson<{ Labels?: Record<string, string> | null }>(upstream, `/volumes/${encodeURIComponent(route.name)}`);
        if (!volume) return { kind: "forward" };
        if (route.mutate && !ownedBy(volume.Labels, caller)) return refuse(403, `volume ${route.name} is not this project's`);
        return { kind: "forward" };
      }
      case "network": {
        if (caller.role === "admin" && !route.container) return { kind: "forward" };
        const network = await upstreamJson<{ Labels?: Record<string, string> | null }>(upstream, `/networks/${encodeURIComponent(route.id)}`);
        if (!network) return { kind: "forward" };
        if (route.mutate && !ownedBy(network.Labels, caller)) return refuse(403, `network ${route.id} is not this project's`);
        if (route.container) {
          const raw = await body();
          const target = (parseJson(raw) as { Container?: unknown }).Container;
          if (typeof target === "string") {
            const denied = await this.#container(target, caller, true);
            if (denied) return denied;
          }
          return { kind: "forward", body: raw };
        }
        return { kind: "forward" };
      }
    }
  }

  #forwardHeaders(req: IncomingMessage, body?: Buffer): Record<string, string | string[]> {
    const headers: Record<string, string | string[]> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined || name === DOCKER_TOKEN_HEADER) continue;
      headers[name] = value;
    }
    if (body) {
      headers["content-length"] = String(body.length);
      delete headers["transfer-encoding"];
    }
    return headers;
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (status: number, message: string) => {
      if (res.headersSent) return void res.destroy();
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ message }));
    };
    const caller = verifyDockerToken(this.#options.secret, req.headers[DOCKER_TOKEN_HEADER] as string | undefined);
    if (!caller) return send(401, "UCCH Docker gateway: missing or invalid token. Run docker from a UCCH session or terminal.");
    let buffered: Buffer | undefined;
    const body = async () => (buffered ??= await readBody(req));
    let decision: Decision;
    try {
      decision = await this.decide(req.method ?? "GET", req.url ?? "/", caller, body);
    } catch (error) {
      this.#options.log?.(`docker gateway: ${req.method} ${req.url}: ${(error as Error).message}`);
      return send(502, `UCCH Docker gateway: ${(error as Error).message}`);
    }
    if (decision.kind === "refuse") {
      this.#options.log?.(`docker gateway: refused ${req.method} ${req.url} for project ${caller.projectId ?? "-"}: ${decision.message}`);
      return send(decision.status, `UCCH Docker gateway: ${decision.message}`);
    }
    const outBody = decision.body ?? buffered;
    const upstreamReq = httpRequest(
      { host: this.#options.upstream.host, port: this.#options.upstream.port, method: req.method, path: req.url, headers: this.#forwardHeaders(req, outBody) },
      (up) => {
        if (decision.kind === "forward" && decision.filterList && (up.statusCode ?? 500) < 300) {
          const chunks: Buffer[] = [];
          up.on("data", (c: Buffer) => chunks.push(c));
          up.on("end", () => {
            let list: { Labels?: Record<string, string> | null }[] = [];
            try {
              list = JSON.parse(Buffer.concat(chunks).toString("utf8")) as typeof list;
            } catch {
              return send(502, "UCCH Docker gateway: the daemon's list could not be read");
            }
            const mine = Buffer.from(JSON.stringify(list.filter((c) => ownedBy(c.Labels, caller))));
            res.writeHead(200, { "content-type": "application/json", "content-length": String(mine.length) }).end(mine);
          });
          return;
        }
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      },
    );
    upstreamReq.on("error", (error) => send(502, `UCCH Docker gateway: ${error.message}`));
    res.on("close", () => upstreamReq.destroy());
    if (outBody) upstreamReq.end(outBody);
    else req.pipe(upstreamReq);
  }

  /** `attach` and `exec` start: the connection is handed over to the daemon once allowed. */
  async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const fail = (status: number, message: string) => {
      const body = JSON.stringify({ message });
      socket.end(`HTTP/1.1 ${status} ${status === 401 ? "Unauthorized" : "Forbidden"}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    };
    const caller = verifyDockerToken(this.#options.secret, req.headers[DOCKER_TOKEN_HEADER] as string | undefined);
    if (!caller) return fail(401, "UCCH Docker gateway: missing or invalid token");
    let decision: Decision;
    try {
      // An upgraded request's body arrived with `head`; nothing upgraded needs it read.
      decision = await this.decide(req.method ?? "POST", req.url ?? "/", caller, async () => Buffer.alloc(0));
    } catch (error) {
      return fail(403, `UCCH Docker gateway: ${(error as Error).message}`);
    }
    if (decision.kind === "refuse") return fail(decision.status, `UCCH Docker gateway: ${decision.message}`);
    const upstream = connect(this.#options.upstream.port, this.#options.upstream.host, () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        if (req.rawHeaders[i]!.toLowerCase() === DOCKER_TOKEN_HEADER) continue;
        lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  }

  listen(port: number, host = "0.0.0.0"): Server {
    const server = createServer((req, res) => void this.handle(req, res));
    server.on("upgrade", (req, socket, head) => void this.upgrade(req, socket, head));
    server.listen(port, host);
    return server;
  }
}

/**
 * UCCH's own containers and where its data volume is on the host, read from
 * the daemon. The gateway's own container (its hostname is its id) mounts
 * UCCH's data volume at `/data`: that names the volume -- every container
 * mounting it is UCCH's, locked -- and where it is on the host, which bind
 * mounts are rewritten to. Its compose project, when it has one, locks the
 * rest of the stack (the socket proxy). Environment variables override each.
 */
export async function discoverHost(
  upstream: Upstream,
  options: { dataRoot: string; composeProject?: string; hostDataPath?: string; lockedNames?: string[]; self?: string },
): Promise<{ locked: LockedSet; hostDataPath: string | null }> {
  const self = options.self ?? hostname();
  const ids = new Set<string>();
  let composeProject = options.composeProject ?? null;
  let volume: string | null = null;
  let hostDataPath = options.hostDataPath ?? null;
  const me = await upstreamJson<ContainerInspect>(upstream, `/containers/${encodeURIComponent(self)}/json`).catch(() => null);
  if (me) {
    ids.add(me.Id);
    composeProject ??= me.Config?.Labels?.[COMPOSE_PROJECT_LABEL] ?? null;
    const data = me.Mounts?.find((m) => m.Destination === options.dataRoot);
    if (data?.Type === "volume" && data.Name) volume = data.Name;
    if (data?.Source) hostDataPath ??= data.Source;
  }
  for (const name of options.lockedNames ?? []) {
    const found = await upstreamJson<ContainerInspect>(upstream, `/containers/${encodeURIComponent(name)}/json`).catch(() => null);
    if (found) ids.add(found.Id);
  }
  return { locked: { ids, composeProject, volume }, hostDataPath };
}
