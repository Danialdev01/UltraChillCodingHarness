import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { exportWorkspace } from "../../apps/server/src/backup/export.js";
import { DuplicateImportError, importWorkspace } from "../../apps/server/src/backup/import.js";
import { DOC, KB, MemorySink, NOTE_CHILD, P, W, source } from "./backup-fixtures.js";
import { WrongPassphraseError, ZipReader } from "../../apps/server/src/backup/ucchws.js";
import { createHarness, type Harness, type HarnessNode } from "./harness.js";

/**
 * Plan10 H1–H3: a workspace on one node exported to a `.ucchws` and brought
 * back on another, with new ids everywhere, its files on the new node, its
 * secrets only with the passphrase, and nothing from a project checkout.
 */

let h: Harness;
let vps1: HarnessNode;
let vps2: HarnessNode;
let file: string;

async function exportTo(path: string, passphrase: string | null): Promise<void> {
  const out = createWriteStream(path);
  await exportWorkspace({ source, workspaceRoot: h.mainRoot, workspaceId: W, out, passphrase, ucchVersion: "0.1.0", sourceNode: { id: vps1.id, name: "vps-1" }, scryptN: 2 ** 12 });
  out.end();
  await finished(out);
}

beforeAll(async () => {
  h = await createHarness();
  vps1 = await h.addNode("vps-1");
  vps2 = await h.addNode("dokploy-2");
  h.store.addWorkspace(W, { primaryNodeId: vps1.id }, { projects: [P], kbases: [KB] });
  const root = vps1.node.config.workspaceRoot;
  // A project checkout with code: none of it may reach the backup.
  await mkdir(join(root, P, "src"), { recursive: true });
  await writeFile(join(root, P, "src", "index.ts"), "export const secretSauce = 1;");
  await mkdir(join(root, ".knowledge", KB, "blobs"), { recursive: true });
  await writeFile(join(root, ".knowledge", KB, DOC), "%PDF-1.7\n");
  await writeFile(join(root, ".knowledge", KB, "blobs", `${DOC}.txt`), "the spec text");
  await writeFile(join(root, ".knowledge", KB, "blobs", `${DOC}.graph.json`), '{"entities":[],"relations":[]}');
  await mkdir(join(root, ".resources", W, "brand"), { recursive: true });
  await writeFile(join(root, ".resources", W, "brand", "logo.svg"), "<svg/>");
  await writeFile(join(root, ".resources", W, "readme.md"), "# resources");
  file = join(vps1.dataDir, "..", "acme.ucchws");
  await exportTo(file, "correct horse");
});

afterAll(() => h.close());

describe("export (plan10 H1)", () => {
  it("is a zip any tool opens, with verified checksums and no project code", async () => {
    const listed = execFileSync("python3", ["-c", "import zipfile,sys;z=zipfile.ZipFile(sys.argv[1]);assert z.testzip() is None;print('\\n'.join(sorted(z.namelist())))", file]).toString().trim().split("\n");
    expect(listed).toEqual([
      `knowledge/${KB}/blobs/${DOC}.graph.json`,
      `knowledge/${KB}/blobs/${DOC}.txt`,
      `knowledge/${KB}/documents.json`,
      `knowledge/${KB}/originals/${DOC}`,
      "manifest.json",
      `notes/notes.json`,
      `notes/ydocs/${NOTE_CHILD}.bin`,
      "profiles.json",
      "projects.json",
      "resources/brand/logo.svg",
      "resources/readme.md",
      "secrets.enc",
      "stores.json",
      "workspace.json",
    ]);
    const reader = await ZipReader.open(file);
    const manifest = await reader.verify();
    expect(manifest).toMatchObject({ format: "ucchws", formatVersion: 1, workspace: { id: W, name: "Acme" }, secrets: "included", counts: { projects: 1, documents: 1, notes: 3, resources: 2 } });
    for (const f of manifest.files) {
      const body = await reader.buffer(f.path);
      expect(createHash("sha256").update(body).digest("hex")).toBe(f.sha256);
    }
    const everything = (await Promise.all(reader.names().map((n) => reader.buffer(n)))).map((b) => b.toString("latin1")).join("\n");
    expect(everything).not.toContain("secretSauce");
    // Secrets are sealed: no plaintext anywhere in the file.
    expect(everything).not.toContain("hunter2");
    expect(everything).not.toContain("postgres://secret");
    expect(JSON.parse((await reader.buffer("projects.json")).toString())[0]).toMatchObject({ repoUrl: "https://github.com/acme/site.git", gitAccount: "acme-bot" });
  });

  it("leaves secrets out without a passphrase, and says so", async () => {
    const bare = join(vps1.dataDir, "..", "bare.ucchws");
    await exportTo(bare, null);
    const reader = await ZipReader.open(bare);
    expect((await reader.verify()).secrets).toBe("omitted");
    expect(reader.has("secrets.enc")).toBe(false);
  });
});

describe("import (plan10 H2, H3)", () => {
  it("refuses a wrong passphrase before creating anything", async () => {
    const sink = new MemorySink(h);
    await expect(importWorkspace({ file, sink, userId: "u1", workspaceRoot: h.mainRoot, targetNodeId: vps2.id, passphrase: "wrong" })).rejects.toBeInstanceOf(WrongPassphraseError);
    expect(sink.workspaces.size).toBe(0);
  });

  it("restores onto another node with new ids, files there, secrets with the passphrase", async () => {
    const sink = new MemorySink(h);
    const report = await importWorkspace({ file, sink, userId: "u1", workspaceRoot: h.mainRoot, targetNodeId: vps2.id, passphrase: "correct horse" });
    const ws = report.workspaceId;
    expect(ws).not.toBe(W);
    expect(sink.workspaces.get(ws)).toMatchObject({ name: "Acme", primaryNodeId: vps2.id, settings: { autoHandoff: true }, openrouterKey: "sk-or-workspace" });
    // Members by email; the importer is not invited to their own workspace; an owner comes back as admin.
    expect(sink.members).toEqual([
      { email: "dev@example.com", role: "member" },
      { email: "new@example.com", role: "viewer" },
    ]);
    expect(report.members.map((m) => m.outcome)).toEqual(["added", "invited"]);
    expect(report.projects).toEqual([expect.objectContaining({ name: "site", status: "cloning", repoUrl: "https://github.com/acme/site.git" })]);

    // Knowledge on the new node, under the new ids; nothing on main.
    const base = sink.bases[0]!;
    const doc = sink.documents[0]!;
    expect(base.id).not.toBe(KB);
    expect(doc).toMatchObject({ baseId: base.id, name: "spec.pdf", status: "ready", storageNodeId: vps2.id, blobKey: doc.id });
    const root2 = vps2.node.config.workspaceRoot;
    expect(await readFile(join(root2, ".knowledge", base.id, doc.id), "utf8")).toBe("%PDF-1.7\n");
    expect(await readFile(join(root2, ".knowledge", base.id, "blobs", `${doc.id}.txt`), "utf8")).toBe("the spec text");
    expect(await readFile(join(root2, ".resources", ws, "brand", "logo.svg"), "utf8")).toBe("<svg/>");
    expect(await readdir(h.mainRoot)).toEqual([]);

    // Notes: parents first, remapped owners, links, tags and Yjs state follow.
    const [rootNote, child, projectNote] = [sink.notes.find((n) => n.title === "Acme")!, sink.notes.find((n) => n.title === "Plan")!, sink.notes.find((n) => n.title === "site")!];
    expect(sink.notes.indexOf(rootNote)).toBeLessThan(sink.notes.indexOf(child));
    expect(child.parentId).toBe(rootNote.id);
    expect(rootNote.owner).toEqual({ workspaceId: ws });
    expect(projectNote.owner).toEqual({ projectId: expect.not.stringMatching(P) });
    expect(sink.links).toEqual([expect.objectContaining({ sourceId: child.id, targetId: rootNote.id })]);
    expect(sink.tags).toEqual([{ noteId: child.id, tag: "roadmap" }]);
    expect([...sink.ydocs.get(child.id)!]).toEqual([1, 2, 3, 4]);

    // Secrets, remapped to the new project.
    expect(report.secrets).toBe("restored");
    expect(sink.restored?.projectSecrets).toEqual([{ projectId: projectNote.owner && (projectNote.owner as { projectId: string }).projectId, key: "DATABASE_URL", value: "postgres://secret" }]);
    expect(sink.restored?.sshHosts[0]?.secret).toBe("hunter2");
    expect(sink.stores).toEqual([expect.objectContaining({ name: "Bucket", secret: "s3-secret-key" })]);
    expect(report.skipped.join("\n")).toMatch(/sign in again/);

    // The same file again: noticed; replace or keep both.
    await expect(importWorkspace({ file, sink, userId: "u1", workspaceRoot: h.mainRoot, targetNodeId: vps2.id })).rejects.toBeInstanceOf(DuplicateImportError);
    const again = await importWorkspace({ file, sink, userId: "u1", workspaceRoot: h.mainRoot, targetNodeId: vps2.id, onDuplicate: "replace" });
    expect(sink.deleted).toEqual([ws]);
    expect(again.secrets).toBe("skipped_no_passphrase");
    expect(again.skipped.join("\n")).toMatch(/no passphrase/);
    expect(sink.stores).toHaveLength(1);
  });
});

describe("backup service (plan10 H4)", () => {
  type Row = import("../../apps/server/src/backup/service.js").BackupRow;
  const settings = { frequency: "daily" as const, time: "03:00", weekday: 0, target: "main", keep: 2 };

  async function service(target: string, now: { t: Date }) {
    const { BackupService } = await import("../../apps/server/src/backup/service.js");
    const rows: Row[] = [];
    const failures: string[] = [];
    const ws = { workspaceId: W, name: "Acme", slug: "acme", ownerUserId: "u1", primaryNodeId: vps1.id, settings: { ...settings, target }, passphrase: "saved pass" };
    const mainDir = join(vps1.dataDir, "..", `main-backups-${Math.random().toString(36).slice(2)}`);
    const svc = new BackupService({
      records: {
        insert: async (r) => {
          const row = { ...r, id: randomUUID(), createdAt: now.t };
          rows.push(row);
          return row;
        },
        list: async () => [...rows],
        get: async (id) => rows.find((r) => r.id === id) ?? null,
        remove: async (id) => void rows.splice(rows.findIndex((r) => r.id === id), 1),
        workspace: async () => ws,
        scheduled: async () => [ws],
      },
      source,
      targets: { mainDir, channel: (id) => h.registry.channel(id), bucket: async () => null },
      workspaceRoot: h.mainRoot,
      ucchVersion: "0.1.0",
      nodeName: async (id) => id,
      onFailure: (_w, e) => failures.push(e.message),
      now: () => now.t,
      scryptN: 2 ** 12,
    });
    return { svc, rows, failures, mainDir };
  }

  it("keeps a backup on another node, reads it back, and refuses the workspace's own node", async () => {
    const now = { t: new Date("2026-12-04T10:00:00Z") };
    const { svc, rows } = await service(`node:${vps2.id}`, now);
    const row = await svc.run(W, { trigger: "manual", userId: "u1" });
    expect(row).toMatchObject({ target: `node:${vps2.id}`, encrypted: true });
    const kept = join(vps2.dataDir, "backups", W, row.path);
    expect((await readFile(kept)).length).toBe(row.size);
    const back: Buffer[] = [];
    for await (const c of await svc.open(row)) back.push(c as Buffer);
    expect(createHash("sha256").update(Buffer.concat(back)).digest("hex")).toBe(row.sha256);
    await expect(svc.run(W, { trigger: "manual", userId: "u1", target: `node:${vps1.id}` })).rejects.toThrow(/only on the server the workspace lives on/);
    await svc.remove(row);
    expect(rows).toHaveLength(0);
    await expect(readFile(kept)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("runs once per slot, keeps the newest N, and reports a failure once", async () => {
    const now = { t: new Date("2026-12-01T03:30:00Z") };
    const { svc, rows, failures } = await service("main", now);
    for (let day = 1; day <= 4; day++) {
      now.t = new Date(`2026-12-0${day}T03:30:00Z`);
      await svc.tick();
      await svc.tick();
    }
    expect(rows.map((r) => r.createdAt.toISOString().slice(0, 10))).toEqual(["2026-12-03", "2026-12-04"]);
    expect(rows.every((r) => r.trigger === "schedule")).toBe(true);

    const offline = await service("node:gone", { t: new Date("2026-12-05T04:00:00Z") });
    await offline.svc.tick();
    await offline.svc.tick();
    expect(offline.failures).toHaveLength(1);
    expect(failures).toEqual([]);
  });
});

describe("node backup store (plan10 H4)", () => {
  it("refuses names that would climb out of backups/", async () => {
    await expect(h.registry.channel(vps2.id)!.call("backup.rm", { workspaceId: W, name: "../../etc.ucchws" })).rejects.toBeTruthy();
  });
});
