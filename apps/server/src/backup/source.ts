import { and, asc, eq, inArray, isNotNull, or } from "drizzle-orm";
import {
  agentProfiles,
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
  secrets,
  sshHosts,
  users,
  workspaceMembers,
  workspaces,
  type Database,
} from "@ucch/db";
import { decryptSecret } from "../crypto.js";
import type { WorkspaceSecrets, WorkspaceSnapshot } from "./snapshot.js";

/** Where the export reads a workspace's catalog rows (plan10 H1). */
export interface BackupSource {
  snapshot(workspaceId: string): Promise<WorkspaceSnapshot | null>;
  /** Decrypted with `SECRET_KEY`; only ever sealed under a passphrase. */
  secrets(workspaceId: string): Promise<WorkspaceSecrets>;
}

export class DrizzleBackupSource implements BackupSource {
  constructor(
    private readonly db: Database,
    private readonly secretKey: string | null,
  ) {}

  async snapshot(workspaceId: string): Promise<WorkspaceSnapshot | null> {
    const db = this.db;
    const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId));
    if (!ws) return null;
    const members = await db
      .select({
        email: users.email,
        login: users.login,
        role: workspaceMembers.role,
        canCreateProject: workspaceMembers.canCreateProject,
        canCreateSession: workspaceMembers.canCreateSession,
      })
      .from(workspaceMembers)
      .innerJoin(users, eq(users.id, workspaceMembers.userId))
      .where(eq(workspaceMembers.workspaceId, workspaceId));
    const projectRows = await db
      .select({ p: projects, account: gitAccounts.name })
      .from(projects)
      .leftJoin(gitAccounts, eq(gitAccounts.id, projects.gitAccountId))
      .where(eq(projects.workspaceId, workspaceId))
      .orderBy(asc(projects.createdAt));
    const projectIds = projectRows.map((r) => r.p.id);
    const bases = await db.select().from(knowledgeBases).where(eq(knowledgeBases.workspaceId, workspaceId)).orderBy(asc(knowledgeBases.createdAt));
    const docs = bases.length
      ? await db
          .select()
          .from(knowledgeDocuments)
          .where(inArray(knowledgeDocuments.baseId, bases.map((b) => b.id)))
          .orderBy(asc(knowledgeDocuments.createdAt))
      : [];
    const noteRows = await db
      .select({
        id: notes.id,
        projectId: notes.projectId,
        parentId: notes.parentId,
        title: notes.title,
        icon: notes.icon,
        cover: notes.cover,
        content: notes.content,
        position: notes.position,
        createdAt: notes.createdAt,
        updatedAt: notes.updatedAt,
      })
      .from(notes)
      .where(projectIds.length ? or(eq(notes.workspaceId, workspaceId), inArray(notes.projectId, projectIds)) : eq(notes.workspaceId, workspaceId))
      .orderBy(asc(notes.createdAt));
    const noteIds = noteRows.map((n) => n.id);
    const [links, tags, ydocs] = noteIds.length
      ? await Promise.all([
          db.select().from(noteLinks).where(inArray(noteLinks.sourceId, noteIds)),
          db.select().from(noteTags).where(inArray(noteTags.noteId, noteIds)),
          db.select({ noteId: noteYdocs.noteId, state: noteYdocs.state }).from(noteYdocs).where(inArray(noteYdocs.noteId, noteIds)),
        ])
      : [[], [], []];
    const stores = await db.select().from(resourceStores).where(eq(resourceStores.workspaceId, workspaceId));
    const profiles = await db
      .select({ provider: agentProfiles.provider, label: agentProfiles.label, context: agentProfiles.context })
      .from(agentProfiles)
      .where(eq(agentProfiles.subject, `ws-${workspaceId}`));

    return {
      workspace: {
        id: ws.id,
        slug: ws.slug,
        name: ws.name,
        logo: ws.logo,
        logoBackground: ws.logoBackground,
        kind: ws.kind,
        credentialPolicy: ws.credentialPolicy,
        agentSettings: ws.agentSettings,
        redundancy: ws.redundancy,
      },
      members: members.map((m) => ({ ...m, email: m.email?.toLowerCase() ?? null })),
      projects: projectRows.map(({ p, account }) => ({
        id: p.id,
        name: p.name,
        repoUrl: p.repoUrl,
        defaultBranch: p.defaultBranch,
        sessionBranches: p.sessionBranches,
        autoPushBase: p.autoPushBase,
        deleteBranchOnSettle: p.deleteBranchOnSettle,
        doneGate: p.doneGate,
        stack: p.stack,
        previewPort: p.previewPort,
        previewStaticDir: p.previewStaticDir,
        publicSlug: p.publicSlug,
        publicEnabled: p.publicEnabled,
        taskAgentProvider: p.taskAgentProvider,
        taskAgentModel: p.taskAgentModel,
        taskAutoRun: p.taskAutoRun ?? null,
        requiredContext: p.requiredContext,
        ompTrusted: p.ompTrusted,
        deliberation: p.deliberation ?? null,
        gitAccount: account ?? null,
      })),
      knowledgeBases: bases.map((b) => ({
        id: b.id,
        name: b.name,
        description: b.description,
        documents: docs
          .filter((d) => d.baseId === b.id)
          .map((d) => ({
            id: d.id,
            name: d.name,
            mediaType: d.mediaType,
            size: d.size,
            status: d.status === "processing" ? "failed" : d.status,
            error: d.status === "processing" ? "still processing when the backup was taken" : d.error,
            graphSource: d.graphSource,
            createdAt: d.createdAt.toISOString(),
            ...(d.blobKey ? {} : { legacyText: d.text, legacyGraph: d.graph ?? null }),
          })),
      })),
      notes: noteRows.map((n) => ({ ...n, createdAt: n.createdAt.toISOString(), updatedAt: n.updatedAt.toISOString() })),
      noteLinks: links.map((l) => ({ sourceId: l.sourceId, targetId: l.targetId, targetTitle: l.targetTitle, kind: l.kind })),
      noteTags: tags.map((t) => ({ noteId: t.noteId, tag: t.tag })),
      noteYdocs: ydocs.map((y) => ({ noteId: y.noteId, state: y.state })),
      resourceStores: stores.map((s) => ({ id: s.id, kind: s.kind, name: s.name, config: s.config })),
      profiles,
    };
  }

  async secrets(workspaceId: string): Promise<WorkspaceSecrets> {
    const key = this.secretKey;
    if (!key) throw new Error("secrets cannot be read without SECRET_KEY on this server");
    const open = (value: string) => decryptSecret(value, key);
    const db = this.db;
    const [ws] = await db.select({ openrouter: workspaces.openrouterKeyEncrypted }).from(workspaces).where(eq(workspaces.id, workspaceId));
    const projectIds = (await db.select({ id: projects.id }).from(projects).where(eq(projects.workspaceId, workspaceId))).map((p) => p.id);
    const [secretRows, keyRows] = projectIds.length
      ? await Promise.all([
          db.select().from(secrets).where(inArray(secrets.projectId, projectIds)),
          db.select().from(projectKeys).where(inArray(projectKeys.projectId, projectIds)),
        ])
      : [[], []];
    const hosts = await db.select().from(sshHosts).where(eq(sshHosts.workspaceId, workspaceId));
    const connections = await db.select().from(databaseConnections).where(eq(databaseConnections.workspaceId, workspaceId));
    const stores = await db
      .select({ id: resourceStores.id, secret: resourceStores.secretEncrypted })
      .from(resourceStores)
      .where(and(eq(resourceStores.workspaceId, workspaceId), isNotNull(resourceStores.secretEncrypted)));
    return {
      openrouterKey: ws?.openrouter ? open(ws.openrouter) : null,
      projectSecrets: secretRows.map((s) => ({ projectId: s.projectId, key: s.key, value: open(s.valueEncrypted) })),
      projectKeys: keyRows.map((k) => ({ projectId: k.projectId, name: k.name, value: open(k.valueEncrypted), tags: k.tags, url: k.url })),
      sshHosts: hosts.map((h) => ({
        name: h.name,
        host: h.host,
        port: h.port,
        username: h.username,
        authMethod: h.authMethod,
        secret: open(h.secretEncrypted),
        passphrase: h.passphraseEncrypted ? open(h.passphraseEncrypted) : null,
        hostKeySha256: h.hostKeySha256,
      })),
      databaseConnections: connections.map((c) => ({
        name: c.name,
        engine: c.engine,
        host: c.host,
        port: c.port,
        username: c.username,
        password: open(c.passwordEncrypted),
        database: c.database,
      })),
      resourceStoreSecrets: stores.filter((s) => s.secret).map((s) => ({ storeId: s.id, secret: open(s.secret) })),
    };
  }
}
