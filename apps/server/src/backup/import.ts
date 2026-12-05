import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createWriteStream, mkdir } from "@ucch/workspace-fs/fs";
import type { ImportReport, KnowledgeDocumentSnapshot, NoteSnapshot, ProjectSnapshot, WorkspaceSecrets, WorkspaceSnapshot } from "./snapshot.js";
import { openSecrets, SealedSecrets, ZipReader, type Manifest } from "./ucchws.js";

/**
 * Brings a `.ucchws` back as a new workspace (plan10 H3), on any server.
 *
 *   1. the manifest and every checksum are checked before anything is made;
 *   2. the workspace, projects, knowledge bases, documents and notes get new
 *      ids, and every reference between them is remapped;
 *   3. members are matched by email; anyone without an account is invited;
 *   4. knowledge and resource files are written to the target server;
 *   5. each project is cloned again from its repository;
 *   6. secrets come back only with the passphrase.
 *
 * Importing the same file again is noticed (same source workspace and
 * export time): the caller decides to replace the earlier import or keep both.
 */

export interface ImportSink {
  previousImport(sourceWorkspaceId: string, exportedAt: string): Promise<{ id: string; name: string } | null>;
  deleteWorkspace(workspaceId: string): Promise<void>;
  createWorkspace(input: { userId: string; name: string; kind: string; primaryNodeId: string; secondaryNodeId: string | null }): Promise<{ id: string; hash: string; name: string }>;
  updateWorkspace(workspaceId: string, patch: { logo: string | null; logoBackground?: string | null; credentialPolicy: string; agentSettings: unknown; openrouterKey?: string | null }): Promise<void>;
  /** Adds an account by email, or invites the address. */
  addMember(workspaceId: string, actorId: string, email: string, role: string): Promise<{ outcome: "added" | "invited" | "skipped"; reason?: string }>;
  /** The importer's own email, so they are not invited to their own workspace. */
  emailOf(userId: string): Promise<string | null>;
  createProject(workspaceId: string, userId: string, project: ProjectSnapshot): Promise<{ projectId: string | null; status: "cloning" | "empty" | "failed"; error?: string }>;
  createKnowledgeBase(workspaceId: string, userId: string, base: { name: string; description: string }): Promise<string>;
  createKnowledgeDocument(row: KnowledgeDocumentSnapshot & { id: string; baseId: string; createdBy: string; storageNodeId: string; blobKey: string | null }): Promise<void>;
  /** Notes in parent-first order, ids already new; a root note may merge into an existing root: the id it ended up with comes back. */
  insertNote(row: Omit<NoteSnapshot, "projectId"> & { owner: { projectId: string } | { workspaceId: string } }): Promise<string>;
  insertNoteLinks(rows: { sourceId: string; targetId: string | null; targetTitle: string; kind: string }[]): Promise<void>;
  insertNoteTags(rows: { noteId: string; tag: string }[]): Promise<void>;
  insertNoteYdoc(noteId: string, state: Buffer): Promise<void>;
  createResourceStore(workspaceId: string, userId: string, store: { kind: string; name: string; config: unknown; secret: string }): Promise<void>;
  restoreSecrets(workspaceId: string, userId: string, secrets: Omit<WorkspaceSecrets, "openrouterKey" | "resourceStoreSecrets">): Promise<void>;
  recordImport(input: { userId: string; workspaceId: string; manifest: Manifest; report: ImportReport }): Promise<void>;
}

export class DuplicateImportError extends Error {
  readonly code = "DUPLICATE_IMPORT";
  constructor(readonly existing: { id: string; name: string }) {
    super(`This backup was already imported as “${existing.name}”. Replace that workspace, or keep both.`);
  }
}

export interface ImportOptions {
  file: string;
  sink: ImportSink;
  userId: string;
  workspaceRoot: string;
  targetNodeId: string;
  secondaryNodeId?: string | null;
  passphrase?: string | null;
  nameOverride?: string | null;
  /** What to do when the same backup was imported before. */
  onDuplicate?: "replace" | "keep_both";
  /** Called once the workspace row exists: placement caches must learn about it. */
  onWorkspaceCreated?: (workspaceId: string) => void;
}

/** Parents before children, so every insert finds its parent. */
function parentFirst(rows: NoteSnapshot[]): NoteSnapshot[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const out: NoteSnapshot[] = [];
  const seen = new Set<string>();
  const visit = (r: NoteSnapshot, depth: number) => {
    if (seen.has(r.id) || depth > 10_000) return;
    const parent = r.parentId ? byId.get(r.parentId) : undefined;
    if (parent) visit(parent, depth + 1);
    seen.add(r.id);
    out.push(r);
  };
  for (const r of rows) visit(r, 0);
  return out;
}

async function writeEntry(reader: ZipReader, name: string, path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await pipeline(await reader.stream(name), createWriteStream(path));
}

/** Checks a file without importing it: what the import page shows before the button. */
export async function inspectBackup(file: string): Promise<{ manifest: Manifest; hasSecrets: boolean }> {
  const reader = await ZipReader.open(file);
  const manifest = await reader.verify();
  return { manifest, hasSecrets: reader.has("secrets.enc") };
}

export async function importWorkspace(options: ImportOptions): Promise<ImportReport> {
  const { sink, userId } = options;
  const reader = await ZipReader.open(options.file);
  const manifest = await reader.verify();

  const previous = await sink.previousImport(manifest.workspace.id, manifest.exportedAt);
  if (previous && !options.onDuplicate) throw new DuplicateImportError(previous);

  // Secrets are opened first: a wrong passphrase stops the import before anything is made.
  let secrets: WorkspaceSecrets | null = null;
  let secretsOutcome: ImportReport["secrets"] = "none_in_backup";
  if (reader.has("secrets.enc")) {
    if (options.passphrase) {
      const sealed = SealedSecrets.parse(await reader.json("secrets.enc"));
      secrets = await openSecrets<WorkspaceSecrets>(sealed, options.passphrase);
      secretsOutcome = "restored";
    } else secretsOutcome = "skipped_no_passphrase";
  }

  if (previous && options.onDuplicate === "replace") await sink.deleteWorkspace(previous.id);

  type WorkspaceFile = WorkspaceSnapshot["workspace"] & { members: WorkspaceSnapshot["members"]; knowledgeBases: { id: string; name: string; description: string }[] };
  const ws = await reader.json<WorkspaceFile>("workspace.json");
  const projectsIn = reader.has("projects.json") ? await reader.json<ProjectSnapshot[]>("projects.json") : [];
  const storesIn = reader.has("stores.json") ? await reader.json<WorkspaceSnapshot["resourceStores"]>("stores.json") : [];
  const profilesIn = reader.has("profiles.json") ? await reader.json<WorkspaceSnapshot["profiles"]>("profiles.json") : [];
  const skipped: string[] = [];

  const created = await sink.createWorkspace({
    userId,
    name: (options.nameOverride?.trim() || ws.name).slice(0, 100),
    kind: ws.kind === "session" ? "session" : "project",
    primaryNodeId: options.targetNodeId,
    secondaryNodeId: options.secondaryNodeId ?? null,
  });
  options.onWorkspaceCreated?.(created.id);
  await sink.updateWorkspace(created.id, {
    logo: ws.logo,
    logoBackground: ws.logoBackground ?? null,
    credentialPolicy: ws.credentialPolicy,
    agentSettings: ws.agentSettings ?? {},
    ...(secrets?.openrouterKey ? { openrouterKey: secrets.openrouterKey } : {}),
  });

  const report: ImportReport = {
    workspaceId: created.id,
    workspaceHash: created.hash,
    workspaceName: created.name,
    projects: [],
    members: [],
    knowledgeDocuments: 0,
    notes: 0,
    resourceFiles: 0,
    secrets: secretsOutcome,
    skipped,
  };

  // Members, by email. The importer owns the new workspace already.
  const own = (await sink.emailOf(userId))?.toLowerCase() ?? null;
  for (const member of ws.members ?? []) {
    if (!member.email) {
      report.members.push({ email: member.login, outcome: "skipped", reason: "no email address to match" });
      continue;
    }
    if (member.email === own) continue;
    const role = member.role === "owner" ? "admin" : member.role;
    report.members.push({ email: member.email, ...(await sink.addMember(created.id, userId, member.email, role)) });
  }

  // Projects: new rows, cloned again from their repositories.
  const projectIds = new Map<string, string>();
  for (const project of projectsIn) {
    const result = await sink.createProject(created.id, userId, project);
    if (result.projectId) projectIds.set(project.id, result.projectId);
    report.projects.push({ name: project.name, projectId: result.projectId, repoUrl: project.repoUrl, status: result.status, ...(result.error ? { error: result.error } : {}), gitAccount: project.gitAccount });
  }

  // Knowledge: bases and documents with new ids; originals and blobs onto the target server.
  for (const base of ws.knowledgeBases ?? []) {
    const baseId = await sink.createKnowledgeBase(created.id, userId, { name: base.name, description: base.description });
    const docsFile = `knowledge/${base.id}/documents.json`;
    const docs = reader.has(docsFile) ? await reader.json<KnowledgeDocumentSnapshot[]>(docsFile) : [];
    const dir = join(options.workspaceRoot, ".knowledge", baseId);
    for (const doc of docs) {
      const id = randomUUID();
      const from = `knowledge/${base.id}`;
      if (reader.has(`${from}/originals/${doc.id}`)) await writeEntry(reader, `${from}/originals/${doc.id}`, join(dir, id));
      const hasText = reader.has(`${from}/blobs/${doc.id}.txt`);
      if (hasText) await writeEntry(reader, `${from}/blobs/${doc.id}.txt`, join(dir, "blobs", `${id}.txt`));
      if (reader.has(`${from}/blobs/${doc.id}.graph.json`)) await writeEntry(reader, `${from}/blobs/${doc.id}.graph.json`, join(dir, "blobs", `${id}.graph.json`));
      await sink.createKnowledgeDocument({
        ...doc,
        id,
        baseId,
        createdBy: userId,
        storageNodeId: options.targetNodeId,
        blobKey: hasText ? id : null,
        ...(hasText ? {} : { status: doc.status === "ready" ? "failed" : doc.status, error: doc.error ?? "its text was not in the backup" }),
      });
      report.knowledgeDocuments++;
    }
  }

  // Notes: new ids, owners remapped; links and tags follow; Yjs states as they were.
  if (reader.has("notes/notes.json")) {
    const data = await reader.json<{ notes: NoteSnapshot[]; links: WorkspaceSnapshot["noteLinks"]; tags: WorkspaceSnapshot["noteTags"] }>("notes/notes.json");
    const noteIds = new Map<string, string>();
    let orphaned = 0;
    for (const note of parentFirst(data.notes)) {
      const projectId = note.projectId ? projectIds.get(note.projectId) : null;
      if (note.projectId && !projectId) {
        orphaned++;
        continue;
      }
      const parentId = note.parentId ? noteIds.get(note.parentId) : null;
      if (note.parentId && !parentId) {
        orphaned++;
        continue;
      }
      const { projectId: _p, ...rest } = note;
      const id = await sink.insertNote({ ...rest, id: randomUUID(), parentId: parentId ?? null, owner: projectId ? { projectId } : { workspaceId: created.id } });
      noteIds.set(note.id, id);
      report.notes++;
    }
    if (orphaned) skipped.push(`${orphaned} notes whose project could not be created`);
    await sink.insertNoteLinks(
      data.links.filter((l) => noteIds.has(l.sourceId)).map((l) => ({ ...l, sourceId: noteIds.get(l.sourceId)!, targetId: l.targetId ? (noteIds.get(l.targetId) ?? null) : null })),
    );
    await sink.insertNoteTags(data.tags.filter((t) => noteIds.has(t.noteId)).map((t) => ({ noteId: noteIds.get(t.noteId)!, tag: t.tag })));
    for (const [oldId, newId] of noteIds) {
      const name = `notes/ydocs/${oldId}.bin`;
      if (reader.has(name)) await sink.insertNoteYdoc(newId, await reader.buffer(name));
    }
  }

  // The built-in resource store, onto the target server.
  const resourcesRoot = join(options.workspaceRoot, ".resources", created.id);
  for (const name of reader.names()) {
    if (!name.startsWith("resources/")) continue;
    await writeEntry(reader, name, join(resourcesRoot, name.slice("resources/".length)));
    report.resourceFiles++;
  }

  // S3 stores need their secret key: only with the passphrase.
  for (const store of storesIn) {
    const secret = secrets?.resourceStoreSecrets.find((s) => s.storeId === store.id)?.secret;
    if (!secret) {
      skipped.push(`resource store “${store.name}”: its secret key is not in the backup; add it again`);
      continue;
    }
    await sink.createResourceStore(created.id, userId, { kind: store.kind, name: store.name, config: store.config, secret });
  }

  if (secrets) {
    const keep = <T extends { projectId: string }>(rows: T[]) => rows.filter((r) => projectIds.has(r.projectId)).map((r) => ({ ...r, projectId: projectIds.get(r.projectId)! }));
    await sink.restoreSecrets(created.id, userId, {
      projectSecrets: keep(secrets.projectSecrets),
      projectKeys: keep(secrets.projectKeys),
      sshHosts: secrets.sshHosts,
      databaseConnections: secrets.databaseConnections,
    });
  } else if (secretsOutcome === "skipped_no_passphrase") {
    skipped.push("secrets (project secrets, SSH hosts, database connections, S3 keys, the OpenRouter key): no passphrase was given");
  }
  for (const p of profilesIn) skipped.push(`sign-in “${p.label}” (${p.provider}): sign in again on this server`);
  for (const p of report.projects) if (p.gitAccount && p.repoUrl) skipped.push(`project “${p.name}”: link the git account “${p.gitAccount}” if the clone needs it`);

  await sink.recordImport({ userId, workspaceId: created.id, manifest, report });
  return report;
}
