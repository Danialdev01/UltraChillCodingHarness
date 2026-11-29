import { z } from "zod";

/**
 * The server's CPU and memory limits (plan6 §1), stored whole as
 * `server_settings.resources`. They are server-wide: CPU and memory belong
 * to the machine, not to one workspace.
 *
 * At the limit the resource governor (`apps/server/src/resource-governor.ts`)
 * pauses agents: over CPU it freezes the newest running turn's processes;
 * over memory it holds new turns back, then stops the newest one safely and
 * continues it on its own session once there is room. It resumes them once
 * use is `resumeMarginPercent` below the limit, so it does not flap.
 */
export const ServerResourceSettings = z.object({
  enabled: z.boolean().default(false),
  /** Percent of the CPU this server may use: the cgroup's quota, or every core. */
  cpuLimitPercent: z.number().int().min(10).max(100).default(85),
  /** Percent of memory: the cgroup's limit, or the host's RAM. Reclaimable cache does not count. */
  memoryLimitPercent: z.number().int().min(10).max(100).default(85),
  /** Paused agents resume once use is this many points below the limit. */
  resumeMarginPercent: z.number().int().min(1).max(30).default(10),
  /** CPU must stay over its limit this long before anything is frozen: a build's spike is not a reason. */
  sustainSeconds: z.number().int().min(15).max(300).default(30),
});
export type ServerResourceSettings = z.infer<typeof ServerResourceSettings>;

export const ServerResourceSettingsPatch = ServerResourceSettings.partial();
export type ServerResourceSettingsPatch = z.infer<typeof ServerResourceSettingsPatch>;

/** The stored settings, field by field: anything missing or invalid reads as its default. */
export function readServerResources(stored: unknown): ServerResourceSettings {
  const defaults = ServerResourceSettings.parse({});
  if (!stored || typeof stored !== "object") return defaults;
  const out: Record<string, unknown> = { ...defaults };
  for (const [key, field] of Object.entries(ServerResourceSettings.shape)) {
    const parsed = field.safeParse((stored as Record<string, unknown>)[key]);
    if (parsed.success && (stored as Record<string, unknown>)[key] !== undefined) out[key] = parsed.data;
  }
  return out as ServerResourceSettings;
}

/** What `GET /api/server/resources` answers with. */
export interface ServerResourcesView {
  settings: ServerResourceSettings;
  /** Whether the caller may change them. */
  canEdit: boolean;
  live: {
    /** Smoothed CPU use, percent of what the server may use; null with no figures. */
    cpuPercent: number | null;
    cores: number | null;
    memoryPercent: number | null;
    memoryUsedBytes: number | null;
    memoryLimitBytes: number | null;
    /** Turns frozen or waiting to continue for resources. */
    pausedTurns: number;
    /** Whether new turns are being held back. */
    holding: boolean;
    sampledAt: string | null;
    /** The last hour of samples, oldest first: the sparklines. */
    history: ServerResourceSample[];
    /** The volume projects live on; null where it cannot be read. */
    disk: { usedBytes: number; totalBytes: number } | null;
    /** What is using the server now, heaviest memory first. Only for an admin; null otherwise. */
    consumers: ServerConsumer[] | null;
  };
}

export interface ServerResourceSample {
  /** ms since the epoch. */
  t: number;
  cpuPercent: number | null;
  memoryPercent: number | null;
}

/** One row of Top consumers: an open agent turn, or a service or kind of process on the server. */
export interface ServerConsumer {
  kind: "agent" | "service";
  /** The thread for an agent; the group for a service. */
  id: string;
  /** The session's title, or the service's name. */
  label: string;
  status: "running" | "paused" | "service";
  /** Percent of what the server may use; null when it is not in a process of its own. */
  cpuPercent: number | null;
  memoryBytes: number | null;
  processes: number | null;
  /** ISO, for an agent's turn. */
  startedAt: string | null;
  /** The session's spend so far. */
  costUsd: number | null;
  project: { name: string; hash: string; workspaceHash: string; workspaceKind: "project" | "session" } | null;
  threadHash: string | null;
}
