import { join } from "node:path";
import type { Writable } from "node:stream";
import { createReadStream, readdir, stat } from "@ucch/workspace-fs/fs";
import type { BackupSource } from "./source.js";
import type { WorkspaceSnapshot } from "./snapshot.js";
import { sealSecrets, UCCHWS_FORMAT, UCCHWS_VERSION, ZipWriter, type Manifest } from "./ucchws.js";

/**
 * Writes one workspace as a `.ucchws` (plan10 H1).
 *
 * The catalog parts come from `source`; the files -- knowledge originals and
 * blobs, the built-in resource store -- are read through workspace storage,
 * so a workspace on a headless node streams from that node through main
 * without main keeping a copy. Nothing from a project checkout, worktree or
 * upload is ever read.
 */

export interface ExportOptions {
  source: BackupSource;
  /** Main's `WORKSPACE_ROOT`: paths under it route to the workspace's node. */
  workspaceRoot: string;
  workspaceId: string;
  out: Writable;
  /** With one, secrets are sealed into `secrets.enc`; without, left out. */
  passphrase?: string | null;
  ucchVersion: string;
  sourceNode: { id: string; name: string };
  /** scrypt cost; tests lower it. */
  scryptN?: number;
  now?: () => Date;
}

export interface ExportResult {
  manifest: Manifest;
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    (s) => s.isFile(),
    () => false,
  );
}

/** Every file under a folder, relative to it, `/`-separated; symlinks are left out. */
async function* walk(root: string, rel = ""): AsyncGenerator<string> {
  let entries: { name: string; isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }[];
  try {
    entries = (await readdir(join(root, rel), { withFileTypes: true })) as never;
  } catch (e) {
    if ((e as { code?: string }).code === "ENOENT") return;
    throw e;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) yield* walk(root, child);
    else if (entry.isFile()) yield child;
  }
}

export async function exportWorkspace(options: ExportOptions): Promise<ExportResult> {
  const snapshot = await options.source.snapshot(options.workspaceId);
  if (!snapshot) throw new Error("no such workspace");
  const zip = new ZipWriter(options.out);
  const { workspace } = snapshot;

  await zip.add(
    "workspace.json",
    JSON.stringify(
      {
        ...workspace,
        members: snapshot.members,
        knowledgeBases: snapshot.knowledgeBases.map(({ id, name, description }) => ({ id, name, description })),
      },
      null,
      2,
    ),
  );
  await zip.add("projects.json", JSON.stringify(snapshot.projects, null, 2));
  await zip.add("stores.json", JSON.stringify(snapshot.resourceStores, null, 2));
  await zip.add("profiles.json", JSON.stringify(snapshot.profiles, null, 2));

  // Knowledge: per base, the documents' metadata, originals and blobs.
  let documents = 0;
  for (const base of snapshot.knowledgeBases) {
    const dir = join(options.workspaceRoot, ".knowledge", base.id);
    const listed: WorkspaceSnapshot["knowledgeBases"][number]["documents"] = [];
    for (const doc of base.documents) {
      const { legacyText, legacyGraph, ...meta } = doc;
      listed.push(meta);
      const original = join(dir, doc.id);
      if (await exists(original)) await zip.add(`knowledge/${base.id}/originals/${doc.id}`, createReadStream(original));
      const text = join(dir, "blobs", `${doc.id}.txt`);
      if (await exists(text)) await zip.add(`knowledge/${base.id}/blobs/${doc.id}.txt`, createReadStream(text));
      else if (legacyText !== undefined) await zip.add(`knowledge/${base.id}/blobs/${doc.id}.txt`, legacyText);
      const graph = join(dir, "blobs", `${doc.id}.graph.json`);
      if (await exists(graph)) await zip.add(`knowledge/${base.id}/blobs/${doc.id}.graph.json`, createReadStream(graph));
      else if (legacyGraph) await zip.add(`knowledge/${base.id}/blobs/${doc.id}.graph.json`, JSON.stringify(legacyGraph));
      documents++;
    }
    await zip.add(`knowledge/${base.id}/documents.json`, JSON.stringify(listed, null, 2));
  }

  // Notes: rows, links and tags as JSON; each Yjs state as its own binary entry.
  await zip.add("notes/notes.json", JSON.stringify({ notes: snapshot.notes, links: snapshot.noteLinks, tags: snapshot.noteTags }, null, 2));
  for (const ydoc of snapshot.noteYdocs) await zip.add(`notes/ydocs/${ydoc.noteId}.bin`, Buffer.from(ydoc.state));

  // Resources: the built-in store, file by file.
  let resources = 0;
  const resourcesRoot = join(options.workspaceRoot, ".resources", workspace.id);
  for await (const rel of walk(resourcesRoot)) {
    await zip.add(`resources/${rel}`, createReadStream(join(resourcesRoot, rel)));
    resources++;
  }

  let secrets: Manifest["secrets"] = "omitted";
  if (options.passphrase) {
    const plain = await options.source.secrets(options.workspaceId);
    await zip.add("secrets.enc", JSON.stringify(await sealSecrets(plain, options.passphrase, options.scryptN ? { N: options.scryptN } : {})));
    secrets = "included";
  }

  const manifest: Manifest = {
    format: UCCHWS_FORMAT,
    formatVersion: UCCHWS_VERSION,
    exportedAt: (options.now ?? (() => new Date()))().toISOString(),
    ucchVersion: options.ucchVersion,
    sourceNode: options.sourceNode,
    workspace: { id: workspace.id, slug: workspace.slug, name: workspace.name },
    counts: {
      members: snapshot.members.length,
      projects: snapshot.projects.length,
      knowledgeBases: snapshot.knowledgeBases.length,
      documents,
      notes: snapshot.notes.length,
      resources,
      resourceStores: snapshot.resourceStores.length,
    },
    secrets,
    files: [...zip.files],
  };
  await zip.add("manifest.json", JSON.stringify(manifest, null, 2), { listed: false });
  await zip.finish();
  return { manifest };
}
