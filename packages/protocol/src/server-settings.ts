import { z } from "zod";
import type { ServerCodeIndexLive } from "./code-index.js";

/**
 * The server's CPU and memory limits (plan6 §1), stored whole as
 * `server_settings.resources`. They are server-wide: CPU and memory belong
 * to the machine, not to one workspace.
 *
 * At the limit the resource governor (`apps/server/src/resource-governor.ts`)
 * pauses agents: over CPU it freezes the newest running turn's processes;
 * over memory (or memory pressure) it holds new turns back, frees idle
 * browser sessions, then freezes the newest turn. Only at
 * `memoryHardLimitPercent` does it stop one safely -- once its running tool
 * call has finished -- and continue it on its own session once there is
 * room. It resumes them once use is `resumeMarginPercent` below the limit,
 * so it does not flap.
 */
export const ServerResourceSettings = z.object({
  enabled: z.boolean().default(false),
  /**
   * Hold new turns back while CPU stays at `cpuLimitPercent` for
   * `sustainSeconds`, whether or not `enabled` lets the governor pause
   * running ones (plan15 Phase 1). The waiting thread says `cpu`.
   */
  cpuAdmission: z.boolean().default(true),
  /** Percent of the CPU this server may use: the cgroup's quota, or every core. */
  cpuLimitPercent: z.number().int().min(10).max(100).default(85),
  /** Percent of memory: the cgroup's limit, or the host's RAM. Reclaimable cache does not count. */
  memoryLimitPercent: z.number().int().min(10).max(100).default(85),
  /** Percent of memory at which a frozen turn is stopped (to continue later) rather than left frozen. Never below `memoryLimitPercent`. */
  memoryHardLimitPercent: z.number().int().min(50).max(100).default(95),
  /** Memory pressure (PSI `some avg10`, percent of time stalled on memory) that counts as over the memory limit. */
  memoryPressurePercent: z.number().int().min(5).max(100).default(20),
  /** Paused agents resume once use is this many points below the limit. */
  resumeMarginPercent: z.number().int().min(1).max(30).default(10),
  /** CPU must stay over its limit this long before anything is frozen: a build's spike is not a reason. */
  sustainSeconds: z.number().int().min(15).max(300).default(30),
  /** Memory a container an agent or terminal creates gets when it sets none (the Docker gateway). */
  dockerMemoryMb: z.number().int().min(256).max(65536).default(2048),
  /** CPUs such a container gets when it sets none. */
  dockerCpus: z.number().min(0.25).max(64).default(2),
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
  const settings = out as ServerResourceSettings;
  settings.memoryHardLimitPercent = Math.max(settings.memoryHardLimitPercent, settings.memoryLimitPercent);
  return settings;
}

/**
 * The code index (plan7 §2), stored whole as `server_settings.code_index`.
 * Server-wide: one CBM daemon serves every workspace, so its limits belong
 * to the machine.
 *
 * - `maxRssMb` is the daemon's memory budget (`CBM_MEM_BUDGET_MB`), read
 *   when the daemon starts: a change restarts it.
 * - `maxFiles` is CBM's `index_max_files`: a repository with more accepted
 *   source files fails to index, and its previous index keeps serving.
 * - `maxDurationSec` bounds one index job; the server stops waiting for it
 *   and marks the project's index as failed.
 * - `concurrency` is how many index jobs run at once.
 * - `providers` is the per-harness default the A/B gate (plan7 §8) sets: a
 *   harness that does worse with the tools has them off.
 */
export const ServerCodeIndexSettings = z.object({
  enabled: z.boolean().default(true),
  maxRssMb: z.number().int().min(256).max(65536).default(2048),
  maxFiles: z.number().int().min(1000).max(10_000_000).default(200_000),
  maxDurationSec: z.number().int().min(60).max(86_400).default(1800),
  concurrency: z.number().int().min(1).max(4).default(1),
  mode: z.enum(["full", "moderate", "fast"]).default("full"),
  providers: z
    .object({
      native: z.boolean().default(true),
      claude: z.boolean().default(true),
      codex: z.boolean().default(true),
      omp: z.boolean().default(true),
    })
    .default({}),
});
export type ServerCodeIndexSettings = z.infer<typeof ServerCodeIndexSettings>;

/** A PATCH body: any field, and any of the providers -- the others keep their value. */
export const ServerCodeIndexSettingsPatch = ServerCodeIndexSettings.omit({ providers: true })
  .partial()
  .extend({
    providers: z
      .object({ native: z.boolean(), claude: z.boolean(), codex: z.boolean(), omp: z.boolean() })
      .partial()
      .strict()
      .optional(),
  });
export type ServerCodeIndexSettingsPatch = z.infer<typeof ServerCodeIndexSettingsPatch>;

/** The stored code index settings, field by field, as `readServerResources` reads its own. */
export function readServerCodeIndex(stored: unknown): ServerCodeIndexSettings {
  const defaults = ServerCodeIndexSettings.parse({});
  if (!stored || typeof stored !== "object") return defaults;
  const out: Record<string, unknown> = { ...defaults };
  for (const [key, field] of Object.entries(ServerCodeIndexSettings.shape)) {
    const value = (stored as Record<string, unknown>)[key];
    if (value === undefined) continue;
    const parsed = field.safeParse(value);
    if (parsed.success) out[key] = parsed.data;
  }
  return out as ServerCodeIndexSettings;
}

/** What `GET /api/server/code-index` answers with. */
export interface ServerCodeIndexView {
  settings: ServerCodeIndexSettings;
  canEdit: boolean;
  live: ServerCodeIndexLive;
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

/**
 * One row of Top consumers: an open agent turn, a service or kind of process
 * on the server, or `background`: processes an agent or terminal started in a
 * project and left running, which an admin can stop.
 */
export interface ServerConsumer {
  kind: "agent" | "service" | "background";
  /** The thread for an agent; the group for a service; the launch for what was left running. */
  id: string;
  /** The session's title, or the service's name. */
  label: string;
  status: "running" | "paused" | "service" | "background";
  /** Percent of what the server may use; null when it is not in a process of its own. */
  cpuPercent: number | null;
  memoryBytes: number | null;
  processes: number | null;
  /** ISO, for an agent's turn or what was left running. */
  startedAt: string | null;
  /** The session's spend so far. */
  costUsd: number | null;
  project: { name: string; hash: string; workspaceHash: string; workspaceKind: "project" | "session" } | null;
  threadHash: string | null;
}

/**
 * Outside services the application hands work to, stored whole as
 * `server_settings.integrations`. Server-wide: set once by an admin, used by
 * everyone.
 *
 * - `drawioUrl` is a draw.io (diagrams.net) server, such as a self-hosted
 *   `jgraph/drawio` container. With it set, a `.drawio` file in the file view
 *   opens in that server's editor, embedded, instead of as XML. Empty: the
 *   file opens as text.
 * - `collaboraUrl` is a Collabora Online server. With it set (or
 *   `COLLABORA_URL` in the server's environment), Word, Excel, PowerPoint,
 *   OpenDocument and PDF files open in its editor, embedded, through the
 *   server's WOPI host. Empty: the built-in Word and Excel editors.
 */
export const ServerIntegrationSettings = z.object({
  drawioUrl: z
    .string()
    .trim()
    .max(2048)
    .refine((value) => value === "" || isHttpUrl(value), "The draw.io server must be an http(s) URL.")
    .transform((value) => value.replace(/\/+$/, ""))
    .default(""),
  collaboraUrl: z
    .string()
    .trim()
    .max(2048)
    .refine((value) => value === "" || isHttpUrl(value), "The Collabora server must be an http(s) URL.")
    .transform((value) => value.replace(/\/+$/, ""))
    .default(""),
});
export type ServerIntegrationSettings = z.infer<typeof ServerIntegrationSettings>;

export const ServerIntegrationSettingsPatch = ServerIntegrationSettings.partial();
export type ServerIntegrationSettingsPatch = z.infer<typeof ServerIntegrationSettingsPatch>;

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password;
  } catch {
    return false;
  }
}

/** The stored integrations, field by field, as `readServerResources` reads its own. */
export function readServerIntegrations(stored: unknown): ServerIntegrationSettings {
  const defaults = ServerIntegrationSettings.parse({});
  if (!stored || typeof stored !== "object") return defaults;
  const out: Record<string, unknown> = { ...defaults };
  for (const [key, field] of Object.entries(ServerIntegrationSettings.shape)) {
    const value = (stored as Record<string, unknown>)[key];
    if (value === undefined) continue;
    const parsed = field.safeParse(value);
    if (parsed.success) out[key] = parsed.data;
  }
  return out as ServerIntegrationSettings;
}

/** What `GET /api/server/integrations` answers with. */
export interface ServerIntegrationsView {
  settings: ServerIntegrationSettings;
  /** Whether the caller may change them. */
  canEdit: boolean;
  /**
   * Whether Office files open in Collabora: `collaboraUrl` is set, or the
   * server's `COLLABORA_URL` is. `fromEnv` is the latter's URL when
   * the setting is empty, so the settings page can say where it comes from.
   */
  collabora: { enabled: boolean; fromEnv: string | null };
}
