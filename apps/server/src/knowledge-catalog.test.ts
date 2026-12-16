import { describe, expect, it } from "vitest";
import { catalogDiff, KnowledgeCatalog, KNOWLEDGE_TOOLS_GUIDE, notePaths, renderCatalog, type CatalogInput, type CatalogNote } from "./knowledge-catalog.js";

const id = (n: number) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;

const input: CatalogInput = {
  notes: [
    { id: id(2), path: ["Company", "Finance"], summary: "Budgets and\nrevenue targets" },
    { id: id(1), path: ["Company"], summary: null },
    { id: id(3), path: ["Meetings"], summary: "Weekly sync notes" },
  ],
  resources: [
    { storeId: "workspace", storeName: "Workspace storage", key: "reports/q3.pdf", mediaType: "application/pdf", size: 2_400_000, pages: 12, summary: "Q3 board report" },
    { storeId: "workspace", storeName: "Workspace storage", key: "handbook.docx", mediaType: "", size: 900, pages: null, summary: null },
  ],
  bases: [{ id: id(9), name: "Support", description: "Product FAQ", documents: 1 }],
};

describe("renderCatalog", () => {
  it("includes SQL guidance only alongside saved connections", () => {
    expect(KNOWLEDGE_TOOLS_GUIDE).not.toContain("db_query");
    expect(renderCatalog(input)).not.toContain("db_query");
    const catalog = renderCatalog({ ...input, databases: ["db:shop"] });
    expect(catalog).toContain("db_schema");
    expect(catalog).toContain("A denied query did not run");
  });

  it("is null for a workspace that keeps nothing", () => {
    expect(renderCatalog({ notes: [], resources: [], bases: [] })).toBeNull();
  });

  it("lists every item by ref, path and one-line description, ordered by path", () => {
    const text = renderCatalog(input)!;
    expect(text.startsWith("<workspace_knowledge>\n")).toBe(true);
    expect(text.endsWith("</workspace_knowledge>")).toBe(true);
    const lines = text.split("\n");
    const company = lines.indexOf("wnote:00000001 · Company");
    expect(company).toBeGreaterThan(0);
    expect(lines[company + 1]).toBe("wnote:00000002 · Company/Finance — Budgets and revenue targets");
    expect(text).toContain("res:workspace/handbook.docx · doc, 900 B");
    expect(text).toContain("res:workspace/reports/q3.pdf · PDF, 12 p, 2.3 MB — Q3 board report");
    expect(text).toContain("kb:00000009 · Support (1 document) — Product FAQ");
  });

  it("is byte-identical whatever order its input comes in", () => {
    const shuffled = { ...input, notes: [...input.notes].reverse(), resources: [...input.resources].reverse() };
    expect(renderCatalog(shuffled)).toBe(renderCatalog(input));
  });

  it("folds deep folders to stay under its budget, and never exceeds it", () => {
    const notes: CatalogNote[] = [{ id: id(1), path: ["Archive"], summary: null }];
    for (let i = 0; i < 300; i++) notes.push({ id: id(100 + i), path: ["Archive", `Meeting ${i}`], summary: "A long description of what was decided" });
    const text = renderCatalog({ notes, resources: [], bases: [] }, 2_000)!;
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(2_000);
    expect(text).toContain("wnote:00000001 · Archive (+300 below)");
    expect(text).not.toContain("Meeting 1");
  });

  it("folds a deep Resources folder into one line with its count", () => {
    const resources = Array.from({ length: 200 }, (_, i) => ({
      storeId: "workspace",
      storeName: "Workspace storage",
      key: `finance/2026/invoice-${i}.pdf`,
      mediaType: "application/pdf",
      size: 1000,
      pages: 1,
      summary: "An invoice",
    }));
    const text = renderCatalog({ notes: [], resources, bases: [] }, 1_500)!;
    expect(text).toContain("res:workspace/finance/2026/ (+200 files)");
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(1_500);
  });
});

describe("notePaths", () => {
  it("leaves the root out and builds each page's title path", () => {
    const paths = notePaths([
      { id: "root", parentId: null, title: "", summary: null },
      { id: "a", parentId: "root", title: "Company", summary: null },
      { id: "b", parentId: "a", title: "Q1/Q2 plan", summary: "s" },
    ]);
    expect(paths).toEqual([
      { id: "a", path: ["Company"], summary: null },
      { id: "b", path: ["Company", "Q1∕Q2 plan"], summary: "s" },
    ]);
  });
});

describe("catalogDiff", () => {
  it("is null when nothing changed", () => {
    const text = renderCatalog(input)!;
    expect(catalogDiff(text, text)).toBeNull();
  });

  it("names the lines added and dropped, not the headers", () => {
    const before = renderCatalog(input)!;
    const after = renderCatalog({ ...input, notes: [...input.notes.slice(1), { id: id(4), path: ["Targets 2026"], summary: null }] })!;
    const diff = catalogDiff(before, after)!;
    expect(diff).toContain("- wnote:00000002 · Company/Finance — Budgets and revenue targets");
    expect(diff).toContain("+ wnote:00000004 · Targets 2026");
    expect(diff).not.toMatch(/^[+-] (<|#)/m);
  });
});

describe("KnowledgeCatalog sessions", () => {
  function catalog(current: { text: string | null }) {
    const c = new KnowledgeCatalog({} as never, { list: async () => [] }, async () => new Map());
    c.current = async () => current.text;
    return c;
  }

  it("keeps a session's first catalog for its prompt, and sends later changes as a diff", async () => {
    const state = { text: renderCatalog(input) };
    const c = catalog(state);
    const first = await c.forNativeTurn("t1", "ws");
    expect(first).toEqual({ system: state.text, note: null });
    state.text = renderCatalog({ ...input, bases: [] });
    const second = await c.forNativeTurn("t1", "ws");
    expect(second.system).toBe(first.system);
    expect(second.note).toContain("- kb:00000009");
    // A new session starts from the current catalog.
    expect((await c.forNativeTurn("t2", "ws")).system).toBe(state.text);
  });

  it("carries the whole catalog on the message for a session that began with none", async () => {
    const state: { text: string | null } = { text: null };
    const c = catalog(state);
    expect(await c.forNativeTurn("t1", "ws")).toEqual({ system: null, note: null });
    state.text = renderCatalog(input);
    expect(await c.forNativeTurn("t1", "ws")).toEqual({ system: null, note: state.text });
  });
});

it("keeps the tools guide under its 1,500-byte cap", () => {
  expect(Buffer.byteLength(KNOWLEDGE_TOOLS_GUIDE)).toBeLessThan(1_500);
});
