import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { registerComputerRoutes } from "./routes.js";

it("allows work only with the shell's own word, which this computer's page does not have", async () => {
  const allow = vi.fn(async () => ({ id: "grant" }));
  const decide = vi.fn(async () => true);
  const app = Fastify();
  registerComputerRoutes(app, {
    db: {} as never,
    service: { grants: { allow }, host: { decide } } as never,
    secret: "s3cret",
    principal: async () => ({ userId: "person", scopes: ["read", "write", "exec"] }) as never,
    signedIn: () => true,
    enabled: true,
  });
  const id = "33333333-3333-4333-8333-333333333333";
  const page = { "x-ucch-local": "s3cret" };
  const shell = { ...page, "x-ucch-picker": "s3cret" };
  const grant = { projectId: id, access: "normal", askEachTime: false, keep: true, maxConcurrent: 4 };
  const post = (url: string, headers: Record<string, string>, payload: object) => app.inject({ method: "POST", url, headers, payload }).then((r) => r.statusCode);

  expect(await post("/api/native/delegation/grants", page, grant)).toBe(403);
  expect(await post(`/api/native/delegation/requests/${id}`, page, { allow: true })).toBe(403);
  expect(allow).not.toHaveBeenCalled();
  expect(decide).not.toHaveBeenCalled();
  // Saying no takes nothing.
  expect(await post(`/api/native/delegation/requests/${id}`, page, { allow: false })).toBe(200);
  expect(await post("/api/native/delegation/grants", shell, grant)).toBe(200);
  expect(await post(`/api/native/delegation/requests/${id}`, shell, { allow: true })).toBe(200);
  await app.close();
});
