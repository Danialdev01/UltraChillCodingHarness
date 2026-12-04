import { execFileSync, spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerBackupRoutes } from "./routes.js";
import { registerCliRoutes } from "./cli.js";
import { BackupService } from "./service.js";
import type { DrizzleBackupRecords } from "./records.js";
import { ZipReader } from "./ucchws.js";
import { DOC, KB, MemorySink, W, source } from "../../../../tests/nodes/backup-fixtures.js";
import { createHarness, type Harness, type HarnessNode } from "../../../../tests/nodes/harness.js";

/**
 * Plan10 H5: `ucch-workspace-export` and `ucch-workspace-import` reach the
 * same exporter and importer as the browser, and each accepts the other's
 * file.
 */

const SCRIPTS = join(import.meta.dirname, "..", "..", "..", "..", "deploy", "bin");

let h: Harness;
let vps1: HarnessNode;
let vps2: HarnessNode;
let app: FastifyInstance;
let port: number;
let backupDir: string;
let sink: MemorySink;
let principal: { userId: string; sessionId: string; scopes: string[] } | null;

function run(script: string, args: string[], stdin?: Buffer): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(join(SCRIPTS, script), args, { env: { ...process.env, BACKUP_DIR: backupDir, PORT: String(port) }, cwd: backupDir });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    if (stdin) child.stdin.end(stdin);
    else child.stdin.end();
  });
}

beforeAll(async () => {
  h = await createHarness();
  vps1 = await h.addNode("vps-1");
  vps2 = await h.addNode("dokploy-2");
  h.store.addWorkspace(W, { primaryNodeId: vps1.id }, { kbases: [KB] });
  const root = vps1.node.config.workspaceRoot;
  await mkdir(join(root, ".knowledge", KB, "blobs"), { recursive: true });
  await writeFile(join(root, ".knowledge", KB, DOC), "%PDF-1.7\n");
  await writeFile(join(root, ".knowledge", KB, "blobs", `${DOC}.txt`), "the spec text");
  await mkdir(join(root, ".resources", W), { recursive: true });
  await writeFile(join(root, ".resources", W, "readme.md"), "# resources");
  backupDir = join(vps1.dataDir, "..", "main-workspace-backups");
  sink = new MemorySink(h);
  principal = { userId: "u1", sessionId: "s", scopes: ["read", "write"] };

  app = Fastify();
  const records = {
    workspace: async () => ({ workspaceId: W, name: "Acme", slug: "acme", ownerUserId: "u1", primaryNodeId: vps1.id, settings: { frequency: "off", time: "03:00", weekday: 0, target: "main", keep: 7 }, passphrase: null }),
  } as unknown as DrizzleBackupRecords;
  const service = new BackupService({ records, source, targets: { mainDir: backupDir, channel: () => null, bucket: async () => null }, workspaceRoot: h.mainRoot, ucchVersion: "0.1.0", nodeName: async (id) => id });
  registerBackupRoutes(app, {
    service,
    records,
    sink,
    principal: async () => principal as never,
    canManage: async () => true,
    canCreateWorkspaces: async () => true,
    targets: async () => [],
    placementRefusal: async () => null,
    secretKey: null,
    workspaceRoot: h.mainRoot,
    tmpDir: join(backupDir, ".incoming"),
    maxImportBytes: 1024 ** 3,
    audit: async () => {},
  });
  await registerCliRoutes(app, {
    tokenDir: backupDir,
    source,
    sink,
    workspaceRoot: h.mainRoot,
    ucchVersion: "0.1.0",
    tmpDir: join(backupDir, ".incoming"),
    findWorkspace: async (ref) => (ref === "acme" || ref === W ? { id: W, primaryNodeId: vps1.id } : ref === "dup" ? { ambiguous: ["a", "b"] } : null),
    nodeName: async (id) => id,
    actor: async (email) => (email === "nobody@example.com" ? null : "u1"),
    placementRefusal: async () => null,
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as { port: number }).port;
});

afterAll(async () => {
  await app?.close();
  await h?.close();
});

describe("workspace backup CLI (plan10 H5)", () => {
  it("refuses a request without the token file's token", async () => {
    const response = await app.inject({ method: "POST", url: "/api/cli/workspaces/export", payload: { workspace: "acme" }, remoteAddress: "127.0.0.1" });
    expect(response.statusCode).toBe(403);
    const token = (await readFile(join(backupDir, ".cli-token"), "utf8")).trim();
    const remote = await app.inject({ method: "POST", url: "/api/cli/workspaces/export", payload: { workspace: "acme" }, headers: { "x-ucch-cli-token": token }, remoteAddress: "10.0.0.5" });
    expect(remote.statusCode).toBe(403);
  });

  it("exports with the script, and the browser imports that file", async () => {
    await writeFile(join(backupDir, "pass.txt"), "open sesame\n");
    const exported = await run("ucch-workspace-export", ["acme", "--passphrase-file", join(backupDir, "pass.txt"), "-o", join(backupDir, "acme.ucchws")]);
    expect(exported.stderr).toBe("");
    expect(exported.code).toBe(0);
    const path = exported.stdout.trim();
    const manifest = await (await ZipReader.open(path)).verify();
    expect(manifest).toMatchObject({ workspace: { id: W }, secrets: "included" });
    execFileSync("python3", ["-c", "import zipfile,sys;assert zipfile.ZipFile(sys.argv[1]).testzip() is None", path]);

    const response = await app.inject({
      method: "POST",
      url: `/api/workspaces/import?targetNodeId=${vps2.id}`,
      headers: { "content-type": "application/x-ucchws", "x-backup-passphrase": encodeURIComponent("open sesame") },
      payload: await readFile(path),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().report).toMatchObject({ workspaceName: "Acme", secrets: "restored", knowledgeDocuments: 1, resourceFiles: 1 });
  });

  it("imports with the script a file the browser downloaded", async () => {
    const service = new BackupService({
      records: { workspace: async () => ({ workspaceId: W, name: "Acme", slug: "acme", ownerUserId: "u1", primaryNodeId: vps1.id, settings: { frequency: "off", time: "03:00", weekday: 0, target: "main", keep: 7 }, passphrase: null }), insert: async (r) => ({ ...r, id: "00000000-0000-4000-8000-000000000001", createdAt: new Date() }) } as never,
      source,
      targets: { mainDir: backupDir, channel: () => null, bucket: async () => null },
      workspaceRoot: h.mainRoot,
      ucchVersion: "0.1.0",
      nodeName: async (id) => id,
    });
    const row = await service.run(W, { trigger: "manual", userId: "u1", passphrase: null });
    const imported = await run("ucch-workspace-import", [row.path, "--node", vps2.id, "--name", "Acme restored", "--keep-both"]);
    expect(imported.stderr).toBe("");
    expect(imported.code).toBe(0);
    const report = JSON.parse(imported.stdout).report;
    expect(report).toMatchObject({ workspaceName: "Acme restored", secrets: "none_in_backup", resourceFiles: 1 });
    expect(await readFile(join(vps2.node.config.workspaceRoot, ".resources", report.workspaceId, "readme.md"), "utf8")).toBe("# resources");

    // Streamed from stdin, too; a second import of the same file is noticed.
    const again = await run("ucch-workspace-import", ["-", "--node", vps2.id], await readFile(row.path));
    expect(again.code).toBe(1);
    expect(again.stderr).toMatch(/already imported|--replace or --keep-both/);
  });

  it("names the problem when the workspace is unknown or ambiguous", async () => {
    expect((await run("ucch-workspace-export", ["nope"])).stderr).toMatch(/404.*no workspace/);
    expect((await run("ucch-workspace-export", ["dup"])).stderr).toMatch(/409.*more than one/);
  });
});
