import { posix } from "node:path";
import type { DockerCaller } from "./token.js";

/**
 * What the Docker gateway lets through (documentation/architecture.md,
 * "Docker gateway"). Pure: the gateway (`gateway.ts`) does the I/O and asks
 * these. The daemon is root on the host, so anything a container could use
 * to reach the host is refused for an agent: privileged mode, the host's
 * namespaces, devices, extra capabilities, unconfined security profiles,
 * and a bind mount of anything outside the caller's own project.
 */

export const LABEL = {
  managed: "ucch.managed",
  project: "ucch.project",
  thread: "ucch.thread",
  user: "ucch.user",
} as const;

export const COMPOSE_PROJECT_LABEL = "com.docker.compose.project";
export const COMPOSE_WORKDIR_LABEL = "com.docker.compose.project.working_dir";

/** Capabilities Docker grants by default anyway; asking for them again is harmless. */
const ALLOWED_CAPS = new Set(["CHOWN", "DAC_OVERRIDE", "SETUID", "SETGID", "NET_BIND_SERVICE", "FOWNER", "KILL", "SETPCAP", "NET_RAW", "SYS_CHROOT", "MKNOD", "AUDIT_WRITE", "SETFCAP", "FSETID"]);

export interface PolicyContext {
  /** Where the caller's project lives, as the gateway sees it (`/data/workspaces/<id>` and its session worktrees). */
  projectRoots: string[];
  /** The data volume's mount point inside UCCH's containers (`/data`). */
  dataRoot: string;
  /** The same directory on the host, which is where the daemon resolves a bind; null when unknown. */
  hostDataPath: string | null;
  /** Resolves symlinks in a path, for the parts of it that exist. */
  realpath(path: string): string;
}

type Json = Record<string, unknown>;
export type PolicyResult<T> = { ok: true; value: T } | { ok: false; error: string };

const ok = <T>(value: T): PolicyResult<T> => ({ ok: true, value });
const refuse = <T>(error: string): PolicyResult<T> => ({ ok: false, error });

function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The labels an agent's container, network or volume gets; any `ucch.*` it set itself is replaced. */
export function ucchLabels(existing: unknown, caller: DockerCaller): Record<string, string> {
  const out: Record<string, string> = {};
  if (isObject(existing)) {
    for (const [k, v] of Object.entries(existing)) if (!k.startsWith("ucch.") && typeof v === "string") out[k] = v;
  }
  out[LABEL.managed] = "true";
  if (caller.projectId) out[LABEL.project] = caller.projectId;
  if (caller.threadId) out[LABEL.thread] = caller.threadId;
  if (caller.userId) out[LABEL.user] = caller.userId;
  return out;
}

function within(root: string, path: string): boolean {
  const rel = posix.relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !posix.isAbsolute(rel));
}

/**
 * A bind mount's source, checked and translated to the host: it must be
 * inside the caller's project, symlinks resolved, and is rewritten from
 * `/data/...` to where the data volume lives on the host.
 */
export function rewriteBindSource(source: string, ctx: PolicyContext): PolicyResult<string> {
  if (!posix.isAbsolute(source)) return refuse(`bind mount ${source} must be an absolute path`);
  const normal = posix.normalize(source);
  let real: string;
  try {
    real = ctx.realpath(normal);
  } catch {
    return refuse(`bind mount ${source} could not be resolved`);
  }
  if (!ctx.projectRoots.some((root) => within(root, normal) && within(root, real))) {
    return refuse(`bind mount ${source} is outside this project: only the project's own folder may be mounted`);
  }
  if (!ctx.hostDataPath) return refuse("the gateway does not know where the data volume is on the host, so it cannot bind-mount project files");
  return ok(posix.join(ctx.hostDataPath, posix.relative(ctx.dataRoot, real)));
}

/** `src:dst[:opts]`: a host path when `src` is absolute, a named volume otherwise. */
function rewriteBindSpec(spec: string, ctx: PolicyContext): PolicyResult<string> {
  const first = spec.indexOf(":");
  if (first <= 0) return refuse(`bind ${spec} is not src:dst`);
  const source = spec.slice(0, first);
  if (!source.startsWith("/")) return ok(spec);
  const rewritten = rewriteBindSource(source, ctx);
  return rewritten.ok ? ok(`${rewritten.value}${spec.slice(first)}`) : rewritten;
}

function hostMode(name: string, value: unknown): string | null {
  if (typeof value !== "string" || value === "") return null;
  if (value === "host") return `${name} host is not allowed`;
  // Another container's namespaces could be UCCH's own, with its databases on localhost.
  if (value.startsWith("container:")) return `${name} ${value} is not allowed`;
  return null;
}

function volumeDriverRefusal(options: unknown): string | null {
  // The local driver's `device` option is a bind mount of any host path.
  if (!isObject(options)) return null;
  for (const [key, value] of Object.entries(options)) {
    if (key.toLowerCase() === "device") return "volume driver option device is not allowed: it mounts a host path";
    if (key.toLowerCase() === "o" && typeof value === "string" && /\bbind\b/.test(value)) return "volume driver option o=bind is not allowed";
  }
  return null;
}

/**
 * `POST /containers/create`: refused, or the body to forward -- labelled,
 * with binds translated, and capped to the defaults when it sets no caps.
 */
export function checkCreate(body: unknown, caller: DockerCaller, ctx: PolicyContext): PolicyResult<Json> {
  if (!isObject(body)) return refuse("container create body must be a JSON object");
  if (caller.role === "admin") return ok(body);
  const host: Json = isObject(body.HostConfig) ? { ...body.HostConfig } : {};

  if (host.Privileged === true) return refuse("privileged containers are not allowed");
  for (const name of ["PidMode", "IpcMode", "UsernsMode", "UTSMode", "CgroupnsMode", "NetworkMode"]) {
    const reason = hostMode(name, host[name]);
    if (reason) return refuse(reason);
  }
  if (Array.isArray(host.Devices) && host.Devices.length > 0) return refuse("devices are not allowed");
  if (Array.isArray(host.DeviceRequests) && host.DeviceRequests.length > 0) return refuse("device requests (GPUs) are not allowed");
  if (Array.isArray(host.DeviceCgroupRules) && host.DeviceCgroupRules.length > 0) return refuse("device cgroup rules are not allowed");
  if (Array.isArray(host.VolumesFrom) && host.VolumesFrom.length > 0) return refuse("volumes_from is not allowed");
  if (typeof host.CgroupParent === "string" && host.CgroupParent !== "") return refuse("a cgroup parent is not allowed");
  if (typeof host.Runtime === "string" && host.Runtime !== "" && host.Runtime !== "runc") return refuse(`runtime ${host.Runtime} is not allowed`);
  if (Array.isArray(host.CapAdd)) {
    for (const cap of host.CapAdd) {
      const name = String(cap).toUpperCase().replace(/^CAP_/, "");
      if (!ALLOWED_CAPS.has(name)) return refuse(`capability ${name} is not allowed`);
    }
  }
  if (Array.isArray(host.SecurityOpt)) {
    for (const opt of host.SecurityOpt) {
      const text = String(opt).toLowerCase();
      if (text.includes("unconfined") || /label[=:]disable/.test(text)) return refuse(`security option ${opt} is not allowed`);
    }
  }

  if (Array.isArray(host.Binds)) {
    const binds: string[] = [];
    for (const spec of host.Binds) {
      const rewritten = rewriteBindSpec(String(spec), ctx);
      if (!rewritten.ok) return rewritten;
      binds.push(rewritten.value);
    }
    host.Binds = binds;
  }
  if (Array.isArray(host.Mounts)) {
    const mounts: Json[] = [];
    for (const mount of host.Mounts) {
      if (!isObject(mount)) return refuse("a mount must be an object");
      const type = typeof mount.Type === "string" ? mount.Type : "volume";
      if (type === "bind") {
        const rewritten = rewriteBindSource(String(mount.Source ?? ""), ctx);
        if (!rewritten.ok) return rewritten;
        mounts.push({ ...mount, Source: rewritten.value });
      } else if (type === "volume") {
        const driver = isObject(mount.VolumeOptions) && isObject(mount.VolumeOptions.DriverConfig) ? mount.VolumeOptions.DriverConfig.Options : undefined;
        const reason = volumeDriverRefusal(driver);
        if (reason) return refuse(reason);
        mounts.push(mount);
      } else if (type === "tmpfs") {
        mounts.push(mount);
      } else {
        return refuse(`mount type ${type} is not allowed`);
      }
    }
    host.Mounts = mounts;
  }

  const memory = typeof host.Memory === "number" ? host.Memory : 0;
  if (memory <= 0 && caller.memoryMb) {
    host.Memory = Math.round(caller.memoryMb * 1024 * 1024);
    // No more swap than memory: a capped container must not page the host to death.
    if (typeof host.MemorySwap !== "number" || host.MemorySwap === 0) host.MemorySwap = host.Memory;
  }
  const nano = typeof host.NanoCpus === "number" ? host.NanoCpus : 0;
  const quota = typeof host.CpuQuota === "number" ? host.CpuQuota : 0;
  if (nano <= 0 && quota <= 0 && caller.cpus) host.NanoCpus = Math.round(caller.cpus * 1e9);

  return ok({ ...body, HostConfig: host, Labels: ucchLabels(body.Labels, caller) });
}

/** `POST /containers/{id}/exec`. */
export function checkExec(body: unknown, caller: DockerCaller): PolicyResult<unknown> {
  if (caller.role === "admin") return ok(body);
  if (isObject(body) && body.Privileged === true) return refuse("privileged exec is not allowed");
  return ok(body);
}

/** `POST /volumes/create`. */
export function checkVolumeCreate(body: unknown, caller: DockerCaller): PolicyResult<Json> {
  const volume: Json = isObject(body) ? { ...body } : {};
  if (caller.role === "admin") return ok(volume);
  const reason = volumeDriverRefusal(volume.DriverOpts);
  if (reason) return refuse(reason);
  return ok({ ...volume, Labels: ucchLabels(volume.Labels, caller) });
}

/** `POST /networks/create`. */
export function checkNetworkCreate(body: unknown, caller: DockerCaller): PolicyResult<Json> {
  const network: Json = isObject(body) ? { ...body } : {};
  if (caller.role === "admin") return ok(network);
  return ok({ ...network, Labels: ucchLabels(network.Labels, caller) });
}

/** `POST /build`: the build's own network may not be the host's. */
export function checkBuild(query: URLSearchParams, caller: DockerCaller): PolicyResult<null> {
  if (caller.role === "admin") return ok(null);
  if (query.get("networkmode") === "host") return refuse("a build on the host network is not allowed");
  return ok(null);
}

/** Whether a container, network or volume with these labels is the caller's. */
export function ownedBy(labels: Record<string, string> | null | undefined, caller: DockerCaller): boolean {
  if (caller.role === "admin") return true;
  return Boolean(caller.projectId) && labels?.[LABEL.project] === caller.projectId;
}

export interface LockedSet {
  ids: ReadonlySet<string>;
  /** UCCH's compose project: every container in it is locked. */
  composeProject: string | null;
  /** UCCH's data volume: every container that mounts it is UCCH (the app, the gateway), under compose or Dokploy alike. */
  volume?: string | null;
}

/** Whether a container is one of UCCH's own. */
export function isLocked(
  container: { id: string; labels?: Record<string, string> | null; volumes?: readonly string[] },
  locked: LockedSet,
): boolean {
  for (const id of locked.ids) if (id && (container.id.startsWith(id) || id.startsWith(container.id))) return true;
  if (locked.volume && container.volumes?.includes(locked.volume)) return true;
  return Boolean(locked.composeProject) && container.labels?.[COMPOSE_PROJECT_LABEL] === locked.composeProject;
}

/** The named volumes a container mounts, from `inspect` or the list's `Mounts`. */
export function volumesOf(mounts: readonly { Type?: string; Name?: string }[] | null | undefined): string[] {
  return (mounts ?? []).filter((m) => m.Type === "volume" && m.Name).map((m) => m.Name!);
}

/**
 * A request to the daemon, by what it does. `resource` names what the
 * gateway must look up before letting it through.
 */
export type Route =
  | { kind: "allow" }
  | { kind: "deny"; reason: string }
  | { kind: "list-containers" }
  | { kind: "create-container" }
  | { kind: "container"; id: string; mutate: boolean; exec?: boolean }
  | { kind: "exec"; id: string }
  | { kind: "create-volume" }
  | { kind: "volume"; name: string; mutate: boolean }
  | { kind: "create-network" }
  | { kind: "network"; id: string; mutate: boolean; container?: boolean }
  | { kind: "build" };

/** `/v1.47/containers/json` and `/containers/json` alike. */
export function stripVersion(path: string): string {
  return path.replace(/^\/v\d+(\.\d+)?(?=\/)/, "");
}

const CONTAINER_READS = new Set(["json", "logs", "stats", "top", "changes", "wait", "archive"]);

/** What a request is, from its method and path (version prefix stripped). */
export function routeOf(method: string, path: string, caller: DockerCaller): Route {
  const m = method.toUpperCase();
  const parts = path.split("/").filter(Boolean).map(decodeURIComponent);
  const [head, a, b] = parts;
  const admin = caller.role === "admin";
  if (!head) return { kind: "deny", reason: "unknown endpoint" };

  if (head === "_ping" || head === "version" || head === "info" || head === "events" || head === "distribution") return { kind: "allow" };
  if (head === "session" || head === "grpc") return { kind: "allow" };
  if (head === "images") {
    if (a === "prune" && !admin) return { kind: "deny", reason: "pruning images is for an admin" };
    return { kind: "allow" };
  }
  if (head === "build") {
    if (a === "prune" && !admin) return { kind: "deny", reason: "pruning the build cache is for an admin" };
    return a ? { kind: "allow" } : { kind: "build" };
  }
  if (head === "containers") {
    if (a === "json" && !b && m === "GET") return { kind: "list-containers" };
    if (a === "create" && !b && m === "POST") return { kind: "create-container" };
    if (a === "prune") return admin ? { kind: "allow" } : { kind: "deny", reason: "pruning containers is for an admin" };
    if (!a) return { kind: "deny", reason: "unknown endpoint" };
    if (m === "DELETE") return { kind: "container", id: a, mutate: true };
    if (b === "exec" && m === "POST") return { kind: "container", id: a, mutate: true, exec: true };
    const read = (m === "GET" || m === "HEAD") && CONTAINER_READS.has(b ?? "");
    // `attach` and `wait` are POSTs that change nothing, but attach can write to a container's stdin.
    return { kind: "container", id: a, mutate: !read && b !== "wait" };
  }
  if (head === "exec" && a) return { kind: "exec", id: a };
  if (head === "volumes") {
    if (!a) return { kind: "allow" };
    if (a === "create" && m === "POST") return { kind: "create-volume" };
    if (a === "prune") return admin ? { kind: "allow" } : { kind: "deny", reason: "pruning volumes is for an admin" };
    return { kind: "volume", name: a, mutate: m !== "GET" };
  }
  if (head === "networks") {
    if (!a) return { kind: "allow" };
    if (a === "create" && m === "POST") return { kind: "create-network" };
    if (a === "prune") return admin ? { kind: "allow" } : { kind: "deny", reason: "pruning networks is for an admin" };
    return { kind: "network", id: a, mutate: m !== "GET", container: b === "connect" || b === "disconnect" };
  }
  return admin ? { kind: "allow" } : { kind: "deny", reason: `${head} is not available through the UCCH gateway` };
}
