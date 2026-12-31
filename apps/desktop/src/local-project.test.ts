import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalProjects, newFolderName, parseNewProject, type LocalProjectDeps } from "./local-project.js";

const WS = "11111111-1111-4111-8111-111111111111";
const NODE = "22222222-2222-4222-8222-222222222222";
const LOCAL = "33333333-3333-4333-8333-333333333333";

let root: string;
let log: string[];
let fail: Record<string, { status: number; error: string }>;
const links = () => readdir(join(root, "node", "state", "sync", "links")).catch(() => [] as string[]);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "local-project-"));
  log = [];
  fail = {};
});
afterEach(() => rm(root, { recursive: true, force: true }));

function setUp(over: Partial<LocalProjectDeps> = {}) {
  const sent: { path: string; method: string; body: Record<string, unknown> }[] = [];
  const reply = (side: string, answers: Record<string, unknown>): LocalProjectDeps["cloud"] => async (path, init = {}) => {
    const key = `${init.method ?? "GET"} ${path}`;
    log.push(`${side} ${key}`);
    sent.push({ path, method: init.method ?? "GET", body: init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {} });
    if (fail[key]) return { ok: false, status: fail[key].status, json: async () => ({ error: fail[key]!.error }) };
    return key in answers ? { ok: true, status: 200, json: async () => answers[key] } : { ok: false, status: 404, json: async () => ({}) };
  };
  const deps: LocalProjectDeps = {
    cloud: reply("cloud", {
      "POST /api/account/native-projects": { id: "cloud-id", hash: "cloudhash", workspaceHash: "wshash" },
      "DELETE /api/projects/cloudhash": { ok: true },
      "POST /api/projects/cloudhash/computer-sessions/adopt": { added: [] },
    }),
    local: reply("local", { "GET /api/native/folders/localhash": { path: "/secret/place/app", defaultBranch: "trunk" }, "POST /api/native/delegation/grants": { grant: { id: "g" } } }),
    root,
    identity: () => ({ nodeId: NODE, owner: "owner", origin: "https://lead.test" }),
    pick: async () => (log.push("pick"), "/secret/place/app"),
    isRepo: async () => true,
    ask: async () => (log.push("ask"), "normal"),
    projectsDir: () => join(root, "UCCH"),
    open: async () => (log.push("open"), { hash: "localhash" }),
    projects: async () => [{ id: LOCAL, hash: "localhash", name: "app", path: "/secret/place/app", repo: null, cloudProjectId: null, sessions: [] }],
    sync: async () => void log.push("sync"),
    newId: () => "picked",
    ...over,
  };
  return { projects: new LocalProjects(deps), sent };
}
const folder = (more: object = {}) => ({ workspaceId: WS, name: "App", sync: false, source: { kind: "folder", folder: "picked", gitInit: false }, ...more });

describe("a new project on this computer", () => {
  it("picks the folder, asks, and only then makes anything", async () => {
    const { projects, sent } = setUp();
    expect(await projects.choose()).toEqual({ id: "picked", name: "app", git: true });
    expect(await projects.create(folder())).toEqual({ hash: "cloudhash", workspaceHash: "wshash", notes: [] });
    expect(log).toEqual(["pick", "ask", "open", "local GET /api/native/folders/localhash", "cloud POST /api/account/native-projects", "local POST /api/native/delegation/grants"]);
    expect(sent.find((s) => s.path.endsWith("native-projects"))!.body).toEqual({ workspaceId: WS, nodeId: NODE, name: "App", defaultBranch: "trunk" });
    expect(sent.find((s) => s.path.endsWith("grants"))!.body).toMatchObject({ projectId: LOCAL, access: "normal", askEachTime: false, keep: true });
    const link = JSON.parse(await readFile(join(root, "node", "state", "sync", "links", "localhash.json"), "utf8")) as object;
    expect(link).toEqual({ id: "cloud-id", hash: "cloudhash", workspaceId: WS, path: "/secret/place/app", owner: "owner", origin: "https://lead.test", native: true });
  });

  it("never tells the page or the lead server the path", async () => {
    const { projects, sent } = setUp();
    const shown = [await projects.choose(), await projects.create(folder())];
    expect(JSON.stringify(shown)).not.toContain("secret");
    expect(JSON.stringify(sent)).not.toContain("secret");
  });

  it("makes nothing when the permission is refused", async () => {
    const { projects } = setUp({ ask: async () => null });
    await projects.choose();
    expect(await projects.create(folder())).toBeNull();
    expect(log).toEqual(["pick"]);
    expect(await links()).toEqual([]);
  });

  it("takes no folder the person did not pick", async () => {
    const { projects } = setUp();
    await expect(projects.create(folder({ source: { kind: "folder", folder: "/etc" } }))).rejects.toThrow("Choose the folder again");
    expect(log).toEqual([]);
  });

  it("takes the cloud entry back when the permission cannot be saved", async () => {
    const { projects, sent } = setUp();
    fail["POST /api/native/delegation/grants"] = { status: 409, error: "Sign in to your cloud account first." };
    await projects.choose();
    await expect(projects.create(folder())).rejects.toThrow("Sign in to your cloud account first.");
    expect(sent.at(-1)).toMatchObject({ method: "DELETE", path: "/api/projects/cloudhash", body: { name: "App" } });
    expect(await links()).toEqual([]);
  });

  it("keeps the project when only file sync fails, and says so", async () => {
    const { projects } = setUp({ sync: async () => { throw new Error("offline"); } });
    await projects.choose();
    expect((await projects.create(folder({ sync: true })))!.notes).toEqual(["File sync was not turned on: offline"]);
    expect(await links()).toEqual(["localhash.json"]);
  });

  it("clones into the projects folder under a safe name, and says when it is taken", async () => {
    const calls: unknown[] = [];
    const { projects } = setUp({ open: async (...args) => (calls.push(args), { hash: "localhash" }) });
    await projects.create({ workspaceId: WS, name: "My/App", sync: false, source: { kind: "git", url: "https://git.test/a/b" } });
    expect(calls).toEqual([[join(root, "UCCH"), false, { name: "My-App", remote: "https://git.test/a/b" }]]);
    const taken = setUp({ open: async () => { throw new Error("EEXIST: file already exists, mkdir"); } });
    await expect(taken.projects.create({ workspaceId: WS, name: "App", source: { kind: "empty" } })).rejects.toThrow("There is already a folder at");
  });

  it("does not add a folder twice, but forgets a link whose cloud project is gone", async () => {
    const dir = join(root, "node", "state", "sync", "links");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "localhash.json"), JSON.stringify({ id: "old", hash: "oldhash", owner: "owner", origin: "https://lead.test", path: "/secret/place/app" }));
    const there = setUp();
    const cloud: LocalProjectDeps["cloud"] = async () => ({ ok: true, status: 200, json: async () => ({}) });
    const known = setUp({ cloud });
    await known.projects.choose();
    await expect(known.projects.create(folder())).rejects.toThrow("already a project in your cloud account");
    await there.projects.choose();
    expect(await there.projects.create(folder())).toMatchObject({ hash: "cloudhash" });
  });
});

it("adds a project that is already here, with its chats", async () => {
  const session = { id: "44444444-4444-4444-8444-444444444444", hash: "s", title: " ", branch: null };
  const { projects, sent } = setUp({ projects: async () => [{ id: LOCAL, hash: "localhash", name: "app", path: "/secret/place/app", repo: null, cloudProjectId: null, sessions: [session] }] });
  expect(await projects.add("localhash", WS)).toMatchObject({ hash: "cloudhash", notes: [] });
  expect(sent.at(-1)!.body).toEqual({ nodeId: NODE, sessions: [{ threadId: session.id, title: "Untitled" }] });
  await expect(projects.add("other", WS)).rejects.toThrow("no longer on this computer");
});

it("reads only what it knows from the page", () => {
  expect(() => parseNewProject({ workspaceId: "x", name: "a", source: { kind: "empty" } })).toThrow("workspace");
  expect(() => parseNewProject({ workspaceId: WS, name: " ", source: { kind: "empty" } })).toThrow("name");
  expect(() => parseNewProject({ workspaceId: WS, name: "a", source: { kind: "path", path: "/etc" } })).toThrow("folder or a repository");
  expect(newFolderName("..")).toBe("project");
  expect(newFolderName("con")).toBe("project");
  expect(newFolderName("a/../b")).toBe("a-..-b");
});
