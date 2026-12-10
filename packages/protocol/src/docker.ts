/**
 * Docker containers on the server's host, as the Docker gateway reports them
 * (documentation/architecture.md, "Docker gateway"). Shown on Admin → Usage
 * and, for one project, under the session limit in the session sidebar.
 */

/** Who made a container, as far as anyone can tell. */
export type DockerContainerSource =
  /** Created through the gateway by an agent turn: it names the session. */
  | "session"
  /** Created through the gateway from a terminal or command, or matched to a project by its compose folder. */
  | "project"
  /** UCCH's own containers: shown, never stopped from here. */
  | "ucch"
  /** Anything else on the daemon: started from a shell on the host. */
  | "host";

export type DockerContainerAction = "start" | "stop" | "restart" | "remove";

export const DOCKER_CONTAINER_ACTIONS: readonly DockerContainerAction[] = ["start", "stop", "restart", "remove"];

export interface DockerContainer {
  id: string;
  name: string;
  image: string;
  /** Docker's own: `running`, `exited`, `paused`, `restarting`, `created`, `dead`, `removing`. */
  state: string;
  /** Docker's sentence: "Up 2 hours", "Exited (0) 3 minutes ago". */
  status: string;
  createdAt: string;
  /** When it last started; null when it never has. */
  startedAt: string | null;
  /** Percent of one core; null when stopped or unread. */
  cpuPercent: number | null;
  memoryBytes: number | null;
  /** Its memory limit, or the host's memory when it has none. */
  memoryLimitBytes: number | null;
  /** `0.0.0.0:5432->5432/tcp` and the like. */
  ports: string[];
  source: DockerContainerSource;
  projectId: string | null;
  threadId: string | null;
  userId: string | null;
  composeProject: string | null;
  /** UCCH's own: no action is allowed on it. */
  locked: boolean;
  /** The project it belongs to, named and linkable; null for none or one the server no longer has. */
  project?: { name: string; hash: string; workspaceHash: string; workspaceKind: "project" | "session" } | null;
  /** The session's title and hash, for a container a session started. */
  threadTitle?: string | null;
  threadHash?: string | null;
}

export interface DockerContainersView {
  /** Whether the gateway answered. */
  connected: boolean;
  /** Why not, when it did not. */
  reason?: string;
  containers: DockerContainer[];
  /** Whether the caller may start, stop, restart and remove them. */
  canControl: boolean;
}

/** Highlight thresholds: a container this heavy, or up this long, is marked. */
export const DOCKER_HOT = {
  memoryBytes: 1.5 * 1024 ** 3,
  memoryOfLimit: 0.8,
  cpuPercent: 50,
  uptimeMs: 12 * 3600_000,
} as const;

/** Why a container is highlighted, or null when it is not. */
export function dockerHotReason(container: DockerContainer, now = Date.now()): string | null {
  if (container.state !== "running") return null;
  const mem = container.memoryBytes;
  if (mem !== null && mem > DOCKER_HOT.memoryBytes) return "high memory";
  if (mem !== null && container.memoryLimitBytes && mem / container.memoryLimitBytes > DOCKER_HOT.memoryOfLimit) {
    return "near its memory limit";
  }
  if (container.cpuPercent !== null && container.cpuPercent > DOCKER_HOT.cpuPercent) return "high CPU";
  if (container.startedAt && now - Date.parse(container.startedAt) > DOCKER_HOT.uptimeMs) return "running over 12 h";
  return null;
}
