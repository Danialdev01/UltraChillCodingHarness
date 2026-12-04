import { randomUUID } from "node:crypto";
import type { ImportSink } from "../../apps/server/src/backup/import.js";
import type { BackupSource } from "../../apps/server/src/backup/source.js";
import type { WorkspaceSecrets, WorkspaceSnapshot } from "../../apps/server/src/backup/snapshot.js";
import type { Harness } from "./harness.js";

/** One workspace's rows and secrets, and an import sink in memory, for the backup tests (plan10 H). */

export const W = "88888888-8888-4888-8888-888888888881";
export const P = "88888888-8888-4888-8888-888888888882";
export const KB = "88888888-8888-4888-8888-888888888883";
export const DOC = "88888888-8888-4888-8888-888888888884";
export const NOTE_ROOT = "88888888-8888-4888-8888-888888888885";
export const NOTE_CHILD = "88888888-8888-4888-8888-888888888886";
export const PNOTE = "88888888-8888-4888-8888-888888888887";
export const STORE = "88888888-8888-4888-8888-888888888888";

export const snapshot: WorkspaceSnapshot = {
  workspace: { id: W, slug: "acme", name: "Acme", logo: "data:image/png;base64,AA==", kind: "project", credentialPolicy: "workspace", agentSettings: { autoHandoff: true }, redundancy: "none" },
  members: [
    { email: "owner@example.com", login: "owner", role: "owner", canCreateProject: null, canCreateSession: null },
    { email: "dev@example.com", login: "dev", role: "member", canCreateProject: false, canCreateSession: null },
    { email: "new@example.com", login: "new", role: "viewer", canCreateProject: null, canCreateSession: null },
  ],
  projects: [
    {
      id: P,
      name: "site",
      repoUrl: "https://github.com/acme/site.git",
      defaultBranch: "trunk",
      sessionBranches: true,
      autoPushBase: false,
      deleteBranchOnSettle: true,
      stack: "nextjs",
      previewPort: 3000,
      previewStaticDir: null,
      publicSlug: "site-abc123",
      publicEnabled: true,
      taskAgentProvider: "claude",
      taskAgentModel: null,
      taskAutoRun: null,
      requiredContext: "work",
      ompTrusted: false,
      deliberation: null,
      gitAccount: "acme-bot",
    },
  ],
  knowledgeBases: [
    {
      id: KB,
      name: "Specs",
      description: "product specs",
      documents: [{ id: DOC, name: "spec.pdf", mediaType: "application/pdf", size: 9, status: "ready", error: null, graphSource: "model", createdAt: "2026-12-01T00:00:00.000Z" }],
    },
  ],
  notes: [
    { id: NOTE_CHILD, projectId: null, parentId: NOTE_ROOT, title: "Plan", icon: null, cover: null, content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "ship it" }] }] }, position: 0, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" },
    { id: NOTE_ROOT, projectId: null, parentId: null, title: "Acme", icon: null, cover: null, content: { type: "doc", content: [] }, position: 0, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" },
    { id: PNOTE, projectId: P, parentId: null, title: "site", icon: null, cover: null, content: { type: "doc", content: [] }, position: 0, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" },
  ],
  noteLinks: [{ sourceId: NOTE_CHILD, targetId: NOTE_ROOT, targetTitle: "Acme", kind: "mention" }],
  noteTags: [{ noteId: NOTE_CHILD, tag: "roadmap" }],
  noteYdocs: [{ noteId: NOTE_CHILD, state: new Uint8Array([1, 2, 3, 4]) }],
  resourceStores: [{ id: STORE, kind: "s3", name: "Bucket", config: { endpoint: null, region: "eu", bucket: "b", prefix: "", forcePathStyle: false, accessKeyId: "AK" } }],
  profiles: [{ provider: "claude", label: "Team", context: "work" }],
};

export const secrets: WorkspaceSecrets = {
  openrouterKey: "sk-or-workspace",
  projectSecrets: [{ projectId: P, key: "DATABASE_URL", value: "postgres://secret" }],
  projectKeys: [],
  sshHosts: [{ name: "prod", host: "1.2.3.4", port: 22, username: "deploy", authMethod: "password", secret: "hunter2", passphrase: null, hostKeySha256: null }],
  databaseConnections: [],
  resourceStoreSecrets: [{ storeId: STORE, secret: "s3-secret-key" }],
};

export const source: BackupSource = { snapshot: async (id) => (id === W ? snapshot : null), secrets: async () => secrets };

/** The import's writes, in memory; workspaces and bases are registered with the harness so their paths route. */
export class MemorySink implements ImportSink {
  constructor(private readonly h: Harness) {}

  workspaces = new Map<string, { name: string; primaryNodeId: string; settings?: unknown; openrouterKey?: string | null }>();
  members: { email: string; role: string }[] = [];
  projects: { workspaceId: string; snapshot: { name: string; repoUrl: string | null } }[] = [];
  bases: { id: string; name: string }[] = [];
  documents: Parameters<ImportSink["createKnowledgeDocument"]>[0][] = [];
  notes: Parameters<ImportSink["insertNote"]>[0][] = [];
  links: { sourceId: string; targetId: string | null }[] = [];
  tags: { noteId: string; tag: string }[] = [];
  ydocs = new Map<string, Buffer>();
  stores: { name: string; secret: string }[] = [];
  restored: Parameters<ImportSink["restoreSecrets"]>[2] | null = null;
  imports: { sourceWorkspaceId: string; exportedAt: string; workspaceId: string }[] = [];
  deleted: string[] = [];

  async previousImport(sourceWorkspaceId: string, exportedAt: string) {
    const hit = this.imports.find((i) => i.sourceWorkspaceId === sourceWorkspaceId && i.exportedAt === exportedAt && this.workspaces.has(i.workspaceId));
    return hit ? { id: hit.workspaceId, name: this.workspaces.get(hit.workspaceId)!.name } : null;
  }
  async deleteWorkspace(id: string) {
    this.deleted.push(id);
    this.workspaces.delete(id);
  }
  async createWorkspace(input: { name: string; primaryNodeId: string }) {
    const id = randomUUID();
    this.workspaces.set(id, { name: input.name, primaryNodeId: input.primaryNodeId });
    this.h.store.addWorkspace(id, { primaryNodeId: input.primaryNodeId });
    return { id, hash: id.slice(0, 12), name: input.name };
  }
  async updateWorkspace(id: string, patch: { agentSettings: unknown; openrouterKey?: string | null }) {
    Object.assign(this.workspaces.get(id)!, { settings: patch.agentSettings, openrouterKey: patch.openrouterKey ?? null });
  }
  async addMember(_w: string, _a: string, email: string, role: string) {
    this.members.push({ email, role });
    return { outcome: email === "dev@example.com" ? ("added" as const) : ("invited" as const) };
  }
  async emailOf() {
    return "owner@example.com";
  }
  async createProject(workspaceId: string, _u: string, p: { name: string; repoUrl: string | null }) {
    const projectId = randomUUID();
    this.projects.push({ workspaceId, snapshot: p });
    this.h.store.owners.set(`project:${projectId}`, workspaceId);
    return { projectId, status: "cloning" as const };
  }
  async createKnowledgeBase(workspaceId: string, _u: string, base: { name: string }) {
    const id = randomUUID();
    this.bases.push({ id, name: base.name });
    this.h.store.owners.set(`kbase:${id}`, workspaceId);
    return id;
  }
  async createKnowledgeDocument(row: Parameters<ImportSink["createKnowledgeDocument"]>[0]) {
    this.documents.push(row);
  }
  async insertNote(row: Parameters<ImportSink["insertNote"]>[0]) {
    this.notes.push(row);
    return row.id;
  }
  async insertNoteLinks(rows: { sourceId: string; targetId: string | null; targetTitle: string; kind: string }[]) {
    this.links.push(...rows);
  }
  async insertNoteTags(rows: { noteId: string; tag: string }[]) {
    this.tags.push(...rows);
  }
  async insertNoteYdoc(noteId: string, state: Buffer) {
    this.ydocs.set(noteId, state);
  }
  async createResourceStore(_w: string, _u: string, store: { name: string; secret: string }) {
    this.stores.push(store);
  }
  async restoreSecrets(_w: string, _u: string, s: Parameters<ImportSink["restoreSecrets"]>[2]) {
    this.restored = s;
  }
  async recordImport(input: { workspaceId: string; manifest: { workspace: { id: string }; exportedAt: string } }) {
    this.imports.push({ sourceWorkspaceId: input.manifest.workspace.id, exportedAt: input.manifest.exportedAt, workspaceId: input.workspaceId });
  }
}

