import { expect, it } from "vitest";
import { CloudSession, type CloudResponse } from "./cloud-session.js";
import { cloudPath } from "./peer.js";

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

it("opens only the cloud's settings pages and sessions from the local page", () => {
  expect(cloudPath("/workspace0001/p/project00001/session00001")).toBe("/workspace0001/p/project00001/session00001");
  expect(cloudPath("/setting/git-provider")).toBe("/setting/git-provider");
  for (const bad of ["//evil.example", "/setting/../api/x", "/workspace0001/p/project00001/../../api", "/workspace0001/p/project00001/session00001?x=1", "https://evil.example", 3]) expect(cloudPath(bad)).toBe("/");
});
