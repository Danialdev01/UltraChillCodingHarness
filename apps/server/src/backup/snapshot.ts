/**
 * What a `.ucchws` carries besides files (plan10 H1), as the export reads it
 * from the catalog and the import writes it back. Ids here are the source
 * install's; the import gives everything new ones and remaps references.
 */

export interface WorkspaceSnapshot {
  workspace: {
    id: string;
    slug: string;
    name: string;
    logo: string | null;
    /** Absent in backups made before a logo could have a background. */
    logoBackground?: string | null;
    kind: string;
    credentialPolicy: string;
    agentSettings: unknown;
    redundancy: string;
  };
  /** By email: accounts differ between installs. */
  members: { email: string | null; login: string; role: string; canCreateProject: boolean | null; canCreateSession: boolean | null }[];
  projects: ProjectSnapshot[];
  knowledgeBases: KnowledgeBaseSnapshot[];
  notes: NoteSnapshot[];
  noteLinks: { sourceId: string; targetId: string | null; targetTitle: string; kind: string }[];
  noteTags: { noteId: string; tag: string }[];
  /** Yjs states, base64: notes/ydocs/<note>.bin in the archive. */
  noteYdocs: { noteId: string; state: Uint8Array }[];
  /** S3 stores: their config, never their secret key (that is in secrets.enc). */
  resourceStores: { id: string; kind: string; name: string; config: unknown }[];
  /** The workspace's own agent sign-ins, by label: never a token. */
  profiles: { provider: string; label: string; context: string }[];
}

export interface ProjectSnapshot {
  id: string;
  name: string;
  repoUrl: string | null;
  defaultBranch: string;
  sessionBranches: boolean;
  autoPushBase: boolean;
  deleteBranchOnSettle: boolean;
  /** Absent in archives from before the setting: on. */
  doneGate?: boolean;
  stack: string;
  previewPort: number | null;
  previewStaticDir: string | null;
  publicSlug: string | null;
  publicEnabled: boolean;
  taskAgentProvider: string | null;
  taskAgentModel: string | null;
  taskAutoRun: unknown;
  requiredContext: string | null;
  ompTrusted: boolean;
  deliberation: unknown;
  /** The git account's name only: accounts are per person and are linked again after an import. */
  gitAccount: string | null;
}

export interface KnowledgeBaseSnapshot {
  id: string;
  name: string;
  description: string;
  documents: KnowledgeDocumentSnapshot[];
}

export interface KnowledgeDocumentSnapshot {
  id: string;
  name: string;
  mediaType: string;
  size: number;
  status: string;
  error: string | null;
  graphSource: string | null;
  createdAt: string;
  /** For a document from before plan10 F1, whose text is still in its row: written out as a blob. */
  legacyText?: string;
  legacyGraph?: unknown;
}

export interface NoteSnapshot {
  id: string;
  /** The project it belongs to, or null for a workspace note. */
  projectId: string | null;
  parentId: string | null;
  title: string;
  icon: string | null;
  cover: string | null;
  content: unknown;
  position: number;
  createdAt: string;
  updatedAt: string;
}

/** Everything secret in a workspace, decrypted on main and sealed under the passphrase (H2). */
export interface WorkspaceSecrets {
  openrouterKey: string | null;
  projectSecrets: { projectId: string; key: string; value: string }[];
  projectKeys: { projectId: string; name: string; value: string; tags: string[]; url: string | null }[];
  sshHosts: { name: string; host: string; port: number; username: string; authMethod: string; secret: string; passphrase: string | null; hostKeySha256: string | null }[];
  databaseConnections: { name: string; engine: string; host: string; port: number; username: string; password: string; database: string | null }[];
  resourceStoreSecrets: { storeId: string; secret: string }[];
}

export const EMPTY_SECRETS: WorkspaceSecrets = {
  openrouterKey: null,
  projectSecrets: [],
  projectKeys: [],
  sshHosts: [],
  databaseConnections: [],
  resourceStoreSecrets: [],
};

/** What the import could not bring back, for the checklist it answers with. */
export interface ImportReport {
  workspaceId: string;
  workspaceHash: string;
  workspaceName: string;
  projects: { name: string; projectId: string | null; repoUrl: string | null; status: "cloning" | "empty" | "failed"; error?: string; gitAccount: string | null }[];
  members: { email: string; outcome: "added" | "invited" | "skipped"; reason?: string }[];
  knowledgeDocuments: number;
  notes: number;
  resourceFiles: number;
  secrets: "restored" | "skipped_no_passphrase" | "none_in_backup";
  /** Everything left out, in words. */
  skipped: string[];
}
