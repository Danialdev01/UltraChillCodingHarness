import { LOCAL_NODE_ID, type NodeAvailability, type NodeCapacity, type NodeKind, type NodePlacementWeight, type NodeStatus } from "@ucch/protocol";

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
  /** How much an automatic choice likes it. Absent: `normal`. */
  weight?: NodePlacementWeight;
  /** When `capacity` was read; null when it is not known to be current. */
  measuredAt?: number | null;
  /** Agent turns running, waiting and promised there, as main counts them. */
  busy?: number;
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

// -- Choosing for somebody (plan17 D7) ----------------------------------------

/** Figures older than this say nothing about now. */
export const FRESH_MS = 30_000;
export const CPU_FULL_PERCENT = 95;
export const MEMORY_LOW_FRACTION = 0.05;
/** A move costs a clone and its transfer, so another server must be clearly better. */
export const HOME_BONUS = 1.5;
const PREFERENCE: Record<NodePlacementWeight, number> = { prefer: 2, normal: 1, less: 0.5, manual: 0 };

export interface ServerChoiceNeed {
  /** Where the work goes when nothing is better: its session's or project's own server. */
  home: string;
  now: number;
  diskReserveBytes?: number;
}

export interface ChosenServer {
  nodeId: string;
  /** In a few words, for the card and the agent. */
  reason: string;
  /** Why each other server was not looked at. */
  skipped: { nodeId: string; reason: string }[];
}

interface Room {
  score: number;
  idleCores: number;
  memFree: number;
  slots: number;
}

function slotsOf(node: PlacementCandidate, c: NodeCapacity): { free: number; all: number } {
  // As `FleetScheduler`: two at the least, since a turn that waits for a subagent holds one.
  const all = Math.max(2, c.maxRuns ?? c.cpus);
  return { free: Math.max(0, all - (node.busy ?? c.runs)), all };
}

function roomOf(node: PlacementCandidate, now: number): Room | string {
  const c = node.capacity;
  if (!c || c.cpus <= 0 || c.memTotal <= 0) return "no figures from it yet";
  if (node.measuredAt === undefined || node.measuredAt === null || now - node.measuredAt > FRESH_MS) return "its figures are out of date";
  const cpuPercent = c.cpuPercent ?? Math.min(100, (100 * c.load1) / c.cpus);
  if (cpuPercent >= CPU_FULL_PERCENT) return `CPU at ${Math.round(cpuPercent)} %`;
  const memFree = c.memFree / c.memTotal;
  if (memFree <= MEMORY_LOW_FRACTION) return `only ${Math.round(memFree * 100)} % of memory free`;
  const slots = slotsOf(node, c);
  if (slots.free === 0) return `already runs its limit of ${slots.all} agents`;
  const idleCores = c.cpus * (1 - cpuPercent / 100);
  return { score: PREFERENCE[node.weight ?? "normal"] * idleCores * memFree * (slots.free / slots.all), idleCores, memFree, slots: slots.free };
}

/**
 * The server with the most room for one agent. Its home when that has as
 * much, or when no server has any: then it waits its turn there. Pure.
 */
export function chooseServer(nodes: readonly PlacementCandidate[], need: ServerChoiceNeed): ChosenServer {
  const skipped: ChosenServer["skipped"] = [];
  const open: { node: PlacementCandidate; room: Room; score: number }[] = [];
  for (const node of nodes) {
    const home = node.id === need.home;
    // Work already is at home: only its load counts there, not whether it could take new work.
    const blocked = home
      ? undefined
      : ((node.weight ?? "normal") === "manual" && "only used when a person names it") ||
        blockedReason(node, { role: "primary", capabilities: PROJECT_CAPABILITIES, ...(need.diskReserveBytes !== undefined ? { diskReserveBytes: need.diskReserveBytes } : {}) });
    const room = blocked ? blocked : roomOf(node, need.now);
    if (typeof room === "string") skipped.push({ nodeId: node.id, reason: room });
    else open.push({ node, room, score: room.score * (home ? HOME_BONUS : 1) });
  }
  // A computer that may be off takes work only when nothing else can -- unless the work is on it already.
  const steady = open.filter((o) => o.node.availability === "always_on" || o.node.id === need.home);
  const best = (steady.length ? steady : open).sort(
    (a, b) => b.score - a.score || Number(b.node.id === need.home) - Number(a.node.id === need.home) || a.node.id.localeCompare(b.node.id),
  )[0];
  if (!best) return { nodeId: need.home, reason: "no server has room now, so it waits its turn where the session is", skipped };
  const figures = `${best.room.idleCores.toFixed(best.room.idleCores < 10 ? 1 : 0)} idle cores, ${Math.round(best.room.memFree * 100)} % memory free, room for ${best.room.slots} more ${best.room.slots === 1 ? "agent" : "agents"}`;
  if (best.node.id === need.home) return { nodeId: need.home, reason: open.length > 1 ? `no other server has clearly more room (${figures})` : `no other server can take it now (${figures})`, skipped };
  const home = skipped.find((s) => s.nodeId === need.home);
  return { nodeId: best.node.id, reason: `${figures}${home ? `; where the session is: ${home.reason}` : ""}`, skipped };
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
