import { expect, it } from "vitest";
import { cloudProjects, folderName, folderRefusal, isHere, withCloud, type CloudProject, type LocalProject } from "./computer.js";

const local = (over: Partial<LocalProject>): LocalProject => ({ id: "l", hash: "local1", name: "shop", path: "/home/me/shop", repo: null, cloudProjectId: null, sessions: [], ...over });
const cloud: CloudProject[] = [
  { id: "c1", hash: "cloud1", name: "Shop", repoUrl: "https://github.com/acme/shop.git" },
  { id: "c2", hash: "cloud2", name: "Notes", repoUrl: null },
];

it("matches by repository address or sync link, never by name", () => {
  const listed = withCloud([local({ repo: "github.com/acme/shop" }), local({ cloudProjectId: "c2" }), local({ name: "Shop" }), local({ repo: "github.com/acme/other" })], cloud);
  expect(listed.map((p) => p.cloud?.hash ?? null)).toEqual(["cloud1", "cloud2", null, null]);
  expect(isHere(cloud[0]!, [local({ repo: "github.com/acme/shop" })])).toBe(true);
  // Two projects without an address are not the same one.
  expect(isHere(cloud[1]!, [local({})])).toBe(false);
});

it("takes only a clone of the project's own repository", () => {
  expect(folderRefusal("git@github.com:Acme/Shop.git", cloud[0]!)).toBeNull();
  expect(folderRefusal("https://github.com/acme/other", cloud[0]!)).toContain("another repository");
  expect(folderRefusal(null, cloud[0]!)).toContain("no Git remote");
  expect(folderRefusal("https://github.com/acme/shop", cloud[1]!)).toContain("no Git repository address");
  // A folder inside the clone answers with the clone's own remote.
  expect(folderRefusal("https://github.com/acme/shop", cloud[0]!, "/home/me/shop")).toContain("Choose /home/me/shop");
});

it("names the clone's folder safely", () => {
  expect(folderName(cloud[0]!)).toBe("shop");
  expect(folderName({ name: "../My notes", repoUrl: null })).toBe("My-notes");
  expect(folderName({ name: "con", repoUrl: null })).toBe("project");
});

it("reads every open workspace once", async () => {
  const asked: string[] = [];
  const projects = await cloudProjects(async (path) => {
    asked.push(path);
    const workspaces = [{ id: "a", hash: "aaa" }, { id: "b", hash: "bbb" }, { id: "c", hash: "ccc", archived: true }, { id: "s", hash: "sss", kind: "skills" }];
    return { workspaces, activeWorkspaceId: "a", projects: [cloud[path.includes("bbb") ? 1 : 0]] };
  });
  expect(asked).toEqual(["/api/bootstrap", "/api/bootstrap?ws=bbb"]);
  expect(projects.map((p) => p.id)).toEqual(["c1", "c2"]);
});
