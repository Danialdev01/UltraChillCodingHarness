import { randomBytes } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { eq } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, knowledgeBases, knowledgeDocuments, users, workspaces } from "@ucch/db";
import { KnowledgeService } from "../knowledge.js";
import { createHarness, type Harness, type HarnessNode } from "../../../../tests/nodes/harness.js";

/**
 * Plan10 F1 against a real Postgres: knowledge text lives as blobs on the
 * workspace's node, and search and the agent's reads still find it.
 *
 * Opt-in: needs `UCCH_TEST_DATABASE_URL`, a server where it may create and
 * drop a scratch database (`postgres://user:pass@host:port/postgres`).
 */

const ADMIN_URL = process.env.UCCH_TEST_DATABASE_URL;
const MIGRATIONS = fileURLToPath(new URL("../../../../packages/db/migrations", import.meta.url));

describe.skipIf(!ADMIN_URL)("knowledge blobs on a node (plan10 F1)", () => {
  const name = `ucch_f1_${randomBytes(4).toString("hex")}`;
  let admin: postgres.Sql;
  let db: ReturnType<typeof createDatabase>;
  let h: Harness;
  let vps: HarnessNode;
  let knowledge: KnowledgeService;
  let userId: string;
  let remoteWs: string;
  let localWs: string;

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1 });
    await admin.unsafe(`create database ${name}`);
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${name}`;
    const migrator = postgres(url.toString(), { max: 1, onnotice: () => {} });
    await migrate(drizzle(migrator), { migrationsFolder: MIGRATIONS });
    await migrator.end();
    db = createDatabase(url.toString(), { max: 2 });

    h = await createHarness();
    vps = await h.addNode("vps-1");
    const [user] = await db.insert(users).values({ login: "f1" }).returning();
    userId = user!.id;
    const [remote] = await db.insert(workspaces).values({ ownerUserId: userId, name: "Remote", slug: "remote", hash: "f1remote0001" }).returning();
    const [local] = await db.insert(workspaces).values({ ownerUserId: userId, name: "Local", slug: "local", hash: "f1local00001" }).returning();
    remoteWs = remote!.id;
    localWs = local!.id;
    knowledge = new KnowledgeService({
      db,
      workspaceRoot: h.mainRoot,
      nodeOfWorkspace: async (workspaceId) => (workspaceId === remoteWs ? vps.id : "local"),
    });
  }, 120_000);

  afterAll(async () => {
    await h?.close();
    await (db as unknown as { $client?: postgres.Sql }).$client?.end();
    await admin?.unsafe(`drop database if exists ${name} with (force)`);
    await admin?.end();
  });

  async function ready(workspaceId: string, baseId: string): Promise<void> {
    for (let i = 0; i < 200; i++) {
      const docs = (await knowledge.documents(workspaceId, baseId)) ?? [];
      if (docs.length && docs.every((d) => d.status !== "processing")) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("documents never finished processing");
  }

  it("keeps a node workspace's knowledge text on that node only, and searches it", async () => {
    const base = await knowledge.create(remoteWs, userId, { name: "Wildlife", description: "" });
    h.store.addWorkspace(remoteWs, { primaryNodeId: vps.id }, { kbases: [base.id] });
    const text = "# Zebras\n\nZebras graze on grass across the Serengeti savanna in large herds.";
    const doc = await knowledge.addDocument(remoteWs, base.id, userId, { name: "zebras.md", mediaType: "text/markdown", bytes: Buffer.from(text) });
    await ready(remoteWs, base.id);

    const [row] = await db.select().from(knowledgeDocuments).where(eq(knowledgeDocuments.id, doc!.id));
    expect(row).toMatchObject({ status: "ready", text: "", graph: null, blobKey: doc!.id, storageNodeId: vps.id });
    const onNode = join(vps.node.config.workspaceRoot, ".knowledge", base.id, "blobs");
    expect((await readFile(join(onNode, `${doc!.id}.txt`), "utf8")).trim()).toBe(text);
    expect(JSON.parse(await readFile(join(onNode, `${doc!.id}.graph.json`), "utf8"))).toHaveProperty("entities");
    expect(await readdir(join(h.mainRoot, ".knowledge")).catch(() => [])).toEqual([]);

    const hits = await knowledge.search(remoteWs, [base.id], "zebras savanna");
    expect(hits[0]?.documentId).toBe(doc!.id);
    expect((await knowledge.documentText(remoteWs, doc!.id))?.text.trim()).toBe(text);
    const [summary] = (await knowledge.documents(remoteWs, base.id))!;
    expect(summary!.textLength).toBeGreaterThan(40);
    expect((await knowledge.graph(remoteWs, base.id))?.nodes.length).toBeGreaterThan(0);
  });

  it("moves text kept in rows from before F1 into blobs, once", async () => {
    const [base] = await db.insert(knowledgeBases).values({ workspaceId: localWs, name: "Legacy", createdBy: userId }).returning();
    const legacy = "Lighthouses guide ships along rocky coasts at night.";
    const graph = { entities: [{ name: "Lighthouse", type: "concept" }], relations: [] };
    const [doc] = await db
      .insert(knowledgeDocuments)
      .values({ baseId: base!.id, name: "old.txt", mediaType: "text/plain", size: legacy.length, status: "ready", text: legacy, graph: graph as never })
      .returning();
    expect(await knowledge.migrateToBlobs()).toBe(1);
    expect(await knowledge.migrateToBlobs()).toBe(0);
    const [row] = await db.select().from(knowledgeDocuments).where(eq(knowledgeDocuments.id, doc!.id));
    expect(row).toMatchObject({ text: "", graph: null, blobKey: doc!.id, storageNodeId: "local" });
    expect(await readFile(join(h.mainRoot, ".knowledge", base!.id, "blobs", `${doc!.id}.txt`), "utf8")).toBe(legacy);
    expect((await knowledge.search(localWs, [base!.id], "lighthouses coasts"))[0]?.documentId).toBe(doc!.id);
  });
});
