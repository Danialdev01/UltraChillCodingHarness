import { expect, it } from "vitest";
import { CloudSession, type CloudResponse } from "./cloud-session.js";
import { cloudPath, listProjects, moveFrom, peerPath, workspaceOf } from "./peer.js";

const reply = (status: number, body: unknown = {}): CloudResponse => ({ ok: status < 400, status, json: async () => body });

function setup() {
  const identity = { owner: null as string | null, signedInAs: null as string | null };
  let me: () => CloudResponse = () => reply(401);
  const session = new CloudSession(
    async (path) => (path === "/api/me" ? me() : reply(200, { sessionBranches: true })),
    () => identity,
    async () => {},
  );
  return { identity, session, answer: async (next: () => CloudResponse) => { me = next; await session.refresh(); } };
}
const ada = () => reply(200, { userId: "ada", name: "Ada", avatarUrl: "javascript:x" });

it("opens local projects for the first account, and to no other", async () => {
  const { session, answer } = setup();
  await answer(() => reply(401));
  expect(session.access).toBe("signed-out");
  await answer(ada);
  expect(session.access).toBe("owner");
  expect(session.profile).toMatchObject({ name: "Ada", avatarUrl: null, sessionBranches: true });
  await answer(() => reply(200, { userId: "eve" }));
  expect(session.access).toBe("other-account");
  await answer(() => reply(401));
  expect(session.access).toBe("signed-out");
  await answer(ada);
  expect(session.access).toBe("owner");
});

it("keeps them open while the server cannot be reached, but never before a sign-in", async () => {
  const offline = () => { throw new Error("net::ERR_INTERNET_DISCONNECTED"); };
  const fresh = setup();
  await fresh.answer(offline);
  expect(fresh.session.access).toBe("signed-out");
  const { session, answer } = setup();
  await answer(ada);
  for (const failure of [offline, () => reply(502), () => reply(403), () => reply(200, "<html>")]) {
    await answer(failure);
    expect(session.access).toBe("owner");
  }
  await answer(offline);
  expect(session.online).toBe(false);
});

it("lists names and titles only, without archived or settled sessions", async () => {
  const session = (hash: string, more = {}) => ({ hash, title: hash, status: "idle", lastActivityAt: hash, project: { id: "p1" }, ...more });
  const get = async (path: string) =>
    path.startsWith("/api/bootstrap")
      ? { workspaces: [{ id: "w1", hash: "workspace0001" }, { id: "w2", hash: "gone", archived: true }], activeWorkspaceId: "w1" }
      : { projects: [{ id: "p1", hash: "project00001", name: "App", stack: null, repoUrl: "secret" }], sessions: [session("session00001"), session("session00002"), session("session00003", { archivedAt: "x" }), session("session00004", { settleState: "settled" }), session("session00005", { sealed: true })] };
  const { projects, places } = await listProjects(get, "all");
  expect(projects).toEqual([{ hash: "project00001", name: "App", stack: null, sessions: [expect.objectContaining({ hash: "session00002" }), expect.objectContaining({ hash: "session00001" })] }]);
  expect(JSON.stringify(projects)).not.toContain("secret");

  expect(peerPath(places, { project: "project00001" })).toBe("/workspace0001/p/project00001");
  expect(peerPath(places, { project: "project00001", session: "session00001" })).toBe("/workspace0001/p/project00001/session00001");
  expect(peerPath(places, { project: "project00001", newSession: true })).toBe("/workspace0001?new-session=project00001");
  for (const bad of [null, {}, { project: "unlisted0001" }, { project: "project00001", session: "../../api" }, { project: ["project00001"] }]) {
    expect(peerPath(places, bad)).toBeNull();
  }
});

it("starts a move from the session on screen, or the one last worked in", () => {
  const at = (hash: string, lastActivityAt: string) => ({ hash, title: hash, status: "idle", lastActivityAt });
  const places = new Map([["project00001", { workspace: "workspace0001", kind: "project" }], ["project00002", { workspace: "workspace0002", kind: "session" }]]);
  const projects = [
    { hash: "project00001", name: "App", stack: null, sessions: [at("session00001", "2026-12-01"), at("session00002", "2026-12-03")] },
    // A quick session has no address of this kind, and cannot move.
    { hash: "project00002", name: "Quick", stack: null, sessions: [at("session00003", "2026-12-09")] },
  ];
  const origin = "http://127.0.0.1:4100";
  expect(moveFrom(`${origin}/workspace0001/p/project00001/session00001?x=1`, origin, { projects, places })).toBe("/workspace0001/p/project00001/session00001?move=1");
  for (const elsewhere of [null, `${origin}/setting/account`, "https://evil.example/workspace0001/p/project00001/session00001"]) {
    expect(moveFrom(elsewhere, origin, { projects, places })).toBe("/workspace0001/p/project00001/session00002?move=1");
  }
  expect(moveFrom(null, origin, { projects: [], places })).toBeNull();
});

it("opens only the cloud's settings pages and sessions from the local page", () => {
  expect(cloudPath("/workspace0001/p/project00001/session00001")).toBe("/workspace0001/p/project00001/session00001");
  expect(cloudPath("/setting/git-provider")).toBe("/setting/git-provider");
  for (const bad of ["//evil.example", "/setting/../api/x", "/workspace0001/p/project00001/../../api", "/workspace0001/p/project00001/session00001?x=1", "https://evil.example", 3]) expect(cloudPath(bad)).toBe("/");
  expect(workspaceOf("https://ucch.example/abcdefabcdef/p/x", "https://ucch.example")).toBe("abcdefabcdef");
  expect(workspaceOf("https://evil.example/abcdefabcdef", "https://ucch.example")).toBeNull();
});
