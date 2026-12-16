import { and, desc, eq, isNull, sql } from "drizzle-orm";
import {
  auditLog,
  databaseConnections,
  gitAccounts,
  knowledgeBases,
  knowledgeDocuments,
  noteLinks,
  noteTags,
  noteYdocs,
  notes,
  projectKeys,
  projects,
  resourceStores,
  secrets as secretsTable,
  sshHosts,
  users,
  workspaces,
  type Database,
} from "@ucch/db";
import { NOTE_TITLE_MAX, noteText, type Command, type NoteDoc } from "@ucch/protocol";
import type { Principal } from "../auth.js";
import { encryptSecret } from "../crypto.js";
import type { ImportSink } from "./import.js";

/**
 * Where an import writes (plan10 H3): Postgres, plus the services that own
 * the parts with rules of their own -- workspace creation (slug and hash),
 * members (email invites) and projects (the clone, through the engine).
 */

export interface DrizzleImportSinkDeps {
  db: Database;
  secretKey: string | null;
  createWorkspace(userId: string, name: string, kind: "project" | "session", placement: { primaryNodeId: string; secondaryNodeId: string | null }): Promise<{ id: string; hash: string; name: string } | { conflict: true }>;
  addMember(workspaceId: string, actorId: string, identifier: string, role: "admin" | "member" | "viewer"): Promise<{ userId: string } | { invited: unknown } | { error: string; message: string }>;
  dispatch(principal: Principal, command: Command): Promise<{ ok: true; events: { event: { type: string; projectId?: string | null } }[] } | { ok: false; message: string }>;
  /** Removes a workspace whole, for "replace" on a repeated import. */
  removeWorkspace(workspaceId: string): Promise<void>;
  audit(entry: { userId: string; action: string; targetType: string; targetId: string; summary: string; details: Record<string, unknown> }): Promise<void>;
}

export class DrizzleImportSink implements ImportSink {
  constructor(private readonly deps: DrizzleImportSinkDeps) {}

  private seal(value: string): string {
    if (!this.deps.secretKey) throw new Error("restoring secrets needs SECRET_KEY on this server");
    return encryptSecret(value, this.deps.secretKey);
  }

  async previousImport(sourceWorkspaceId: string, exportedAt: string) {
    const [row] = await this.deps.db
      .select({ id: workspaces.id, name: workspaces.name })
      .from(auditLog)
      .innerJoin(workspaces, sql`${workspaces.id}::text = ${auditLog.targetId}`)
      .where(
        and(
          eq(auditLog.action, "workspace.import"),
          sql`${auditLog.details}->>'sourceWorkspaceId' = ${sourceWorkspaceId}`,
          sql`${auditLog.details}->>'exportedAt' = ${exportedAt}`,
        ),
      )
      .orderBy(desc(auditLog.createdAt))
      .limit(1);
    return row ?? null;
  }

  deleteWorkspace(workspaceId: string) {
    return this.deps.removeWorkspace(workspaceId);
  }

  async createWorkspace(input: { userId: string; name: string; kind: string; primaryNodeId: string; secondaryNodeId: string | null }) {
    let name = input.name;
    for (let i = 2; i < 50; i++) {
      const made = await this.deps.createWorkspace(input.userId, name, input.kind === "session" ? "session" : "project", {
        primaryNodeId: input.primaryNodeId,
        secondaryNodeId: input.secondaryNodeId,
      });
      if (!("conflict" in made)) return { id: made.id, hash: made.hash, name: made.name };
      name = `${input.name} (${i})`;
    }
    throw new Error("could not find a free name for the imported workspace");
  }

  async updateWorkspace(workspaceId: string, patch: { logo: string | null; logoBackground?: string | null; credentialPolicy: string; agentSettings: unknown; openrouterKey?: string | null }) {
    await this.deps.db
      .update(workspaces)
      .set({
        logo: patch.logo,
        logoBackground: patch.logoBackground ?? null,
        credentialPolicy: patch.credentialPolicy,
        agentSettings: patch.agentSettings ?? {},
        ...(patch.openrouterKey ? { openrouterKeyEncrypted: this.seal(patch.openrouterKey) } : {}),
      })
      .where(eq(workspaces.id, workspaceId));
  }

  async addMember(workspaceId: string, actorId: string, email: string, role: string) {
    const r = role === "admin" || role === "viewer" ? role : "member";
    const result = await this.deps.addMember(workspaceId, actorId, email, r);
    if ("userId" in result) return { outcome: "added" as const };
    if ("invited" in result) return { outcome: "invited" as const };
    return { outcome: "skipped" as const, reason: result.message };
  }

  async emailOf(userId: string) {
    const [row] = await this.deps.db.select({ email: users.email }).from(users).where(eq(users.id, userId));
    return row?.email ?? null;
  }

  async createProject(workspaceId: string, userId: string, p: Parameters<ImportSink["createProject"]>[2]) {
    const db = this.deps.db;
    const account = p.gitAccount
      ? (await db.select({ id: gitAccounts.id }).from(gitAccounts).where(and(eq(gitAccounts.userId, userId), eq(gitAccounts.name, p.gitAccount))).limit(1))[0]
      : undefined;
    const principal: Principal = { userId, sessionId: "import", scopes: ["read", "write"], internal: true };
    const result = await this.deps.dispatch(principal, {
      type: "project.create",
      workspaceId,
      name: p.name.slice(0, 100),
      ...(p.repoUrl ? { repoUrl: p.repoUrl, branch: p.defaultBranch } : {}),
      sessionBranches: p.sessionBranches,
      ...(account ? { gitAccountId: account.id } : {}),
    } as Command);
    if (!result.ok) return { projectId: null, status: "failed" as const, error: result.message };
    const projectId = result.events.find((e) => e.event.type === "project.created")?.event.projectId ?? null;
    if (!projectId) return { projectId: null, status: "failed" as const, error: "the project was not created" };
    await db
      .update(projects)
      .set({
        autoPushBase: p.autoPushBase,
        deleteBranchOnSettle: p.deleteBranchOnSettle,
        doneGate: p.doneGate ?? true,
        previewPort: p.previewPort,
        previewStaticDir: p.previewStaticDir,
        // A public address is global: it comes back off, and a new one is minted when it is turned on.
        publicEnabled: false,
        taskAgentProvider: p.taskAgentProvider,
        taskAgentModel: p.taskAgentModel,
        taskAutoRun: (p.taskAutoRun ?? null) as never,
        requiredContext: p.requiredContext,
        ompTrusted: p.ompTrusted,
        deliberation: (p.deliberation ?? null) as never,
      })
      .where(eq(projects.id, projectId));
    return { projectId, status: p.repoUrl ? ("cloning" as const) : ("empty" as const) };
  }

  async createKnowledgeBase(workspaceId: string, userId: string, base: { name: string; description: string }) {
    const [row] = await this.deps.db.insert(knowledgeBases).values({ workspaceId, name: base.name, description: base.description, createdBy: userId }).returning({ id: knowledgeBases.id });
    return row!.id;
  }

  async createKnowledgeDocument(row: Parameters<ImportSink["createKnowledgeDocument"]>[0]) {
    await this.deps.db.insert(knowledgeDocuments).values({
      id: row.id,
      baseId: row.baseId,
      name: row.name,
      mediaType: row.mediaType,
      size: row.size,
      status: row.status,
      error: row.error,
      text: "",
      graph: null,
      graphSource: row.graphSource,
      storageNodeId: row.storageNodeId,
      blobKey: row.blobKey,
      createdBy: row.createdBy,
      createdAt: new Date(row.createdAt),
    });
  }

  async insertNote(row: Parameters<ImportSink["insertNote"]>[0]) {
    const db = this.deps.db;
    const owner = "projectId" in row.owner ? { projectId: row.owner.projectId, workspaceId: null } : { projectId: null, workspaceId: row.owner.workspaceId };
    const content = (row.content ?? { type: "doc", content: [] }) as NoteDoc;
    const values = {
      id: row.id,
      ...owner,
      parentId: row.parentId,
      title: row.title.slice(0, NOTE_TITLE_MAX),
      icon: row.icon,
      cover: row.cover,
      content,
      searchText: noteText(content),
      position: row.position,
      createdAt: new Date(row.createdAt),
      updatedAt: new Date(row.updatedAt),
    };
    const inserted = await db.insert(notes).values(values).onConflictDoNothing().returning({ id: notes.id });
    if (inserted[0]) return inserted[0].id;
    // A root the owner already has (opened once, or made with the project): the backup's fills it.
    const ownerCondition = owner.projectId ? eq(notes.projectId, owner.projectId) : eq(notes.workspaceId, owner.workspaceId!);
    const [existing] = await db.select({ id: notes.id }).from(notes).where(and(ownerCondition, isNull(notes.parentId))).limit(1);
    if (!existing) throw new Error(`could not restore the note “${row.title}”`);
    const { id: _id, createdAt: _c, ...rest } = values;
    await db.update(notes).set(rest).where(eq(notes.id, existing.id));
    return existing.id;
  }

  async insertNoteLinks(rows: { sourceId: string; targetId: string | null; targetTitle: string; kind: string }[]) {
    if (rows.length) await this.deps.db.insert(noteLinks).values(rows);
  }

  async insertNoteTags(rows: { noteId: string; tag: string }[]) {
    if (rows.length) await this.deps.db.insert(noteTags).values(rows).onConflictDoNothing();
  }

  async insertNoteYdoc(noteId: string, state: Buffer) {
    await this.deps.db
      .insert(noteYdocs)
      .values({ noteId, state: new Uint8Array(state) })
      .onConflictDoUpdate({ target: noteYdocs.noteId, set: { state: new Uint8Array(state), updatedAt: new Date() } });
  }

  async createResourceStore(workspaceId: string, userId: string, store: { kind: string; name: string; config: unknown; secret: string }) {
    await this.deps.db.insert(resourceStores).values({
      workspaceId,
      kind: store.kind,
      name: store.name,
      config: store.config as never,
      secretEncrypted: this.seal(store.secret),
      createdBy: userId,
    });
  }

  async restoreSecrets(workspaceId: string, userId: string, s: Parameters<ImportSink["restoreSecrets"]>[2]) {
    const db = this.deps.db;
    if (s.projectSecrets.length) {
      await db
        .insert(secretsTable)
        .values(s.projectSecrets.map((x) => ({ projectId: x.projectId, key: x.key, valueEncrypted: this.seal(x.value) })))
        .onConflictDoNothing();
    }
    if (s.projectKeys.length) {
      await db.insert(projectKeys).values(s.projectKeys.map((k) => ({ projectId: k.projectId, name: k.name, valueEncrypted: this.seal(k.value), tags: k.tags, url: k.url })));
    }
    for (const h of s.sshHosts) {
      await db.insert(sshHosts).values({
        workspaceId,
        name: h.name,
        host: h.host,
        port: h.port,
        username: h.username,
        authMethod: h.authMethod,
        secretEncrypted: this.seal(h.secret),
        passphraseEncrypted: h.passphrase ? this.seal(h.passphrase) : null,
        hostKeySha256: h.hostKeySha256,
        createdBy: userId,
      });
    }
    for (const c of s.databaseConnections) {
      await db.insert(databaseConnections).values({
        workspaceId,
        name: c.name,
        engine: c.engine,
        host: c.host,
        port: c.port,
        username: c.username,
        passwordEncrypted: this.seal(c.password),
        database: c.database,
      });
    }
  }

  async recordImport(input: Parameters<ImportSink["recordImport"]>[0]) {
    await this.deps.audit({
      userId: input.userId,
      action: "workspace.import",
      targetType: "workspace",
      targetId: input.workspaceId,
      summary: `Imported workspace “${input.report.workspaceName}” from a backup of “${input.manifest.workspace.name}”`,
      details: {
        sourceWorkspaceId: input.manifest.workspace.id,
        exportedAt: input.manifest.exportedAt,
        sourceNode: input.manifest.sourceNode,
        projects: input.report.projects.length,
        documents: input.report.knowledgeDocuments,
        notes: input.report.notes,
        resourceFiles: input.report.resourceFiles,
        secrets: input.report.secrets,
      },
    });
  }
}
