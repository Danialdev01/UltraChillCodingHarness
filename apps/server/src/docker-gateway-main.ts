/**
 * The Docker gateway's own process (docker-compose.yml, `docker-gateway`):
 * the same image as UCCH, started with this entry instead of `/init`.
 * See `docker/gateway.ts` and documentation/architecture.md, "Docker gateway".
 *
 *   DOCKER_GATEWAY_SECRET  the secret UCCH signs tokens with; read from DATA_DIR/secrets when unset
 *   DOCKER_PROXY_URL       the socket proxy, `tcp://docker-proxy:2375`
 *   GATEWAY_PORT           where to listen, 2375
 *   DATA_DIR               the data volume's mount point, /data
 *   WORKSPACE_ROOT         projects, /data/workspaces
 *   UCCH_COMPOSE_PROJECT   UCCH's compose project; read from this container's labels when unset
 *   UCCH_DATA_HOST_PATH    where /data is on the host; read from this container's own /data mount when unset
 *   UCCH_LOCKED_CONTAINERS more containers to lock, comma-separated names or ids
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { discoverHost, DockerGateway, parseUpstream } from "./docker/gateway.js";
import type { LockedSet } from "./docker/policy.js";

const dataRoot = process.env.DATA_DIR || "/data";

/**
 * The secret: from the environment, or the file UCCH's own container makes
 * on its first start (deploy/s6/scripts/init-secrets) -- waited for, since
 * both containers start together.
 */
async function readSecret(): Promise<string> {
  const fromEnv = process.env.DOCKER_GATEWAY_SECRET ?? "";
  if (fromEnv) return fromEnv;
  const file = join(dataRoot, "secrets", "docker_gateway_secret");
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      const value = readFileSync(file, "utf8").trim();
      if (value) return value;
    } catch {
      // not made yet
    }
    if (attempt === 0) console.log(`docker gateway: waiting for ${file}`);
    await new Promise((r) => setTimeout(r, 2_000));
  }
  return "";
}

const secret = await readSecret();
if (secret.length < 32) {
  console.error("docker gateway: DOCKER_GATEWAY_SECRET must be set (32+ characters), or UCCH's data volume mounted with it in secrets/");
  process.exit(1);
}
const upstream = parseUpstream(process.env.DOCKER_PROXY_URL || "tcp://docker-proxy:2375");
const workspaceRoot = process.env.WORKSPACE_ROOT || `${dataRoot}/workspaces`;
const port = Number(process.env.GATEWAY_PORT || 2375);
const empty = (v: string | undefined) => (v ? v : undefined);

let locked: LockedSet = { ids: new Set(), composeProject: empty(process.env.UCCH_COMPOSE_PROJECT) ?? null };
let hostDataPath: string | null = empty(process.env.UCCH_DATA_HOST_PATH) ?? null;

async function refresh(): Promise<void> {
  try {
    const found = await discoverHost(upstream, {
      dataRoot,
      ...(empty(process.env.UCCH_COMPOSE_PROJECT) ? { composeProject: process.env.UCCH_COMPOSE_PROJECT! } : {}),
      ...(empty(process.env.UCCH_DATA_HOST_PATH) ? { hostDataPath: process.env.UCCH_DATA_HOST_PATH! } : {}),
      lockedNames: (process.env.UCCH_LOCKED_CONTAINERS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    });
    const changed = found.hostDataPath !== hostDataPath || found.locked.composeProject !== locked.composeProject || found.locked.volume !== locked.volume;
    locked = found.locked;
    hostDataPath = found.hostDataPath;
    if (changed) {
      console.log(
        `docker gateway: UCCH data volume ${locked.volume ?? "(none: mount it at /data)"}, compose project ${locked.composeProject ?? "(none)"}, on the host at ${hostDataPath ?? "(unknown: binds refused)"}`,
      );
    }
  } catch (error) {
    console.error(`docker gateway: could not read the daemon: ${(error as Error).message}`);
  }
}

await refresh();
setInterval(() => void refresh(), 60_000).unref();

new DockerGateway({
  secret,
  upstream,
  workspaceRoot,
  dataRoot,
  hostDataPath: () => hostDataPath,
  locked: () => locked,
  log: (line) => console.log(line),
}).listen(port);
console.log(`docker gateway: listening on :${port}, forwarding to ${upstream.host}:${upstream.port}`);

for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => process.exit(0));
