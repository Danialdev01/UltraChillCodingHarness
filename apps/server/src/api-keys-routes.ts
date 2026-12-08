import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { API_KEY_ACCESS, type ApiKeyStore } from "./api-keys.js";
import type { Principal } from "./auth.js";

/**
 * Settings -> API keys.
 *
 *   GET    /api/api-keys        the account's live keys, never a token
 *   POST   /api/api-keys        { name, access, expiresInDays? } -> { key, token }, the token shown once
 *   DELETE /api/api-keys/:id    revoke
 *
 * Only a signed-in browser manages keys: a request made with a key is refused
 * here (and before it reaches here, by `apiKeyRefusal`).
 */

export interface ApiKeyRouteDeps {
  principal(request: FastifyRequest): Promise<Principal | null>;
  store: ApiKeyStore;
}

const CreateBody = z.object({
  name: z.string().trim().min(1).max(80),
  access: z.enum(API_KEY_ACCESS).default("write"),
  /** Omitted or null: the key never expires. */
  expiresInDays: z.number().int().min(1).max(3650).nullable().optional(),
});

export function registerApiKeyRoutes(app: FastifyInstance, deps: ApiKeyRouteDeps): void {
  async function signedIn(request: FastifyRequest) {
    const principal = await deps.principal(request);
    if (!principal || principal.pending || principal.apiKey) return null;
    return principal;
  }

  app.get("/api/api-keys", async (request, reply) => {
    const principal = await signedIn(request);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    return { keys: await deps.store.list(principal.userId) };
  });

  app.post("/api/api-keys", async (request, reply) => {
    const principal = await signedIn(request);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    const parsed = CreateBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "invalid body" });
    const { name, access, expiresInDays } = parsed.data;
    const expiresAt = expiresInDays ? new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000) : null;
    const made = await deps.store.create(principal.userId, { name, access, expiresAt });
    if ("error" in made) return reply.code(409).send({ error: made.error });
    return reply.code(201).send(made);
  });

  app.delete<{ Params: { id: string } }>("/api/api-keys/:id", async (request, reply) => {
    const principal = await signedIn(request);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    if (!z.string().uuid().safeParse(request.params.id).success) return reply.code(404).send({ error: "no such key" });
    if (!(await deps.store.revoke(principal.userId, request.params.id))) return reply.code(404).send({ error: "no such key" });
    return { ok: true };
  });
}
