import { LOCAL_NODE_ID, type NodeAvailability, type NodeCapacity, type NodeKind, type NodeStatus } from "@ucch/protocol";

/**
 * Which server a workspace should live on (plan10 D1): a pure ranking, so the
 * picker, the server's re-check on create, moves and capacity switchovers
 * all agree.
 *
 * Blocked:
 * - the node is not `active`, or it is down;
 * - its free disk is under max(10 %, the reserve);
 * - it is `intermittent` and the role is `secondary` -- a backup copy on a
 *   computer that sleeps is no backup;
 * - it is a `personal` device (plan14 §1): someone's desktop holds only the
 *   projects its owner syncs to it, never a workspace or its copy.
 *
 * Score, 0..1 plus bonuses: free disk 0.5, free memory 0.2, 1 − load per CPU
 * 0.2 (for a project or session: 0.1, 0.45 and 0.35), 0.1 for `always_on`, and 0.05 per label the workspace asks for.
 */

export interface PlacementCandidate {
  id: string;
  name: string;
  status: NodeStatus;
  availability: NodeAvailability;
  labels: string[];
  online: boolean;
  capacity: NodeCapacity | null;
  /** Absent: `server`. */
  kind?: NodeKind;
  capabilities?: readonly string[];
}

export interface PlacementNeed {
  role: "primary" | "secondary";
  labels?: string[];
  /** Never this node: the primary, when ranking for the secondary. */
  exclude?: string | null;
  /**
   * What the choice is for. A workspace is mostly files, so free disk leads.
   * A project's or session's agents, builds and tests are mostly CPU and
   * memory, so those do. Absent: a workspace.
   */
  weigh?: "files" | "work";
  /** Every capability a node must have: an older one cannot hold what is asked. Main has them all. */
  capabilities?: readonly string[];
  /** Bytes of disk a node must keep free (`UCCH_DISK_RESERVE_GB`). */
  diskReserveBytes?: number;
}

export interface Ranked {
  nodeId: string;
  score: number;
  reasons: string[];
  blocked?: string;
}

export const DEFAULT_DISK_RESERVE = 5 * 1024 ** 3;
export const LABEL_BONUS = 0.05;
/** How much each figure counts; `always_on` adds 0.1 either way. */
const WEIGHTS = { files: { disk: 0.5, memory: 0.2, load: 0.2 }, work: { disk: 0.1, memory: 0.45, load: 0.35 } } as const;
/** What a server must be able to do to hold a project or session by itself. */
export const PROJECT_CAPABILITIES = ["project-placement"] as const;

/** The free disk under which a node takes no new workspace and counts as full. */
export function diskThreshold(capacity: Pick<NodeCapacity, "diskTotal">, reserve = DEFAULT_DISK_RESERVE): number {
  return Math.max(capacity.diskTotal * 0.1, reserve);
}

function gb(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(bytes < 10 * 1024 ** 3 ? 1 : 0)} GB`;
}

export function blockedReason(node: PlacementCandidate, need: PlacementNeed): string | undefined {
  if (need.exclude && node.id === need.exclude) return "already holds this workspace";
  if (node.kind === "personal") return "a personal device cannot hold a workspace";
  if (node.status !== "active") return `the server is ${node.status}`;
  if (!node.online) return "the server is offline";
  if (need.role === "secondary" && node.availability === "intermittent") return "a computer that may be off cannot hold the backup copy";
  if (node.id !== LOCAL_NODE_ID && need.capabilities?.some((name) => !node.capabilities?.includes(name))) return "the server's UCCH needs an update";
  const c = node.capacity;
  if (c && c.diskFree < diskThreshold(c, need.diskReserveBytes)) return `only ${gb(c.diskFree)} of disk free`;
  return undefined;
}

export function scoreOf(node: PlacementCandidate, need: PlacementNeed): { score: number; reasons: string[] } {
  const reasons: string[] = [];
  let score = 0;
  const c = node.capacity;
  const weight = WEIGHTS[need.weigh ?? "files"];
  if (c && c.diskTotal > 0) {
    score += weight.disk * (c.diskFree / c.diskTotal);
    reasons.push(`${gb(c.diskFree)} disk free`);
  }
  if (c && c.memTotal > 0) {
    score += weight.memory * (c.memFree / c.memTotal);
    reasons.push(`${Math.round((100 * c.memFree) / c.memTotal)} % memory free`);
  }
  if (c && c.cpus > 0) {
    const perCpu = c.load1 / c.cpus;
    score += weight.load * Math.max(0, 1 - perCpu);
    reasons.push(`load ${perCpu.toFixed(2)} per CPU`);
  }
  if (node.availability === "always_on") {
    score += 0.1;
    reasons.push("always on");
  } else reasons.push("may be off at times");
  const matched = (need.labels ?? []).filter((l) => node.labels.includes(l));
  if (matched.length) {
    score += LABEL_BONUS * matched.length;
    reasons.push(`labels ${matched.join(", ")}`);
  }
  return { score: Math.round(score * 1000) / 1000, reasons };
}

/** Every node, best first; blocked ones last, each saying why. */
export function rank(nodes: readonly PlacementCandidate[], need: PlacementNeed): Ranked[] {
  const ranked = nodes.map((node): Ranked => {
    const { score, reasons } = scoreOf(node, need);
    const blocked = blockedReason(node, need);
    return { nodeId: node.id, score, reasons, ...(blocked ? { blocked } : {}) };
  });
  return ranked.sort((a, b) => Number(!!a.blocked) - Number(!!b.blocked) || b.score - a.score || a.nodeId.localeCompare(b.nodeId));
}

/** Memory samples of one node, oldest first: what `full` looks back over. */
export interface MemorySample {
  at: number;
  memFree: number;
}

export const MEMORY_FULL_FRACTION = 0.05;
export const MEMORY_FULL_FOR_MS = 5 * 60 * 1000;

/**
 * Full (plan10 D1, G4): disk under the threshold now, or memory under 5 %
 * for every sample of the last five minutes -- and samples covering them.
 */
export function isFull(capacity: NodeCapacity | null, history: readonly MemorySample[], now: number, reserve = DEFAULT_DISK_RESERVE): { full: boolean; why?: string } {
  if (!capacity) return { full: false };
  if (capacity.diskFree < diskThreshold(capacity, reserve)) return { full: true, why: `only ${gb(capacity.diskFree)} of disk free` };
  if (capacity.memTotal > 0) {
    const window = history.filter((s) => s.at >= now - MEMORY_FULL_FOR_MS);
    const covers = history.some((s) => s.at <= now - MEMORY_FULL_FOR_MS + 15_000);
    if (covers && window.length > 0 && window.every((s) => s.memFree < capacity.memTotal * MEMORY_FULL_FRACTION)) {
      return { full: true, why: "memory under 5 % for five minutes" };
    }
  }
  return { full: false };
}
