import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { describe, expect, it } from "vitest";
import { Readable } from "node:stream";
import { checkSiteGrant, registerFileShareRoutes, siteGrant, type FileShareRouteDeps } from "./file-shares-routes.js";
import type { LiveShare, ShareAccess } from "./file-shares.js";
import { contentVersion } from "./files.js";

const PROJECT = "00000000-0000-4000-8000-000000000001";
const ALICE = "00000000-0000-4000-8000-0000000000a1";
const BOB = "00000000-0000-4000-8000-0000000000b1";
/** Alice is a member of workspace `w`; Bob is not. */
const MEMBERS = new Set([ALICE]);
const KEY = Buffer.alloc(32, 7);
const EMAILS: Record<string, string> = { [ALICE]: "alice@example.com", [BOB]: "bob@example.com" };

const SHARES: Record<string, LiveShare & { recipients: Record<string, ShareAccess> }> = {
  publicview000000000000: {
    id: "s1", workspaceId: "w", projectId: PROJECT, projectName: "Demo", paths: ["a.txt"],
    audience: "public", publicAccess: "view", recipients: {},
  },
  publicedit000000000000: {
    id: "s2", workspaceId: "w", projectId: PROJECT, projectName: "Demo", paths: ["a.txt"],
    audience: "public", publicAccess: "edit", recipients: {},
  },
  publicfolder0000000000: {
    id: "s4", workspaceId: "w", projectId: PROJECT, projectName: "Demo", paths: ["docs"],
    audience: "public", publicAccess: "view", recipients: {},
  },
  members000000000000000: {
    id: "s5", workspaceId: "w", projectId: PROJECT, projectName: "Demo", paths: ["site"],
    audience: "members", publicAccess: "view", recipients: {},
  },
  people0000000000000000: {
    id: "s3", workspaceId: "w", projectId: PROJECT, projectName: "Demo", paths: ["a.txt", "b.png"],
    audience: "users", publicAccess: "view", recipients: { "alice@example.com": "edit", "bob@example.com": "view" },
  },
};

async function build() {
  const disk = new Map<string, string>([
    ["a.txt", "hello\n"],
    [".env", "SECRET=1"],
    ["docs/intro.md", "# Intro\n"],
    ["docs/guide/setup.md", "setup\n"],
    ["site/index.html", "<link rel=stylesheet href=style.css>"],
    ["site/style.css", "body{}"],
  ]);
  const signIns: string[] = [];
  const deps: FileShareRouteDeps = {
    principalFor: async (cookies) => (cookies.ucch_session ? { userId: cookies.ucch_session } : null),
    shares: {
      async create() { throw new Error("unused"); },
      async list() { return []; },
      async update() { throw new Error("unused"); },
      async revoke() { return false; },
      async resolve(token) { return SHARES[token] ?? null; },
      async recipientAccess(shareId, email) {
        const share = Object.values(SHARES).find((s) => s.id === shareId);
        return share?.recipients[email.toLowerCase()] ?? null;
      },
      async sharedWith() { return []; },
      async isMember(_workspaceId, userId) { return MEMBERS.has(userId); },
    },
    findProject: async () => null,
    isMemberEmail: async (_workspaceId, email) => email === EMAILS[ALICE],
    grantKey: KEY,
    emailOf: async (userId) => EMAILS[userId] ?? null,
    files: {
      async readPublic(_tree, path) {
        if (path === ".env") return { kind: "missing" };
        const content = disk.get(path);
        return content === undefined ? { kind: "missing" } : { kind: "text", content, version: contentVersion(content) };
      },
      async readBytesPublic(_tree, path, _range, maxBytes = 99) {
        const content = disk.get(path);
        if (content === undefined) return { kind: "missing" };
        if (content.length > maxBytes) return { kind: "too_large", size: content.length };
        return { kind: "file", size: content.length, range: null, stream: Readable.from([content]) };
      },
      async filesUnder(_tree, folder) {
        const paths = [...disk.keys()].filter((p) => p.startsWith(`${folder}/`));
        return paths.length > 0 ? { folder, paths, truncated: false } : null;
      },
      async write(_tree, path, content) {
        disk.set(path, content);
        return "modified";
      },
    } as FileShareRouteDeps["files"],
    emailSignIn: {
      async next(email) { return email === "alice@example.com" ? "password" : "set-password"; },
      async signIn(_request, _reply, email) {
        signIns.push(email);
        return email === "alice@example.com" ? ALICE : BOB;
      },
    },
    changed: async () => {},
  };
  const app = Fastify();
  await app.register(cookie);
  registerFileShareRoutes(app, deps);
  return { app, disk, signIns };
}

const as = (userId: string) => ({ cookie: `ucch_session=${userId}` });

describe("share links, as a visitor", () => {
  it("a public view link reads, never writes, and reaches only its own files", async () => {
    const { app } = await build();
    const open = await app.inject({ method: "GET", url: "/api/shares/publicview000000000000" });
    expect(open.json()).toMatchObject({ access: "view", paths: ["a.txt"] });
    const read = await app.inject({ method: "GET", url: "/api/shares/publicview000000000000/file?path=a.txt" });
    expect(read.json()).toMatchObject({ content: "hello\n" });
    const other = await app.inject({ method: "GET", url: "/api/shares/publicview000000000000/file?path=.env" });
    expect(other.statusCode).toBe(404);
    const write = await app.inject({
      method: "PUT",
      url: "/api/shares/publicview000000000000/file",
      payload: { path: "a.txt", content: "nope" },
    });
    expect(write.statusCode).toBe(403);
  });

  it("a shared folder lists and reads the files inside it, and nothing outside", async () => {
    const { app, disk } = await build();
    const open = await app.inject({ method: "GET", url: "/api/shares/publicfolder0000000000" });
    expect(open.json().paths).toEqual(["docs/intro.md", "docs/guide/setup.md"]);
    // Added after the link was made: in it all the same.
    disk.set("docs/later.md", "later\n");
    const again = await app.inject({ method: "GET", url: "/api/shares/publicfolder0000000000" });
    expect(again.json().paths).toContain("docs/later.md");
    const read = await app.inject({ method: "GET", url: "/api/shares/publicfolder0000000000/file?path=docs/guide/setup.md" });
    expect(read.json()).toMatchObject({ content: "setup\n" });
    for (const path of ["a.txt", "docs/../a.txt", "docs/./intro.md", "docsx/intro.md"]) {
      const res = await app.inject({ method: "GET", url: `/api/shares/publicfolder0000000000/file?path=${encodeURIComponent(path)}` });
      expect(res.statusCode, path).toBe(404);
    }
  });

  it("downloads a file of any size, and holds only what is previewed whole to the cap", async () => {
    const { app, disk } = await build();
    const large = "x".repeat(100);
    for (const name of ["disk.img", "film.mp4", "photo.png"]) disk.set(`docs/${name}`, large);
    const raw = (name: string, query = "") =>
      app.inject({ method: "GET", url: `/api/shares/publicfolder0000000000/raw?path=docs/${name}${query}` });

    for (const name of ["disk.img", "film.mp4", "photo.png"]) {
      const res = await raw(name, "&download=1");
      expect(res.statusCode, name).toBe(200);
      expect(res.headers["content-disposition"], name).toBe("attachment");
      expect(res.body, name).toBe(large);
    }
    expect((await raw("disk.img")).statusCode).toBe(200);
    expect((await raw("film.mp4")).statusCode).toBe(200);
    expect((await raw("photo.png")).statusCode).toBe(413);
  });

  it("a public edit link saves without signing in", async () => {
    const { app, disk } = await build();
    const saved = await app.inject({
      method: "PUT",
      url: "/api/shares/publicedit000000000000/file",
      payload: { path: "a.txt", content: "new\n" },
    });
    expect(saved.statusCode).toBe(200);
    expect(disk.get("a.txt")).toBe("new\n");
  });

  it("a link for named people asks for a sign-in, then gives each their own access", async () => {
    const { app, disk } = await build();
    const anonymous = await app.inject({ method: "GET", url: "/api/shares/people0000000000000000" });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json()).toMatchObject({ signIn: true });

    const stranger = await app.inject({
      method: "POST",
      url: "/api/shares/people0000000000000000/identify",
      payload: { email: "eve@example.com" },
    });
    expect(stranger.statusCode).toBe(403);

    const step = await app.inject({
      method: "POST",
      url: "/api/shares/people0000000000000000/identify",
      payload: { email: "bob@example.com" },
    });
    expect(step.json()).toMatchObject({ next: "set-password" });

    const bob = await app.inject({ method: "GET", url: "/api/shares/people0000000000000000", headers: as(BOB) });
    expect(bob.json()).toMatchObject({ access: "view", signedInAs: "bob@example.com" });
    const bobWrites = await app.inject({
      method: "PUT",
      url: "/api/shares/people0000000000000000/file",
      headers: as(BOB),
      payload: { path: "a.txt", content: "bob\n" },
    });
    expect(bobWrites.statusCode).toBe(403);

    const alice = await app.inject({ method: "GET", url: "/api/shares/people0000000000000000", headers: as(ALICE) });
    expect(alice.json()).toMatchObject({ access: "edit" });
    const aliceWrites = await app.inject({
      method: "PUT",
      url: "/api/shares/people0000000000000000/file",
      headers: as(ALICE),
      payload: { path: "a.txt", content: "alice\n", ifVersion: contentVersion("hello\n") },
    });
    expect(aliceWrites.statusCode).toBe(200);
    expect(disk.get("a.txt")).toBe("alice\n");
  });

  it("refuses to sign in an address the link was not shared with", async () => {
    const { app, signIns } = await build();
    const res = await app.inject({
      method: "POST",
      url: "/api/shares/people0000000000000000/sign-in",
      payload: { email: "eve@example.com", password: "whatever1" },
    });
    expect(res.statusCode).toBe(403);
    expect(signIns).toEqual([]);
  });

  it("a revoked or unknown link is gone", async () => {
    const { app } = await build();
    const res = await app.inject({ method: "GET", url: "/api/shares/unknown000000000000000" });
    expect(res.statusCode).toBe(404);
  });
});

describe("members-only links", () => {
  it("opens for a signed-in member of the workspace, and for no one else", async () => {
    const { app } = await build();
    const anonymous = await app.inject({ method: "GET", url: "/api/shares/members000000000000000" });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json()).toMatchObject({ signIn: true });
    const outsider = await app.inject({ method: "GET", url: "/api/shares/members000000000000000", headers: as(BOB) });
    expect(outsider.statusCode).toBe(401);
    const member = await app.inject({ method: "GET", url: "/api/shares/members000000000000000", headers: as(ALICE) });
    expect(member.statusCode).toBe(200);
    expect(member.json()).toMatchObject({ access: "view", paths: ["site/index.html", "site/style.css"] });
  });

  it("signs in only a member's address", async () => {
    const { app } = await build();
    const outsider = await app.inject({
      method: "POST",
      url: "/api/shares/members000000000000000/identify",
      payload: { email: "bob@example.com" },
    });
    expect(outsider.statusCode).toBe(403);
    const member = await app.inject({
      method: "POST",
      url: "/api/shares/members000000000000000/identify",
      payload: { email: "alice@example.com" },
    });
    expect(member.statusCode).toBe(200);
  });
});

describe("website previews", () => {
  it("serve the shared site sandboxed, with a grant, and only its own files", async () => {
    const { app } = await build();
    const open = await app.inject({ method: "GET", url: "/api/shares/members000000000000000", headers: as(ALICE) });
    const grant = open.json().siteGrant as string;
    const base = `/api/shares/members000000000000000/site/${grant}`;

    const page = await app.inject({ method: "GET", url: `${base}/site/index.html` });
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-type"]).toContain("text/html");
    expect(page.headers["content-security-policy"]).toMatch(/^sandbox allow-scripts/);
    expect(page.headers["content-security-policy"]).not.toContain("allow-same-origin");
    expect(page.headers["x-frame-options"]).toBe("SAMEORIGIN");
    const css = await app.inject({ method: "GET", url: `${base}/site/style.css` });
    expect(css.body).toBe("body{}");
    const folder = await app.inject({ method: "GET", url: `${base}/site/` });
    expect(folder.statusCode).toBe(200);

    const outside = await app.inject({ method: "GET", url: `${base}/a.txt` });
    expect(outside.statusCode).toBe(404);
    const climb = await app.inject({ method: "GET", url: `${base}/site/..%2Fa.txt` });
    expect(climb.statusCode).toBe(404);
    const forged = await app.inject({ method: "GET", url: `/api/shares/members000000000000000/site/zz.${"A".repeat(43)}/site/index.html` });
    expect(forged.statusCode).toBe(404);
  });

  it("grants are tied to one share and expire", () => {
    const now = Date.now();
    const grant = siteGrant(KEY, "s5", now);
    expect(checkSiteGrant(KEY, "s5", grant, now)).toBe(true);
    expect(checkSiteGrant(KEY, "s1", grant, now)).toBe(false);
    expect(checkSiteGrant(KEY, "s5", grant, now + 3 * 60 * 60 * 1000)).toBe(false);
  });
});
