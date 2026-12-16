import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { and, eq, isNull } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDatabase,
  knowledgeBases,
  knowledgeDocuments,
  noteLinks,
  noteTags,
  noteYdocs,
  nodes,
  notes,
  projects,
  secrets,
  sshHosts,
  users,
  workspaceBackups,
  workspaceMembers,
  workspaces,
} from "@ucch/db";
import { encryptSecret, decryptSecret } from "../crypto.js";
import { WorkspaceService } from "../workspaces.js";
import { exportWorkspace } from "./export.js";
import { importWorkspace } from "./import.js";
import { DrizzleBackupRecords } from "./records.js";
import { BackupService } from "./service.js";
import { DrizzleImportSink } from "./sink.js";
import { DrizzleBackupSource } from "./source.js";
import { createHarness, type Harness, type HarnessNode } from "../../../../tests/nodes/harness.js";

/**
 * Plan10 H against a real Postgres: a workspace read from its rows, written
 * to a `.ucchws`, and imported as a new one with new ids on another node;
 * and the backup records the scheduler reads.
 *
 * Opt-in: needs `UCCH_TEST_DATABASE_URL` (see knowledge-blobs.db.test.ts).
 */

const ADMIN_URL = process.env.UCCH_TEST_DATABASE_URL;
const MIGRATIONS = fileURLToPath(new URL("../../../../packages/db/migrations", import.meta.url));
const KEY = randomBytes(32).toString("hex");

describe.skipIf(!ADMIN_URL)("workspace backup round trip in Postgres (plan10 H)", () => {
  const name = `ucch_h_${randomBytes(4).toString("hex")}`;
  let admin: postgres.Sql;
  let db: ReturnType<typeof createDatabase>;
  let h: Harness;
  let vps2: HarnessNode;
  let owner: string;
  let ws: string;
  let project: string;
  let file: string;

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1 });
    await admin.unsafe(`create database ${name}`);
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${name}`;
    const migrator = postgres(url.toString(), { max: 1, onnotice: () => {} });
    await migrate(drizzle(migrator), { migrationsFolder: MIGRATIONS });
    await migrator.end();
    db = createDatabase(url.toString(), { max: 4 });
    h = await createHarness();
    vps2 = await h.addNode("dokploy-2");
    await db.insert(nodes).values({ id: vps2.id, name: "dokploy-2" }).onConflictDoNothing();

    const [o] = await db.insert(users).values({ login: "owner", email: "owner@example.com" }).returning();
    const [dev] = await db.insert(users).values({ login: "dev", email: "dev@example.com" }).returning();
    owner = o!.id;
    const [w] = await db
      .insert(workspaces)
      .values({ ownerUserId: owner, name: "Acme", slug: "acme", hash: "hacme0000001", agentSettings: { autoHandoff: true } as never, openrouterKeyEncrypted: encryptSecret("sk-or-1", KEY) })
      .returning();
    ws = w!.id;
    await db.insert(workspaceMembers).values([
      { workspaceId: ws, userId: owner, role: "owner" },
      { workspaceId: ws, userId: dev!.id, role: "member", canCreateProject: false },
    ]);
    const [p] = await db.insert(projects).values({ hash: "hsite0000001", workspaceId: ws, userId: owner, name: "site", repoUrl: "https://github.com/acme/site.git", defaultBranch: "trunk", doneGate: false }).returning();
    project = p!.id;
    await db.insert(secrets).values({ projectId: project, key: "DATABASE_URL", valueEncrypted: encryptSecret("postgres://x", KEY) });
    await db.insert(sshHosts).values({ workspaceId: ws, name: "prod", host: "1.2.3.4", port: 22, username: "deploy", authMethod: "password", secretEncrypted: encryptSecret("hunter2", KEY) });
    const [base] = await db.insert(knowledgeBases).values({ workspaceId: ws, name: "Specs", createdBy: owner }).returning();
    const [doc] = await db.insert(knowledgeDocuments).values({ baseId: base!.id, name: "a.md", mediaType: "text/markdown", size: 5, status: "ready", text: "", blobKey: "x", storageNodeId: "local" }).returning();
    await db.update(knowledgeDocuments).set({ blobKey: doc!.id }).where(eq(knowledgeDocuments.id, doc!.id));
    const kdir = join(h.mainRoot, ".knowledge", base!.id);
    await mkdir(join(kdir, "blobs"), { recursive: true });
    await writeFile(join(kdir, doc!.id), "# hi\n");
    await writeFile(join(kdir, "blobs", `${doc!.id}.txt`), "hi");
    await mkdir(join(h.mainRoot, ".resources", ws), { recursive: true });
    await writeFile(join(h.mainRoot, ".resources", ws, "logo.svg"), "<svg/>");
    const [root] = await db.insert(notes).values({ workspaceId: ws, title: "Acme", content: { type: "doc", content: [] } as never }).returning();
    const [child] = await db.insert(notes).values({ workspaceId: ws, parentId: root!.id, title: "Plan", content: { type: "doc", content: [] } as never, searchText: "" }).returning();
    await db.insert(notes).values({ projectId: project, title: "site", content: { type: "doc", content: [] } as never });
    await db.insert(noteLinks).values({ sourceId: child!.id, targetId: root!.id, targetTitle: "Acme", kind: "mention" });
    await db.insert(noteTags).values({ noteId: child!.id, tag: "roadmap" });
    await db.insert(noteYdocs).values({ noteId: child!.id, state: Buffer.from([9, 8, 7]) });

    file = join(h.mainRoot, "..", "acme.ucchws");
    const out = createWriteStream(file);
    await exportWorkspace({ source: new DrizzleBackupSource(db, KEY), workspaceRoot: h.mainRoot, workspaceId: ws, out, passphrase: "pw", ucchVersion: "0.1.0", sourceNode: { id: "local", name: "main" }, scryptN: 2 ** 12 });
    out.end();
    await finished(out);
  }, 120_000);

  afterAll(async () => {
    await h?.close();
    await (db as unknown as { $client?: postgres.Sql }).$client?.end();
    await admin?.unsafe(`drop database if exists ${name} with (force)`);
    await admin?.end();
  });

  it("imports as a new workspace on another node, with everything remapped", async () => {
    const workspaceService = new WorkspaceService(db);
    const sink = new DrizzleImportSink({
      db,
      secretKey: KEY,
      createWorkspace: (userId, n, kind, placement) => workspaceService.create(userId, n, kind, placement),
      // Members by account, as WorkspaceMemberService.add does for an existing one.
      addMember: async (workspaceId, _a, identifier, role) => {
        const [u] = await db.select({ id: users.id }).from(users).where(eq(users.email, identifier));
        if (!u) return { invited: true };
        await db.insert(workspaceMembers).values({ workspaceId, userId: u.id, role });
        return { userId: u.id };
      },
      // project.create, as the engine does it, without the clone.
      dispatch: async (_p, command) => {
        const c = command as { workspaceId: string; name: string; repoUrl?: string };
        const [row] = await db.insert(projects).values({ hash: `h${randomBytes(6).toString("hex").slice(0, 11)}`, workspaceId: c.workspaceId, userId: owner, name: c.name, repoUrl: c.repoUrl ?? null }).returning();
        return { ok: true, events: [{ event: { type: "project.created", projectId: row!.id } }] };
      },
      removeWorkspace: async (id) => void (await db.delete(workspaces).where(eq(workspaces.id, id))),
      audit: async () => {},
    });
    // Main finds a path's workspace in Postgres; the harness's router keeps its own map.
    const createBase = sink.createKnowledgeBase.bind(sink);
    sink.createKnowledgeBase = async (workspaceId, userId, base) => {
      const id = await createBase(workspaceId, userId, base);
      h.store.owners.set(`kbase:${id}`, workspaceId);
      return id;
    };
    const report = await importWorkspace({
      file,
      sink,
      userId: owner,
      workspaceRoot: h.mainRoot,
      targetNodeId: vps2.id,
      passphrase: "pw",
      onWorkspaceCreated: (id) => h.store.addWorkspace(id, { primaryNodeId: vps2.id }),
    });
    expect(report.workspaceId).not.toBe(ws);
    const [copy] = await db.select().from(workspaces).where(eq(workspaces.id, report.workspaceId));
    expect(copy).toMatchObject({ primaryNodeId: vps2.id, agentSettings: { autoHandoff: true } });
    expect(decryptSecret(copy!.openrouterKeyEncrypted!, KEY)).toBe("sk-or-1");
    const members = await db.select().from(workspaceMembers).where(eq(workspaceMembers.workspaceId, report.workspaceId));
    expect(members.map((m) => m.role).sort()).toEqual(["member", "owner"]);

    const [newProject] = await db.select().from(projects).where(eq(projects.workspaceId, report.workspaceId));
    expect(newProject).toMatchObject({ name: "site", repoUrl: "https://github.com/acme/site.git", publicEnabled: false, doneGate: false });
    const [secret] = await db.select().from(secrets).where(eq(secrets.projectId, newProject!.id));
    expect(decryptSecret(secret!.valueEncrypted, KEY)).toBe("postgres://x");
    const [host] = await db.select().from(sshHosts).where(eq(sshHosts.workspaceId, report.workspaceId));
    expect(decryptSecret(host!.secretEncrypted, KEY)).toBe("hunter2");

    const [base] = await db.select().from(knowledgeBases).where(eq(knowledgeBases.workspaceId, report.workspaceId));
    const [doc] = await db.select().from(knowledgeDocuments).where(eq(knowledgeDocuments.baseId, base!.id));
    expect(doc).toMatchObject({ storageNodeId: vps2.id, blobKey: doc!.id, status: "ready" });
    const nodeRoot = vps2.node.config.workspaceRoot;
    expect(await readFile(join(nodeRoot, ".knowledge", base!.id, "blobs", `${doc!.id}.txt`), "utf8")).toBe("hi");
    expect(await readFile(join(nodeRoot, ".resources", report.workspaceId, "logo.svg"), "utf8")).toBe("<svg/>");

    const [root] = await db.select().from(notes).where(and(eq(notes.workspaceId, report.workspaceId), isNull(notes.parentId)));
    const [child] = await db.select().from(notes).where(eq(notes.parentId, root!.id));
    expect(child!.title).toBe("Plan");
    expect(await db.select({ t: noteLinks.targetId }).from(noteLinks).where(eq(noteLinks.sourceId, child!.id))).toEqual([{ t: root!.id }]);
    expect(await db.select({ t: noteTags.tag }).from(noteTags).where(eq(noteTags.noteId, child!.id))).toEqual([{ t: "roadmap" }]);
    const [y] = await db.select().from(noteYdocs).where(eq(noteYdocs.noteId, child!.id));
    expect([...y!.state]).toEqual([9, 8, 7]);
    const [projectNote] = await db.select().from(notes).where(eq(notes.projectId, newProject!.id));
    expect(projectNote!.title).toBe("site");
  });

  it("records, lists and schedules backups", async () => {
    const records = new DrizzleBackupRecords(db, KEY);
    await records.setSettings(ws, { frequency: "daily", time: "03:00", weekday: 0, target: "main", keep: 1 });
    await records.setPassphrase(ws, encryptSecret("saved", KEY));
    expect(await records.scheduled()).toEqual([expect.objectContaining({ workspaceId: ws, passphrase: "saved", settings: expect.objectContaining({ frequency: "daily", keep: 1 }) })]);

    const now = { t: new Date("2026-12-04T04:00:00Z") };
    const service = new BackupService({
      records,
      source: new DrizzleBackupSource(db, KEY),
      targets: { mainDir: join(h.mainRoot, "..", "wsb"), channel: () => null, bucket: async () => null },
      workspaceRoot: h.mainRoot,
      ucchVersion: "0.1.0",
      nodeName: async () => "main",
      now: () => now.t,
      scryptN: 2 ** 12,
    });
    await service.tick();
    now.t = new Date("2026-12-05T04:00:00Z");
    await service.tick();
    const rows = await db.select().from(workspaceBackups).where(eq(workspaceBackups.workspaceId, ws));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ trigger: "schedule", encrypted: true, target: "main", workspaceName: "Acme" });
    expect(rows[0]!.createdAt.toISOString()).toBe("2026-12-05T04:00:00.000Z");
  });
});
