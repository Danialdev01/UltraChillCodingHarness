import { eq, inArray } from "drizzle-orm";
import { projects, users, workspaces, type Database } from "@ucch/db";
import type { StorageService } from "./storage.js";

/** "1.5 GB": how a quota reads in a refusal. */
export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/**
 * Per-account storage limits (`users.storage_quota_bytes`), set on
 * Settings -> Admin -> Users.
 *
 * What an account uses is the disk under every project in the workspaces it
 * owns: the owner is who a workspace's files are billed to, whoever in it
 * wrote them. Measured by `StorageService`, which walks the folders and
 * reuses a size for a few minutes, so a limit is a line that stops new work
 * shortly after it is crossed rather than a byte-exact wall -- a turn that is
 * already running is never cut off halfway.
 */
export class StorageQuota {
  constructor(
    private readonly db: Database,
    private readonly storage: Pick<StorageService, "projectBytes">,
  ) {}

  /** Bytes used by the projects of every workspace each account owns, by account id. */
  async usedBy(userIds: readonly string[]): Promise<Map<string, number>> {
    const used = new Map(userIds.map((id) => [id, 0]));
    if (userIds.length === 0) return used;
    const rows = await this.db
      .select({ projectId: projects.id, ownerId: workspaces.ownerUserId })
      .from(projects)
      .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
      .where(inArray(workspaces.ownerUserId, [...userIds]));
    const sizes = await Promise.all(rows.map((row) => this.storage.projectBytes(row.projectId).catch(() => 0)));
    rows.forEach((row, i) => used.set(row.ownerId, (used.get(row.ownerId) ?? 0) + sizes[i]!));
    return used;
  }

  /** Why new work may not start in a workspace, or null when it may. */
  async refusalForWorkspace(workspaceId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ ownerId: users.id, quota: users.storageQuotaBytes })
      .from(workspaces)
      .innerJoin(users, eq(users.id, workspaces.ownerUserId))
      .where(eq(workspaces.id, workspaceId))
      .limit(1);
    return row ? this.#refusal(row.ownerId, row.quota) : null;
  }

  /** `refusalForWorkspace`, for the workspace a project is in. */
  async refusalForProject(projectId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ ownerId: users.id, quota: users.storageQuotaBytes })
      .from(projects)
      .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
      .innerJoin(users, eq(users.id, workspaces.ownerUserId))
      .where(eq(projects.id, projectId))
      .limit(1);
    return row ? this.#refusal(row.ownerId, row.quota) : null;
  }

  async #refusal(ownerId: string, quota: number | null): Promise<string | null> {
    // No limit: nothing is measured, so an account without one pays nothing.
    if (quota === null) return null;
    const used = (await this.usedBy([ownerId])).get(ownerId) ?? 0;
    if (used < quota) return null;
    return `This workspace's owner is over their storage limit (${formatBytes(used)} of ${formatBytes(quota)}). Free up space or ask the server's admin to raise it.`;
  }
}
