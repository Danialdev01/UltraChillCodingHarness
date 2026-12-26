import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { registerSkillRoutes, type SkillRouteDeps } from "./skills-routes.js";
import { memorySkillStore } from "./skills.test-support.js";

it("offers four starters without installing them and accepts each through SKILL.md import", async () => {
  const app = Fastify();
  const create = vi.fn(async (_userId: string, fields: { name: string }) => ({ id: "id", name: fields.name }));
  registerSkillRoutes(app, {
    store: memorySkillStore().store,
    library: { create } as unknown as SkillRouteDeps["library"],
    auditor: { queue: () => {} },
    principal: async () => ({ userId: "owner" }),
  });
  const url = "/api/account/skills";
  try {
    const result = await app.inject({ method: "GET", url });
    const { starters } = result.json<{ starters: { name: string; description: string; skillMd: string }[] }>();
    expect(create).not.toHaveBeenCalled();
    expect(starters.map((s) => s.name)).toEqual([
      "verify-before-done",
      "systematic-debugging",
      "write-plan",
      "execute-plan",
    ]);
    for (const { name, description, skillMd } of starters) {
      const response = await app.inject({ method: "POST", url, payload: { skillMd, fileName: "SKILL.md" } });
      expect(response.statusCode).toBe(201);
      expect(create).toHaveBeenLastCalledWith(
        "owner",
        { name, description, body: expect.stringContaining("obra/superpowers") },
        expect.toSatisfy((source) => source === null || typeof source === "string"),
      );
    }
  } finally {
    await app.close();
  }
});
