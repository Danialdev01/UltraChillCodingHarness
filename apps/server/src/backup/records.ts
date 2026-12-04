import { desc, eq, inArray, sql } from "drizzle-orm";
import { workspaceBackups, workspaces, type Database } from "@ucch/db";
import { decryptSecret } from "../crypto.js";
import { BackupSettings, DEFAULT_BACKUP_SETTINGS, type BackupRecords, type BackupRow, type ScheduledWorkspace } from "./service.js";

/** `workspace_backups` and the workspaces' backup settings, in Postgres (plan10 H4). */
export class DrizzleBackupRecords implements BackupRecords {
  constructor(
    private readonly db: Database,
    private readonly secretKey: string | null,
  ) {}

  private toRow(r: typeof workspaceBackups.$inferSelect): BackupRow {
    return {
      id: r.id,
      workspaceId: r.workspaceId,
      workspaceName: r.workspaceName,
      sourceNodeId: r.sourceNodeId,
      target: r.target,
      path: r.path,
      size: r.size,
      sha256: r.sha256,
      formatVersion: r.formatVersion,
      encrypted: r.encrypted,
      trigger: r.trigger as BackupRow["trigger"],
      createdBy: r.createdBy,
      createdAt: r.createdAt,
    };
  }

  private toScheduled(r: Pick<typeof workspaces.$inferSelect, "id" | "name" | "slug" | "ownerUserId" | "primaryNodeId" | "backupSettings" | "backupPassphraseEncrypted">): ScheduledWorkspace {
    const parsed = BackupSettings.safeParse(r.backupSettings ?? {});
    let passphrase: string | null = null;
    if (r.backupPassphraseEncrypted && this.secretKey) {
      try {
        passphrase = decryptSecret(r.backupPassphraseEncrypted, this.secretKey);
      } catch {
        passphrase = null;
      }
    }
    return {
      workspaceId: r.id,
      name: r.name,
      slug: r.slug,
      ownerUserId: r.ownerUserId,
      primaryNodeId: r.primaryNodeId,
      settings: parsed.success ? parsed.data : DEFAULT_BACKUP_SETTINGS,
      passphrase,
    };
  }

  private readonly columns = {
    id: workspaces.id,
    name: workspaces.name,
    slug: workspaces.slug,
    ownerUserId: workspaces.ownerUserId,
    primaryNodeId: workspaces.primaryNodeId,
    backupSettings: workspaces.backupSettings,
    backupPassphraseEncrypted: workspaces.backupPassphraseEncrypted,
  };

  async insert(row: Omit<BackupRow, "id">): Promise<BackupRow> {
    const [r] = await this.db.insert(workspaceBackups).values(row).returning();
    return this.toRow(r!);
  }

  async list(workspaceId: string): Promise<BackupRow[]> {
    const rows = await this.db.select().from(workspaceBackups).where(eq(workspaceBackups.workspaceId, workspaceId)).orderBy(desc(workspaceBackups.createdAt));
    return rows.map((r) => this.toRow(r));
  }

  async get(id: string): Promise<BackupRow | null> {
    const [r] = await this.db.select().from(workspaceBackups).where(eq(workspaceBackups.id, id));
    return r ? this.toRow(r) : null;
  }

  async remove(id: string): Promise<void> {
    await this.db.delete(workspaceBackups).where(eq(workspaceBackups.id, id));
  }

  async workspace(workspaceId: string): Promise<ScheduledWorkspace | null> {
    const [r] = await this.db.select(this.columns).from(workspaces).where(eq(workspaces.id, workspaceId));
    return r ? this.toScheduled(r) : null;
  }

  async scheduled(): Promise<ScheduledWorkspace[]> {
    const rows = await this.db
      .select(this.columns)
      .from(workspaces)
      .where(sql`${workspaces.backupSettings}->>'frequency' in ('daily', 'weekly')`);
    return rows.map((r) => this.toScheduled(r));
  }

  async setSettings(workspaceId: string, settings: BackupSettings): Promise<void> {
    await this.db.update(workspaces).set({ backupSettings: settings }).where(eq(workspaces.id, workspaceId));
  }

  async setPassphrase(workspaceId: string, encrypted: string | null): Promise<void> {
    await this.db.update(workspaces).set({ backupPassphraseEncrypted: encrypted }).where(eq(workspaces.id, workspaceId));
  }

  /** Rows by id, for the admin's list across workspaces. */
  async many(ids: string[]): Promise<BackupRow[]> {
    if (!ids.length) return [];
    return (await this.db.select().from(workspaceBackups).where(inArray(workspaceBackups.id, ids))).map((r) => this.toRow(r));
  }
}
