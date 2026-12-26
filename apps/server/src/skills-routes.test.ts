import Fastify from "fastify";
import { expect, it } from "vitest";
import { SkillLibrary, type SkillHome } from "./skill-folders.js";
import { registerSkillRoutes } from "./skills-routes.js";
import { hashSkill } from "./skills.js";
import { memorySkillStore } from "./skills.test-support.js";

async function server() {
  const memory = memorySkillStore();
  const queued: string[] = [];
  const home: SkillHome = { find: async () => null, ensure: async () => Promise.reject(new Error("unused")), ownerOf: async () => null, session: async () => "" };
  const library = new SkillLibrary({ store: memory.store, home, rootOf: () => "/nonexistent", changed: () => {}, onError: () => {} });
  const app = Fastify();
  registerSkillRoutes(app, {
    store: memory.store,
    library,
    auditor: { queue: (_u, id) => void queued.push(id) },
    principal: async (request) => (request.headers["x-user"] ? { userId: String(request.headers["x-user"]) } : null),
  });
  const call = (user: string, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: object) =>
    app.inject({ method, url, headers: user ? { "x-user": user } : {}, ...(payload ? { payload } : {}) });
  return { ...memory, app, call, queued };
}

it("keeps a skill to its owner on every route", async () => {
  const t = await server();
  const made = await t.call("ann", "POST", "/api/account/skills", { name: "a", description: "d", body: "b" });
  const url = `/api/account/skills/${made.json<{ id: string }>().id}`;
  const attempts = [
    ["GET", url],
    ["PUT", url, { name: "a", description: "d", body: "x", trigger: null, usageMode: null }],
    ["PATCH", `${url}/enabled`, { enabled: false }],
    ["DELETE", url],
    ["POST", `${url}/approve`, { contentHash: "x" }],
    ["POST", `${url}/audit`],
  ] as const;
  for (const [method, path, payload] of attempts) {
    expect((await t.call("bob", method, path, payload)).statusCode).toBe(404);
    expect((await t.call("", method, path, payload)).statusCode).toBe(401);
  }
  expect((await t.call("bob", "POST", "/api/account/skills/audit-all")).json()).toEqual({ ok: true, queued: 0 });
  expect(t.queued).toEqual([]);
  expect((await t.call("ann", "GET", url)).json()).toMatchObject({ body: "b", enabled: true, auditStatus: "pending", files: [] });
});

it("validates triggers, and approves only the content that was looked at", async () => {
  const t = await server();
  const fields = { name: "a", description: "d", body: "b" };
  const { id } = (await t.call("ann", "POST", "/api/account/skills", { ...fields, trigger: "shipit" })).json<{ id: string }>();
  expect((await t.call("ann", "POST", "/api/account/skills", { ...fields, name: "c", trigger: "shipit" })).statusCode).toBe(409);
  expect((await t.call("ann", "POST", "/api/account/skills", { ...fields, name: "c", trigger: "compact" })).statusCode).toBe(400);
  const url = `/api/account/skills/${id}`;
  expect((await t.call("ann", "POST", `${url}/approve`, { contentHash: "stale" })).statusCode).toBe(409);
  expect((await t.call("ann", "POST", `${url}/approve`, { contentHash: hashSkill(fields, []) })).statusCode).toBe(200);
  expect((await t.call("ann", "PUT", "/api/account/skill-usage", { mode: "permission" })).json()).toEqual({ usageMode: "permission" });
  const list = (await t.call("ann", "GET", "/api/account/skills")).json();
  expect(list).toMatchObject({ usageMode: "permission", skills: [{ name: "a", trigger: "shipit", auditStatus: "approved", fileCount: 0 }] });
});
