import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { editorUrl, fileId, parseDiscovery, parseFileId, registerWopiRoutes, WopiTokens, type WopiProject } from "./wopi.js";

const DISCOVERY = `<?xml version="1.0" encoding="utf-8"?>
<wopi-discovery><net-zone name="external-http">
  <app name="writer"><action default="true" ext="docx" name="edit" urlsrc="https://cool.example/browser/abc/cool.html?"/></app>
  <app name="draw"><action ext="pdf" name="view" urlsrc="https://cool.example/browser/abc/cool.html?&lt;ui=UI_LLCC&amp;&gt;"/></app>
  <app name="draw2"><action ext="pdf" name="edit" urlsrc="https://cool.example/browser/abc/edit.html?"/></app>
</net-zone></wopi-discovery>`;

describe("wopi helpers", () => {
  it("signs tokens it alone accepts, until they expire", () => {
    const tokens = new WopiTokens("ab".repeat(32));
    const { token } = tokens.sign({ u: "user", h: "hash", s: null, f: "a.docx" }, 1000);
    expect(tokens.verify(token, 2000)?.f).toBe("a.docx");
    expect(tokens.verify(token, 1000 + 11 * 60 * 60 * 1000)).toBeNull();
    expect(new WopiTokens("cd".repeat(32)).verify(token, 2000)).toBeNull();
    const [body, mac] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ u: "user", h: "hash", s: null, f: "b.docx", x: 9e15 })).toString("base64url");
    expect(tokens.verify(`${forged}.${mac}`, 2000)).toBeNull();
    expect(body).toBeTruthy();
  });

  it("round-trips a file id and refuses junk", () => {
    const file = { h: "hash", s: "session", f: "docs/Report Q1.docx" };
    expect(parseFileId(fileId(file))).toEqual(file);
    expect(parseFileId("not-json")).toBeNull();
    expect(parseFileId(Buffer.from('["h", null, ""]').toString("base64url"))).toBeNull();
  });

  it("reads editors from discovery, preferring edit, without placeholders", () => {
    const urls = parseDiscovery(DISCOVERY);
    expect(urls.get("docx")).toBe("https://cool.example/browser/abc/cool.html?");
    expect(urls.get("pdf")).toBe("https://cool.example/browser/abc/edit.html?");
    expect(editorUrl(urls.get("docx")!, "https://h.example/api/wopi/files/x", "en")).toBe(
      "https://cool.example/browser/abc/cool.html?WOPISrc=https%3A%2F%2Fh.example%2Fapi%2Fwopi%2Ffiles%2Fx&lang=en",
    );
    expect(editorUrl("https://c/x", "s")).toBe("https://c/x?WOPISrc=s");
  });
});

describe("wopi routes", () => {
  let root: string;
  let app: ReturnType<typeof Fastify>;
  let member = true;
  let canWrite = true;
  const tokens = new WopiTokens(undefined);
  const saves: string[] = [];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "wopi-"));
    await writeFile(join(root, "a.docx"), "original");
    member = true;
    canWrite = true;
    saves.length = 0;
    app = Fastify();
    registerWopiRoutes<WopiProject>(app, {
      tokens,
      collaboraUrl: () => "https://cool.example",
      hostOrigin: "https://ucch.example",
      webOrigin: "https://ucch.example",
      bodyLimit: 1024 * 1024,
      principalFor: async (request) => (request.headers.cookie ? { userId: "user" } : null),
      project: async () => (member ? { id: "project", canWrite } : null),
      tree: async () => "project",
      displayName: async () => "Dani",
      resolve: (_tree, path) => {
        if (path.includes("..")) throw new Error("path escapes the workspace");
        return join(root, path);
      },
      readBytes: async (_tree, path) => readFile(join(root, path)).catch(() => null),
      writeBytes: async (_tree, path, bytes) => {
        await writeFile(join(root, path), bytes);
        return "modified";
      },
      overQuota: async () => null,
      saved: async (_tree, _project, path) => {
        saves.push(path);
      },
      fetch: (async () => new Response(DISCOVERY)) as typeof fetch,
      log: { warn: () => {} },
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });

  async function open(path = "a.docx") {
    const response = await app.inject({ method: "GET", url: `/api/projects/hash/collabora?path=${path}`, headers: { cookie: "s=1" } });
    return { response, body: response.json() as { url: string; accessToken: string } };
  }

  it("hands out an editor URL only to someone signed in", async () => {
    expect((await app.inject({ method: "GET", url: "/api/projects/hash/collabora?path=a.docx" })).statusCode).toBe(401);
    const { body } = await open();
    expect(body.url).toContain("WOPISrc=https%3A%2F%2Fucch.example%2Fapi%2Fwopi%2Ffiles%2F");
    expect((await open("a.zip")).response.statusCode).toBe(415);
  });

  it("serves file info and contents, and saves, with the token", async () => {
    const { body } = await open();
    const id = fileId({ h: "hash", s: null, f: "a.docx" });
    const token = encodeURIComponent(body.accessToken);
    const info = await app.inject({ method: "GET", url: `/api/wopi/files/${id}?access_token=${token}` });
    expect(info.json()).toMatchObject({ BaseFileName: "a.docx", Size: 8, UserCanWrite: true, UserFriendlyName: "Dani" });
    const contents = await app.inject({ method: "GET", url: `/api/wopi/files/${id}/contents?access_token=${token}` });
    expect(contents.body).toBe("original");

    const saved = await app.inject({
      method: "POST",
      url: `/api/wopi/files/${id}/contents?access_token=${token}`,
      headers: { "content-type": "application/octet-stream", "x-cool-wopi-timestamp": info.json().LastModifiedTime },
      payload: Buffer.from("edited"),
    });
    expect(saved.statusCode).toBe(200);
    expect(await readFile(join(root, "a.docx"), "utf8")).toBe("edited");
    expect(saves).toEqual(["a.docx"]);
  });

  it("refuses another file's id, a stale save, a read-only member and a former one", async () => {
    const { body } = await open();
    const token = encodeURIComponent(body.accessToken);
    const other = fileId({ h: "hash", s: null, f: "b.docx" });
    expect((await app.inject({ method: "GET", url: `/api/wopi/files/${other}?access_token=${token}` })).statusCode).toBe(401);

    const id = fileId({ h: "hash", s: null, f: "a.docx" });
    const before = (await stat(join(root, "a.docx"))).mtime.toISOString();
    await utimes(join(root, "a.docx"), new Date(), new Date(Date.now() + 5000));
    const stale = await app.inject({
      method: "POST",
      url: `/api/wopi/files/${id}/contents?access_token=${token}`,
      headers: { "content-type": "application/octet-stream", "x-cool-wopi-timestamp": before },
      payload: Buffer.from("lost"),
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toEqual({ COOLStatusCode: 1010, LOOLStatusCode: 1010 });

    canWrite = false;
    const readOnly = await app.inject({
      method: "POST",
      url: `/api/wopi/files/${id}/contents?access_token=${token}`,
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.from("nope"),
    });
    expect(readOnly.statusCode).toBe(401);

    member = false;
    expect((await app.inject({ method: "GET", url: `/api/wopi/files/${id}?access_token=${token}` })).statusCode).toBe(404);
    expect(await readFile(join(root, "a.docx"), "utf8")).toBe("original");
  });
});
