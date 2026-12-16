import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import type { Database } from "@ucch/db";
import { registerSkillRoutes } from "./skills-routes.js";

vi.mock("./skills.js", () => ({ listSkills: async () => [], skillCount: async () => 0 }));

it("offers four starters without installing them and accepts each through SKILL.md import", async () => {
  const app = Fastify();
  const values = vi.fn((fields: { name: string }) => ({ returning: async () => [{ name: fields.name }] }));
  const db = { insert: () => ({ values }) } as unknown as Database;
  registerSkillRoutes(app, { db, principal: async () => ({ userId: "owner" }) });
  const url = "/api/account/skills";
  try {
    const result = await app.inject({ method: "GET", url });
    const { starters } = result.json<{ starters: { name: string; description: string; skillMd: string }[] }>();
    expect(values).not.toHaveBeenCalled();
    expect(starters.map((s) => s.name)).toEqual([
      "verify-before-done",
      "systematic-debugging",
      "write-plan",
      "execute-plan",
    ]);
    for (const { name, description, skillMd } of starters) {
      const response = await app.inject({ method: "POST", url, payload: { skillMd, fileName: "SKILL.md" } });
      expect(response.statusCode).toBe(201);
      expect(values).toHaveBeenLastCalledWith({
        name,
        description,
        userId: "owner",
        body: expect.stringContaining("obra/superpowers"),
      });
    }
  } finally {
    await app.close();
  }
});
