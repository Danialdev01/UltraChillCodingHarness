import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { codeIndexProjectName, ROLE_PERMISSIONS, type WorkspaceRole } from "@ucch/protocol";
import type { CbmToolResult } from "./cbm-client.js";
import { CodeIndexError } from "./cbm-client.js";
import { cap, CodeIndexTools, type CodeIndexToolsDeps, type IndexRow } from "./tools.js";

/**
 * The security boundary (plan7 §5): every call is the session's, every
 * project name is looked up in the session's workspace alone, every path
 * stays inside its project, and nothing an agent sends reaches CBM as sent.
 */

const WS = "00000000-0000-4000-8000-0000000000aa";
const OTHER_WS = "00000000-0000-4000-8000-0000000000bb";
const API = "11111111-1111-4111-8111-111111111111";
const MOBILE = "22222222-2222-4222-8222-222222222222";
const FOREIGN = "33333333-3333-4333-8333-333333333333";
const THREAD = "44444444-4444-4444-8444-444444444444";

interface World {
  root: string;
  thread: { projectId: string; workspaceId: string; readOnly?: boolean; agentSettings?: unknown; kind?: string } | null;
  projects: { id: string; name: string; hash: string; workspaceId: string }[];
}

/**
 * A db with the two reads the tools make: the session's row (`.limit`) and
 * the workspace's projects (`.orderBy`), which honours the workspace asked for.
 */
function fakeDb(world: World) {
  let wantedWorkspace: string | null = null;
  const chain: Record<string, unknown> = {};
  for (const m of ["select", "from", "innerJoin", "leftJoin"]) chain[m] = () => chain;
  chain.where = (condition: unknown) => {
    // drizzle's eq(projects.workspaceId, id): its bound value is the id.
    const text = JSON.stringify(condition, (_key, value) => (typeof value === "object" && value && "table" in value ? undefined : value));
    wantedWorkspace = [WS, OTHER_WS].find((id) => text.includes(id)) ?? null;
    return chain;
  };
  chain.limit = async () => {
    const t = world.thread;
    if (!t) return [];
    return [
      {
        projectId: t.projectId,
        hash: "th1",
        worktreeState: null,
        treeHash: null,
        createdBy: "u1",
        creator: "u1",
        workspaceId: t.workspaceId,
        workspaceKind: t.kind ?? "project",
        agentSettings: t.agentSettings ?? {},
      },
    ];
  };
  chain.orderBy = async () => world.projects.filter((p) => p.workspaceId === wantedWorkspace);
  return chain as unknown as CodeIndexToolsDeps["db"];
}

interface Call {
  name: string;
  args: Record<string, unknown>;
}

describe("the code_* tools", () => {
  let root: string;
  let world: World;
  let calls: Call[];
  let answers: Record<string, (args: Record<string, unknown>) => CbmToolResult>;
  let role: WorkspaceRole;
  let rows: Map<string, IndexRow>;
  let unavailable: string | null;
  let gitOut: { diff: string; untracked: string };
  let rgArgs: string[][];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ucch-code-tools-"));
    for (const id of [API, MOBILE, FOREIGN]) await mkdir(join(root, id, "src"), { recursive: true });
    await writeFile(join(root, API, "src", "users.ts"), "export function getUser() {}\n");
    world = {
      root,
      thread: { projectId: API, workspaceId: WS },
      projects: [
        { id: API, name: "api", hash: "aaa111", workspaceId: WS },
        { id: MOBILE, name: "mobile", hash: "bbb222", workspaceId: WS },
        { id: FOREIGN, name: "secret", hash: "ccc333", workspaceId: OTHER_WS },
      ],
    };
    calls = [];
    answers = {};
    role = "member";
    unavailable = null;
    gitOut = { diff: "", untracked: "" };
    rgArgs = [];
    rows = new Map(
      [API, MOBILE, FOREIGN].map((id) => [id, { state: "ready", indexedAt: new Date(), indexedSha: "abc1234", rootPath: join(root, id) } satisfies IndexRow]),
    );
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function tools(outputs?: CodeIndexToolsDeps["outputs"]) {
    return new CodeIndexTools({
      ...(outputs ? { outputs } : {}),
      db: fakeDb(world),
      call: async (name, args) => {
        calls.push({ name, args });
        const answer = answers[name];
        return answer ? answer(args) : { text: JSON.stringify({ cols: ["name"], rows: [] }), isError: false };
      },
      workspaceRoot: root,
      workspaceAllows: async (_ws, _u, permission) => ROLE_PERMISSIONS[role].includes(permission),
      unavailable: () => unavailable,
      rows: async (ids) => new Map([...rows].filter(([id]) => ids.includes(id))),
      git: async (_cwd, args) => (args[0] === "diff" ? gitOut.diff : gitOut.untracked),
      rg: async (_cwd, args) => {
        rgArgs.push(args);
        return "src/users.ts:1:export function getUser() {}\n";
      },
    });
  }

  const search = (rowsOut: unknown[][], file = "src/users.ts") =>
    JSON.stringify({ cols: ["name", "label", "lines", "in", "out", "signature"], groups: [{ qn_prefix: "src.users", file, rows: rowsOut }] });

  it("always asks CBM for the session's own project, whatever the agent sends", async () => {
    answers.search_graph = () => ({ text: search([["getUser", "Function", "1-1", 2, 0, "getUser(): User"]]), isError: false });
    const result = await tools().call(THREAD, "code_search", {
      query: "getUser",
      kind: "symbol",
      repo_path: "/etc",
      cbm_project: codeIndexProjectName(FOREIGN),
    });
    expect(result.isError).toBe(false);
    expect(result.content).toContain("src/users.ts:1");
    expect(result.content).toContain("src.users.getUser");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args.project).toBe(codeIndexProjectName(API));
    expect(calls[0]!.args).not.toHaveProperty("repo_path");
    expect(calls[0]!.args).not.toHaveProperty("cbm_project");
    expect(result.content).not.toContain("getUser(): User");
    const detailed = await tools().call(THREAD, "code_search", { query: "getUser", kind: "symbol", response_format: "detailed" });
    expect(detailed.content).toContain("getUser(): User");
  });

  it("finds another project of the workspace by name, and none from another workspace", async () => {
    const t = tools();
    answers.search_graph = () => ({ text: search([["Screen", "Function", "4-9", 0, 0, null]]), isError: false });
    const mobile = await t.call(THREAD, "code_search", { query: "Screen", kind: "symbol", project: "Mobile" });
    expect(mobile.isError).toBe(false);
    expect(calls.at(-1)!.args.project).toBe(codeIndexProjectName(MOBILE));
    // Another project's paths are named with it, and it is not to be edited.
    expect(mobile.content).toContain("mobile:src/users.ts:4");
    expect(mobile.content).toMatch(/cannot edit/);

    calls.length = 0;
    for (const project of ["secret", "ccc333", codeIndexProjectName(FOREIGN), FOREIGN, "../" + FOREIGN]) {
      const foreign = await t.call(THREAD, "code_search", { query: "x", project });
      expect(foreign.isError).toBe(true);
      expect(foreign.content).toMatch(/No such project in this workspace/);
      // The list names this workspace's projects only; the agent's own words are echoed back.
      expect(foreign.content.endsWith("Projects: api, mobile.")).toBe(true);
      expect(foreign.content.replace(JSON.stringify(project), "")).not.toMatch(/secret|ccc333/);
    }
    expect(calls).toHaveLength(0);
  });

  it("drops every hit whose path leaves the project's checkout", async () => {
    await mkdir(join(root, API, "src", "inner"), { recursive: true });
    // A symlink inside the checkout to another project's files.
    await symlink(join(root, FOREIGN, "src"), join(root, API, "src", "link"));
    answers.search_graph = () => ({
      text: JSON.stringify({
        cols: ["name", "label", "lines"],
        groups: [
          { qn_prefix: "a", file: "src/users.ts", rows: [["ok", "Function", "1"]] },
          { qn_prefix: "b", file: "../" + FOREIGN + "/src/x.ts", rows: [["climb", "Function", "1"]] },
          { qn_prefix: "c", file: join(root, FOREIGN, "src", "x.ts"), rows: [["absolute", "Function", "1"]] },
          { qn_prefix: "d", file: "/etc/passwd", rows: [["etc", "Function", "1"]] },
          { qn_prefix: "e", file: "src/link/x.ts", rows: [["symlinked", "Function", "1"]] },
          { qn_prefix: "f", file: join(root, API, "src", "inner", "y.ts"), rows: [["inside", "Function", "2"]] },
        ],
      }),
      isError: false,
    });
    const result = await tools().call(THREAD, "code_search", { query: "x", kind: "symbol" });
    expect(result.content).toContain("a.ok");
    expect(result.content).toContain("src/inner/y.ts:2");
    for (const word of ["climb", "absolute", "etc", "symlinked", FOREIGN, "/etc/passwd"]) expect(result.content).not.toContain(word);
  });

  it("refuses a person who can no longer see the workspace, before CBM is asked", async () => {
    role = "viewer";
    expect((await tools().call(THREAD, "code_search", { query: "x" })).isError).toBe(false);
    world.thread = { projectId: API, workspaceId: OTHER_WS };
    world.projects.push({ id: API, name: "api", hash: "aaa111", workspaceId: OTHER_WS });
    const t = new CodeIndexTools({
      ...{
        db: fakeDb(world),
        call: async (name, args) => {
          calls.push({ name, args });
          return { text: "{}", isError: false };
        },
        workspaceRoot: root,
        workspaceAllows: async () => false,
        unavailable: () => null,
        rows: async () => rows,
      },
    });
    calls.length = 0;
    const refused = await t.call(THREAD, "code_search", { query: "x" });
    expect(refused.isError).toBe(true);
    expect(refused.content).toMatch(/can no longer see/);
    expect(calls).toHaveLength(0);
  });

  it("says so, rather than failing, when the index is still building or off", async () => {
    rows.set(API, { state: "queued", indexedAt: null, indexedSha: null, rootPath: join(root, API) });
    const building = await tools().call(THREAD, "code_symbol", { name: "getUser" });
    expect(building).toEqual({ content: "The index for api is still building; use grep and read.", isError: true });

    rows.set(API, { state: "indexing", indexedAt: new Date(), indexedSha: "abc", rootPath: join(root, API) });
    answers.get_code_snippet = () => ({ text: JSON.stringify({ qualified_name: "getUser", file_path: "src/users.ts", start_line: 1, end_line: 1, source: "x" }), isError: false });
    expect((await tools().call(THREAD, "code_symbol", { name: "getUser" })).isError).toBe(false);

    unavailable = "an administrator switched the code index off";
    const off = await tools().call(THREAD, "code_symbol", { name: "getUser" });
    expect(off.isError).toBe(true);
    expect(off.content).toMatch(/unavailable.*grep and read/);

    unavailable = null;
    world.thread = { projectId: API, workspaceId: WS, agentSettings: { codeIndex: { enabled: false } } };
    const disabled = await tools().call(THREAD, "code_symbol", { name: "getUser" });
    expect(disabled.content).toMatch(/off in this workspace/);
  });

  it("turns CBM's failures into answers the agent can act on", async () => {
    const t = new CodeIndexTools({
      db: fakeDb(world),
      call: async () => {
        throw new CodeIndexError("search_graph took longer than 20 s", true);
      },
      workspaceRoot: root,
      workspaceAllows: async () => true,
      unavailable: () => null,
      rows: async () => rows,
      git: async () => "",
    });
    const result = await t.call(THREAD, "code_search", { query: "x", kind: "symbol" });
    expect(result).toEqual({ content: "The code index could not answer (search_graph took longer than 20 s); use grep and read.", isError: true });
    answers.search_graph = () => ({ text: '{"error":"project not found"}', isError: true });
    const refused = await tools().call(THREAD, "code_search", { query: "x", kind: "symbol" });
    expect(refused.isError).toBe(true);
    expect(refused.content).toContain("project not found");
  });

  it("validates the arguments and refuses unknown tools", async () => {
    expect((await tools().call(THREAD, "code_search", {})).content).toMatch(/query/);
    expect((await tools().call(THREAD, "code_trace", { name: "x", depth: 9 })).isError).toBe(true);
    expect((await tools().call(THREAD, "query_graph", { query: "MATCH (n) RETURN n" })).content).toMatch(/no code index tool/);
    expect(calls).toHaveLength(0);
  });

  it("marks the session's changed files and searches them directly", async () => {
    gitOut = { diff: "src/users.ts\u0000", untracked: "src/new.ts\u0000" };
    await writeFile(join(root, API, "src", "new.ts"), "export const getUser = 1;\n");
    answers.search_graph = () => ({ text: search([["getUser", "Function", "1-1", 0, 0, null]]), isError: false });
    const result = await tools().call(THREAD, "code_search", { query: "getUser", kind: "symbol" });
    expect(result.content).toContain("src/users.ts:1");
    expect(result.content).toContain("(changed in this session: read the file for current code)");
    expect(result.content).toContain("In files changed in this session");
    // rg runs over the changed files alone, as a fixed string.
    expect(rgArgs).toHaveLength(1);
    expect(rgArgs[0]).toContain("--fixed-strings");
    expect(rgArgs[0]!.slice(rgArgs[0]!.indexOf("--") + 1)).toEqual(["src/users.ts", "src/new.ts"]);
  });

  it("does not mark another project's files with this session's changes", async () => {
    gitOut = { diff: "src/users.ts\u0000", untracked: "" };
    answers.search_graph = () => ({ text: search([["getUser", "Function", "1-1", 0, 0, null]]), isError: false });
    const result = await tools().call(THREAD, "code_search", { query: "getUser", kind: "symbol", project: "mobile" });
    expect(result.content).not.toContain("changed in this session");
    expect(rgArgs).toHaveLength(0);
  });

  it("keeps an outline's path inside the project", async () => {
    const t = tools();
    for (const path of ["../" + FOREIGN + "/src/x.ts", "/etc/passwd", join(root, FOREIGN, "src")]) {
      const result = await t.call(THREAD, "code_outline", { path });
      expect(result.isError).toBe(true);
      expect(result.content).toMatch(/is not inside api/);
    }
    expect(calls).toHaveLength(0);
    answers.get_file_outline = () => ({ text: JSON.stringify({ cols: ["name", "label", "lines", "qn"], rows: [["getUser", "Function", "1-1", "src.users.getUser"]], total: 1 }), isError: false });
    const ok = await t.call(THREAD, "code_outline", { path: "./src/users.ts" });
    expect(ok.content).toContain("src/users.ts");
    expect(ok.content).toContain("1  Function  getUser");
    expect(calls.at(-1)!.args).toMatchObject({ file_path: "src/users.ts", project: codeIndexProjectName(API) });
  });

  it("links only projects of the session's workspace", async () => {
    const t = new CodeIndexTools({
      db: fakeDb(world),
      call: async () => ({ text: "{}", isError: false }),
      workspaceRoot: root,
      workspaceAllows: async () => true,
      unavailable: () => null,
      rows: async () => rows,
      links: async (_ws, serving) => {
        // The service is only ever handed this workspace's projects.
        expect(serving.map((p) => p.name)).toEqual(["api", "mobile"]);
        return {
          links: [
            {
              kind: "CROSS_HTTP_CALLS",
              contract: "GET /users/{id}",
              from: { projectId: MOBILE, projectName: "mobile", projectHash: "bbb222", file: "src/api/users.ts", line: 42, symbol: "src.api.fetchUser" },
              to: { projectId: API, projectName: "api", projectHash: "aaa111", file: "app/Http/UserController.php", line: 18, symbol: "UserController.show" },
            },
          ],
          truncated: false,
        };
      },
    });
    const result = await t.call(THREAD, "code_links", {});
    expect(result.content).toBe("GET /users/{id}\n  mobile src/api/users.ts:42 fetchUser → api (this session) app/Http/UserController.php:18 show");
    expect((await t.call(THREAD, "code_links", { contract: "/orders" })).content).toMatch(/No links match/);
    expect((await t.call(THREAD, "code_links", { project: "secret" })).content).toMatch(/No such project/);
  });

  it("pages the full search in the caller's thread", async () => {
    answers.search_graph = () => ({
      text: search(Array.from({ length: 30 }, (_, i) => [`fn${i}`, "Function", String(i + 1), 0, 0, "fn()"])),
      isError: false,
    });
    const store = vi.fn(async () => ({ id: "out_1234567890", bytes: 2000, lines: 30 }));
    const t = tools({ store, call: vi.fn() });
    const out = await t.call(THREAD, "code_search", { query: "fn", kind: "symbol" });
    expect(out.content).toContain("10 more hits");
    expect(out.content).toContain("out_1234567890");
    expect(Buffer.byteLength(out.content)).toBeLessThan(8192);
    expect(store).toHaveBeenCalledWith(expect.objectContaining({ threadId: THREAD, text: expect.stringContaining("fn29") }));
    const small = await t.call(THREAD, "code_search", { query: "fn", kind: "symbol", limit: 2 });
    expect(small.content).not.toContain("fn2");
    expect(store).toHaveBeenCalledTimes(1);
  });

  it("caps every answer at max_tokens", async () => {
    answers.search_graph = () => ({
      text: search(Array.from({ length: 30 }, (_, i) => [`fn${i}`, "Function", `${i + 1}`, 0, 0, "x".repeat(150)])),
      isError: false,
    });
    const result = await tools().call(THREAD, "code_search", { query: "fn", kind: "symbol", limit: 30, max_tokens: 200 });
    expect(Buffer.byteLength(result.content)).toBeLessThanOrEqual(200 * 4 + 120);
    expect(result.content).toMatch(/left out: raise max_tokens/);
  });
});

describe("cap", () => {
  it("keeps whole lines and says how many it left out", () => {
    expect(cap(["a", "b", "c"], 100)).toBe("a\nb\nc");
    expect(cap(["aaaa", "bbbb", "cccc"], 10)).toBe("aaaa\nbbbb\n… 1 more line left out: raise max_tokens or narrow the request.");
    expect(cap([], 10)).toBe("(nothing)");
  });
});
