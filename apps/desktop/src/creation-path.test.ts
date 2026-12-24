import { expect, it } from "vitest";
import { creationPath } from "./peer.js";

it("opens the requested project workspace even before its first project", async () => {
  const path = await creationPath(async url => {
    expect(url).toBe("/api/bootstrap?ws=abcdefgh1234");
    return { activeWorkspaceId: "b", workspaces: [{ id: "a", hash: "first123" }, { id: "b", hash: "abcdefgh1234" }] };
  }, "abcdefgh1234");
  expect(path).toBe("/abcdefgh1234?newProject=1");
});

it("never navigates to archived, session-only or malformed destinations", async () => {
  await expect(creationPath(async () => ({ workspaces: [
    { hash: "archived", archived: true }, { hash: "session1", kind: "session" }, { hash: "/evil.example" },
  ] }), null)).rejects.toThrow("workspace");
});
