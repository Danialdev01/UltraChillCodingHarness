import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ROLE_PERMISSIONS, WORKSPACE_STORE_ID, type WorkspaceRole } from "@ucch/protocol";
import { AgentKnowledge, outline, pageRange, slice, type AgentKnowledgeDeps } from "./agent-knowledge.js";
import { LocalBackend } from "./resource-stores.js";

describe("slice", () => {
  it("says where the next slice starts when there is more", () => {
    expect(slice("abcdefghij", 0, 4)).toBe("abcd\n\n[… 6 more chars: offset=4]");
    expect(slice("abcdefghij", 8, 4)).toBe("ij");
    expect(slice("abc", 9, 4)).toMatch(/past the end/);
  });
});

describe("pageRange", () => {
  const text = "--- Page 1\none\n--- Page 2\ntwo\n--- Page 3\nthree\n";
  it("picks the pages asked for", () => {
    expect(pageRange(text, "2")).toBe("--- Page 2\ntwo\n");
    expect(pageRange(text, "2-3")).toBe("--- Page 2\ntwo\n--- Page 3\nthree\n");
    expect(pageRange(text, "7")).toMatch(/has 3/);
  });
  it("hands back unpaged text whole", () => {
    expect(pageRange("no pages", "1")).toBe("no pages");
  });
});

it("outline lists Markdown headings", () => {
  expect(outline("# Title\ntext\n## Revenue\n- x\n##### too deep")).toBe("Title | Revenue");
});

/** A db whose one select (the session's row) resolves to `row`. */
function fakeDb(row: Record<string, unknown> | undefined) {
  const chain: Record<string, unknown> = {};
  for (const m of ["select", "from", "innerJoin", "where"]) chain[m] = () => chain;
  chain.limit = async () => (row ? [row] : []);
  return chain;
}

const WS = "00000000-0000-4000-8000-000000000001";

describe("AgentKnowledge permissions and resource writes", () => {
  let dir: string;
  const changes: { kind: string; key: string }[] = [];
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ucch-agent-knowledge-"));
    changes.length = 0;
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function service(role: WorkspaceRole, readOnly = false) {
    const deps = {
      notes: { search: async () => [{ id: "abc", parentId: "root", title: "Note", snippet: "a".repeat(100) + "tail" }] },
      db: fakeDb({ projectId: "p", readOnly, createdBy: "u", creator: "u", workspaceId: WS }),
      workspaceAllows: async (_ws: string, _u: string, permission: string) => ROLE_PERMISSIONS[role].includes(permission as never),
      stores: {
        list: async () => [{ id: WORKSPACE_STORE_ID, kind: "local", name: "Workspace storage" }],
        backend: async () => new LocalBackend(dir),
      },
      resourceChanged: (_ws: string, _s: string, change: { kind: string; key: string }) => changes.push(change),
      documents: null,
    } as unknown as AgentKnowledgeDeps;
    return new AgentKnowledge(deps);
  }

  it("limits snippets by default and explains how to get more hits", async () => {
    const k = service("member");
    const args = { scope: "project_notes", query: "note", limit: 1 };
    const short = await k.call("t", "knowledge_search", args);
    expect(short.content).toContain("Raise limit");
    expect(short.content).not.toContain("tail");
    const full = await k.call("t", "knowledge_search", { ...args, response_format: "detailed" });
    expect(full.content).toContain("tail");
  });

  it("refuses writes in a read-only session and for a viewer", async () => {
    const args = { op: "write", ref: `res:${WORKSPACE_STORE_ID}/a.md`, content: "x" };
    expect((await service("member", true).call("t", "resource_write", args)).isError).toBe(true);
    const viewer = await service("viewer").call("t", "resource_write", args);
    expect(viewer).toMatchObject({ isError: true, content: expect.stringMatching(/may not change/) });
    expect(changes).toEqual([]);
  });

  it("writes and edits a text file in place, and refuses an ambiguous or stale edit", async () => {
    const k = service("member");
    const ref = `res:${WORKSPACE_STORE_ID}/meetings/sync.md`;
    expect((await k.call("t", "resource_write", { op: "write", ref, content: "Owner: Sam\nOwner: Sam\nDue: Friday\n" })).isError).toBe(false);
    expect((await k.call("t", "resource_write", { op: "edit", ref, old_string: "Owner: Sam", new_string: "Owner: Ana" })).content).toMatch(/more than once/);
    expect((await k.call("t", "resource_write", { op: "edit", ref, old_string: "Friday", new_string: "Monday" })).isError).toBe(false);
    expect(await readFile(join(dir, "meetings/sync.md"), "utf8")).toBe("Owner: Sam\nOwner: Sam\nDue: Monday\n");
    const stale = await k.call("t", "resource_write", { op: "edit", ref, old_string: "Monday", new_string: "Tuesday", if_match: "0:0" });
    expect(stale.content).toMatch(/changed since version/);
    expect(changes.every((c) => c.kind === "written" && c.key === "meetings/sync.md")).toBe(true);
  });

  it("keeps PDFs read-only", async () => {
    await writeFile(join(dir, "report.pdf"), "%PDF-1.4");
    const res = await service("member").call("t", "resource_write", { op: "edit", ref: `res:${WORKSPACE_STORE_ID}/report.pdf`, old_string: "a", new_string: "b" });
    expect(res).toMatchObject({ isError: true, content: expect.stringMatching(/read-only/) });
  });
});
