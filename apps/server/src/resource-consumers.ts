import { eq, inArray, sql } from "drizzle-orm";
import { projects, threads, turns, workspaces, type Database } from "@ucch/db";
import type { ServerConsumer } from "@ucch/protocol";

import type { RunningTurn } from "./resource-governor.js";
import type { BackgroundUsage, Group, TreeUsage } from "./resource-sampler.js";

/** What each service or kind of process is called on the page. */
const SERVICE_LABELS: Partial<Record<Group, string>> = {
  server: "UCCH server",
  web: "Web app",
  postgres: "PostgreSQL",
  mysqld: "MySQL",
  chromium: "Browsers",
  shell: "Terminals",
  python: "Python",
  soffice: "LibreOffice",
  "code-index": "Code index",
  other: "Other child processes",
  background: "Left running",
  system: "Rest of the system",
};

/**
 * Groups an agent's own processes fall in. Left out of the service rows:
 * an agent's tree is counted on its own row, and the same bytes twice would
 * add up to more than the server has.
 */
const AGENT_GROUPS: ReadonlySet<Group> = new Set(["claude", "codex", "git", "rg"]);

export interface ConsumerSources {
  db: Database;
  running(): RunningTurn[];
  treeUsage(pid: number): TreeUsage | null;
  groupUsage(): { group: Group; rssBytes: number; cpuPercentOfCore: number; processes: number }[];
  /** What agents and terminals left running. */
  background?(): BackgroundUsage[];
  /** Cores the server may use; null before the first CPU reading. */
  cores(): number | null;
}

/** Top consumers, heaviest memory first: open agent turns, what was left running, then the server's services. */
export async function listConsumers(sources: ConsumerSources, limit = 12): Promise<ServerConsumer[]> {
  const cores = sources.cores();
  const ofServer = (percentOfCore: number) => (cores ? Math.min(100, percentOfCore / cores) : null);
  const running = sources.running();

  const ids = running.map((turn) => turn.threadId);
  const rows = ids.length
    ? await sources.db
        .select({
          id: threads.id,
          title: threads.title,
          hash: threads.hash,
          projectName: projects.name,
          projectHash: projects.hash,
          workspaceHash: workspaces.hash,
          workspaceKind: workspaces.kind,
          costUsd: sql<number>`(select coalesce(sum(${turns.costUsd}), 0)::double precision from ${turns} where ${turns.threadId} = ${threads.id})`,
        })
        .from(threads)
        .innerJoin(projects, eq(threads.projectId, projects.id))
        .innerJoin(workspaces, eq(projects.workspaceId, workspaces.id))
        .where(inArray(threads.id, ids))
    : [];
  const byId = new Map(rows.map((row) => [row.id, row]));

  const agents: ServerConsumer[] = running.map((turn) => {
    const row = byId.get(turn.threadId);
    const tree = turn.pid === null ? null : sources.treeUsage(turn.pid);
    return {
      kind: "agent",
      id: turn.threadId,
      label: row?.title ?? "Session",
      status: turn.frozen ? "paused" : "running",
      cpuPercent: tree ? ofServer(tree.cpuPercentOfCore) : null,
      memoryBytes: tree?.rssBytes ?? null,
      processes: tree?.processes ?? null,
      startedAt: new Date(turn.startedAt).toISOString(),
      costUsd: row ? Number(row.costUsd) : null,
      project: row
        ? {
            name: row.projectName,
            hash: row.projectHash,
            workspaceHash: row.workspaceHash,
            workspaceKind: row.workspaceKind === "session" ? "session" : "project",
          }
        : null,
      threadHash: row?.hash ?? null,
    };
  });

  const left = sources.background?.() ?? [];
  const leftProjects = left.length
    ? await sources.db
        .select({ id: projects.id, name: projects.name, hash: projects.hash, workspaceHash: workspaces.hash, workspaceKind: workspaces.kind })
        .from(projects)
        .innerJoin(workspaces, eq(projects.workspaceId, workspaces.id))
        .where(inArray(projects.id, [...new Set(left.map((entry) => entry.projectId))]))
    : [];
  const projectById = new Map(leftProjects.map((row) => [row.id, row]));
  const background: ServerConsumer[] = left.map((entry) => {
    const project = projectById.get(entry.projectId);
    return {
      kind: "background",
      id: entry.id,
      label: entry.label,
      status: "background",
      cpuPercent: ofServer(entry.cpuPercentOfCore),
      memoryBytes: entry.rssBytes,
      processes: entry.processes,
      startedAt: entry.startedAt,
      costUsd: null,
      project: project
        ? {
            name: project.name,
            hash: project.hash,
            workspaceHash: project.workspaceHash,
            workspaceKind: project.workspaceKind === "session" ? "session" : "project",
          }
        : null,
      threadHash: null,
    };
  });

  const services: ServerConsumer[] = sources
    .groupUsage()
    // What was left running has rows of its own.
    .filter((entry) => !AGENT_GROUPS.has(entry.group) && entry.group !== "background" && entry.processes > 0)
    .map((entry) => ({
      kind: "service",
      id: entry.group,
      label: SERVICE_LABELS[entry.group] ?? entry.group,
      status: "service",
      cpuPercent: ofServer(entry.cpuPercentOfCore),
      memoryBytes: entry.rssBytes,
      processes: entry.processes,
      startedAt: null,
      costUsd: null,
      project: null,
      threadHash: null,
    }));

  const memory = (row: ServerConsumer) => row.memoryBytes ?? -1;
  // The rows that can be acted on are all listed, however light.
  const actionable = [...agents.sort((a, b) => memory(b) - memory(a)), ...background.sort((a, b) => memory(b) - memory(a))];
  return [...actionable, ...services.sort((a, b) => memory(b) - memory(a))].slice(0, Math.max(limit, actionable.length));
}
