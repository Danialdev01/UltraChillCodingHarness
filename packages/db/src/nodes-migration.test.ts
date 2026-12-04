import { readFileSync } from "node:fs";
import { getTableConfig } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { credentialSync, nodeCredentialCache, nodeJoinTokens, nodes, workspaceBackups, workspaceReplicas, workspaces } from "./schema.js";

const sql = readFileSync(new URL("../migrations/0067_nodes.sql", import.meta.url), "utf8");

describe("plan10 tables (A2)", () => {
  it("adds placement columns to workspaces, defaulting to the local node", () => {
    const cols = Object.fromEntries(getTableConfig(workspaces).columns.map((c) => [c.name, c]));
    expect(cols.primary_node_id?.notNull).toBe(true);
    expect(cols.primary_node_id?.default).toBe("local");
    expect(cols.secondary_node_id?.notNull).toBe(false);
    expect(cols.redundancy?.default).toBe("none");
    expect(cols.generation?.default).toBe(1);
    expect(cols.placement_state?.default).toBe("ok");
  });

  it("defines every node table with its keys", () => {
    expect(getTableConfig(nodes).name).toBe("nodes");
    expect(getTableConfig(nodeJoinTokens).columns.find((c) => c.name === "token_hash")?.isUnique).toBe(true);
    expect(getTableConfig(workspaceReplicas).primaryKeys[0]?.columns.map((c) => c.name)).toEqual(["workspace_id", "node_id"]);
    expect(getTableConfig(credentialSync).primaryKeys[0]?.columns.map((c) => c.name)).toEqual(["subject", "provider", "dir_name"]);
    expect(getTableConfig(nodeCredentialCache).primaryKeys[0]?.columns).toHaveLength(4);
    expect(getTableConfig(workspaceBackups).columns.map((c) => c.name)).toContain("format_version");
  });
});

describe("migration 0067 (A3 backfill)", () => {
  it("seeds the local node before workspaces point at it", () => {
    const seed = sql.indexOf(`INSERT INTO "nodes"`);
    const fk = sql.indexOf(`"workspaces_primary_node_id_nodes_id_fk"`);
    const created = sql.indexOf(`CREATE TABLE "nodes"`);
    expect(created).toBeGreaterThanOrEqual(0);
    expect(seed).toBeGreaterThan(created);
    expect(fk).toBeGreaterThan(seed);
    expect(sql).toMatch(/VALUES \('local', 'This server', 'active', 'always_on'\) ON CONFLICT/);
  });

  it("gives every existing workspace a primary replica on local, last", () => {
    const backfill = sql.lastIndexOf(`INSERT INTO "workspace_replicas"`);
    expect(backfill).toBeGreaterThan(sql.indexOf(`"workspace_replicas_node_id_nodes_id_fk"`));
    expect(sql.slice(backfill)).toMatch(/'local', 'primary', 'in_sync'/);
  });
});
