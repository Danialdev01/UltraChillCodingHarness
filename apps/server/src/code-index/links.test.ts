import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cbmError, findTables, parseJson, startLine, tableRows } from "./cbm-json.js";
import { queryLinks, type LinkProject } from "./links.js";
import { PathGuard } from "./paths.js";

describe("CBM's JSON tables", () => {
  it("reads flat tables and grouped ones, with each row's qualified name", () => {
    expect(tableRows({ cols: ["name", "lines"], rows: [["a", "1-3"]] })).toEqual([{ name: "a", lines: "1-3" }]);
    expect(
      tableRows({
        cols: ["name", "label"],
        groups: [
          { qn_prefix: "src.users", file: "src/users.ts", rows: [["getUser", "Function"]] },
          { qn_prefix: "", rows: [["main", "Function"]] },
        ],
      }),
    ).toEqual([
      { qn_prefix: "src.users", file: "src/users.ts", name: "getUser", label: "Function", qn: "src.users.getUser" },
      { qn_prefix: "", name: "main", label: "Function", qn: "main" },
    ]);
    // query_graph names its header `columns`.
    expect(tableRows({ columns: ["a.name"], rows: [["x"]], total: 1 })).toEqual([{ "a.name": "x" }]);
  });

  it("finds a trace's two legs", () => {
    const trace = {
      function: "f",
      callers: { qn_rule: "x", cols: ["name", "hop"], groups: [{ qn_prefix: "m", rows: [["g", 1]] }] },
      callees: { cols: ["name", "hop"], groups: [] },
    };
    expect(findTables(trace).map((t) => [t.key, t.rows.length])).toEqual([
      ["callers", 1],
      ["callees", 0],
    ]);
  });

  it("reads lines, and tells a final error from a passing one", () => {
    expect(startLine({ lines: "12-30" })).toBe(12);
    expect(startLine({ start_line: 7 })).toBe(7);
    expect(startLine({})).toBeNull();
    expect(parseJson("not json")).toBeNull();
    expect(cbmError('{"code":"resource_limit_exceeded","message":"too many files","retryable":true}')).toMatchObject({
      message: "too many files",
      retryable: false,
    });
    expect(cbmError("daemon index job limit reached; retry shortly").retryable).toBe(true);
    expect(cbmError("project not found").retryable).toBe(false);
  });
});

describe("PathGuard", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ucch-guard-"));
    await mkdir(join(root, "p", "src"), { recursive: true });
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("keeps paths inside the root, relative, and drops the rest", () => {
    const guard = new PathGuard(join(root, "p"));
    expect(guard.relative("src/a.ts")).toBe("src/a.ts");
    expect(guard.relative(join(root, "p", "src", "a.ts"))).toBe("src/a.ts");
    expect(guard.relative(join(root, "p"))).toBe(".");
    expect(guard.relative("../q/a.ts")).toBeNull();
    expect(guard.relative(join(root, "pq", "a.ts"))).toBeNull();
    expect(guard.relative("/etc/passwd")).toBeNull();
    expect(guard.relative("src/\u0000a")).toBeNull();
    expect(guard.relative("")).toBeNull();
    expect(guard.input("./src/")).toBe("src");
  });
});

describe("queryLinks", () => {
  let root: string;
  let api: LinkProject;
  let mobile: LinkProject;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ucch-links-"));
    api = { id: "a", name: "api", hash: "aa", cbmName: "ucch_a", rootPath: join(root, "a") };
    mobile = { id: "m", name: "mobile", hash: "mm", cbmName: "ucch_m", rootPath: join(root, "m") };
    await mkdir(api.rootPath, { recursive: true });
    await mkdir(mobile.rootPath, { recursive: true });
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** Each project's graph: its serving edges and its cross edges, as query_graph answers. */
  function graphs(byProject: Record<string, { handles?: [string, string][]; cross?: Record<string, unknown[][]> }>) {
    const asked: string[] = [];
    return {
      asked,
      call: async (_name: string, args: Record<string, unknown>) => {
        const project = String(args.project);
        const query = String(args.query);
        asked.push(project);
        const graph = byProject[project] ?? {};
        if (query.includes("[h:HANDLES]")) {
          return { text: JSON.stringify({ columns: ["a.qualified_name", "b.qualified_name"], rows: graph.handles ?? [] }), isError: false };
        }
        if (query.includes("[h:")) return { text: JSON.stringify({ columns: [], rows: [] }), isError: false };
        const kind = /\[r:(\w+)\]/.exec(query)![1]!;
        return {
          text: JSON.stringify({
            columns: ["a.qualified_name", "a.name", "a.file_path", "a.start_line", "b.qualified_name", "r"],
            rows: graph.cross?.[kind] ?? [],
          }),
          isError: false,
        };
      },
    };
  }

  const edge = (target: string, fn: string, file: string, extra: Record<string, unknown>) =>
    JSON.stringify({ target_project: target, target_function: fn, target_file: file, ...extra });

  it("pairs a link's two halves into one, caller to handler", async () => {
    const world = graphs({
      ucch_m: {
        cross: {
          CROSS_HTTP_CALLS: [
            ["src.api.users.fetchUser", "fetchUser", "src/api/users.ts", "42", "route.GET./users/{id}", edge("ucch_a", "UserController.show", "app/Http/UserController.php", { url_path: "/users/{id}", method: "GET" })],
          ],
        },
      },
      ucch_a: {
        handles: [["App.Http.UserController.show", "route.GET./users/{id}"]],
        cross: {
          CROSS_HTTP_CALLS: [
            ["App.Http.UserController.show", "show", "app/Http/UserController.php", "18", "route.GET./users/{id}", edge("ucch_m", "fetchUser", "src/api/users.ts", { url_path: "/users/{id}", method: "GET" })],
          ],
        },
      },
    });
    const { links } = await queryLinks(world.call, [api, mobile]);
    expect(links).toEqual([
      {
        kind: "CROSS_HTTP_CALLS",
        contract: "GET /users/{id}",
        from: { projectId: "m", projectName: "mobile", projectHash: "mm", file: "src/api/users.ts", line: 42, symbol: "src.api.users.fetchUser" },
        to: { projectId: "a", projectName: "api", projectHash: "aa", file: "app/Http/UserController.php", line: 18, symbol: "App.Http.UserController.show" },
      },
    ]);
    // Only the workspace's own projects are asked.
    expect(new Set(world.asked)).toEqual(new Set(["ucch_a", "ucch_m"]));
  });

  it("drops an edge to a project outside the workspace, or a path outside a project", async () => {
    const world = graphs({
      ucch_m: {
        cross: {
          CROSS_HTTP_CALLS: [
            ["f", "f", "src/a.ts", "1", "r", edge("ucch_other", "g", "x.ts", { url_path: "/x" })],
            ["f", "f", "../a/secret.ts", "1", "r", edge("ucch_a", "g", "x.ts", { url_path: "/y" })],
            ["f", "f", "src/a.ts", "1", "r", edge("ucch_a", "g", "/etc/passwd", { url_path: "/z" })],
          ],
        },
      },
    });
    expect((await queryLinks(world.call, [api, mobile])).links).toEqual([]);
  });

  it("caps the list and says it did", async () => {
    const rows = Array.from({ length: 5 }, (_, i) => ["f", "f", "src/a.ts", "1", "r", edge("ucch_a", `g${i}`, `h${i}.ts`, { url_path: `/p${i}` })]);
    const world = graphs({ ucch_m: { cross: { CROSS_HTTP_CALLS: rows } } });
    const result = await queryLinks(world.call, [api, mobile], { limit: 2 });
    expect(result.links).toHaveLength(2);
    expect(result.truncated).toBe(true);
  });
});
