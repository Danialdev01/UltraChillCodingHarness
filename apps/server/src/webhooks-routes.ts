import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Principal } from "./auth.js";
import { WEBHOOK_EVENTS, type WebhookService } from "./webhooks.js";

/**
 * Settings -> API access -> Webhooks:
 *
 *   GET    /api/webhooks                           the account's webhooks, never a secret
 *   POST   /api/webhooks                           make one -> { webhook, secret }, the secret shown once
 *   PATCH  /api/webhooks/:id                       change it, turn it on or off
 *   DELETE /api/webhooks/:id
 *   POST   /api/webhooks/:id/secret                a new signing secret, shown once
 *   POST   /api/webhooks/:id/test                  send a test notice now
 *   GET    /api/webhooks/:id/deliveries            the last 50
 *   POST   /api/webhooks/:id/deliveries/:deliveryId/resend
 *
 * Only a signed-in browser may: a leaked key that could add a webhook would
 * go on listening after the key was revoked.
 */
export interface WebhookRouteDeps {
  principal(request: FastifyRequest): Promise<Principal | null>;
  webhooks: WebhookService;
}

const Fields = z.object({
  name: z.string().trim().min(1).max(80),
  url: z.string().trim().min(1).max(2_000),
  events: z
    .array(z.enum(WEBHOOK_EVENTS))
    .min(1, "choose at least one event")
    .transform((events) => [...new Set(events)]),
  workspaceId: z.string().uuid().nullable(),
});
const Create = Fields.extend({ workspaceId: Fields.shape.workspaceId.default(null) });
const Change = Fields.partial().extend({ enabled: z.boolean().optional() });

type WithId = { Params: { id: string } };
const absent = { error: "no such webhook" };

export function registerWebhookRoutes(app: FastifyInstance, deps: WebhookRouteDeps): void {
  const { webhooks } = deps;
  /** Each of these reaches out to another server. */
  const sending = { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } };

  async function owner(request: FastifyRequest, reply: FastifyReply): Promise<string | null> {
    const principal = await deps.principal(request);
    if (!principal || principal.pending || principal.apiKey) {
      void reply.code(401).send({ error: "unauthorized" });
      return null;
    }
    const params = request.params as { id?: string; deliveryId?: string };
    for (const id of [params.id, params.deliveryId]) {
      if (id === undefined || z.string().uuid().safeParse(id).success) continue;
      void reply.code(404).send(absent);
      return null;
    }
    return principal.userId;
  }

  function read<S extends z.ZodTypeAny>(schema: S, body: unknown, reply: FastifyReply): z.output<S> | null {
    const parsed = schema.safeParse(body ?? {});
    if (parsed.success) return parsed.data as z.output<S>;
    void reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "invalid body" });
    return null;
  }

  app.get("/api/webhooks", async (request, reply) => {
    const userId = await owner(request, reply);
    if (!userId) return reply;
    return { webhooks: await webhooks.list(userId), available: webhooks.available };
  });

  app.post("/api/webhooks", async (request, reply) => {
    const userId = await owner(request, reply);
    if (!userId) return reply;
    const input = read(Create, request.body, reply);
    if (!input) return reply;
    const made = await webhooks.create(userId, input);
    return "error" in made ? reply.code(409).send(made) : reply.code(201).send(made);
  });

  app.patch<WithId>("/api/webhooks/:id", async (request, reply) => {
    const userId = await owner(request, reply);
    if (!userId) return reply;
    const change = read(Change, request.body, reply);
    if (!change) return reply;
    if (Object.keys(change).length === 0) return reply.code(400).send({ error: "nothing to change" });
    const webhook = await webhooks.update(userId, request.params.id, change);
    if (!webhook) return reply.code(404).send(absent);
    return "error" in webhook ? reply.code(409).send(webhook) : { webhook };
  });

  app.delete<WithId>("/api/webhooks/:id", async (request, reply) => {
    const userId = await owner(request, reply);
    if (!userId) return reply;
    return (await webhooks.remove(userId, request.params.id)) ? { ok: true } : reply.code(404).send(absent);
  });

  app.post<WithId>("/api/webhooks/:id/secret", async (request, reply) => {
    const userId = await owner(request, reply);
    if (!userId) return reply;
    const made = await webhooks.rotate(userId, request.params.id);
    if (!made) return reply.code(404).send(absent);
    return "error" in made ? reply.code(409).send(made) : made;
  });

  app.post<WithId>("/api/webhooks/:id/test", sending, async (request, reply) => {
    const userId = await owner(request, reply);
    if (!userId) return reply;
    const delivery = await webhooks.test(userId, request.params.id);
    return delivery ? { delivery } : reply.code(404).send(absent);
  });

  app.get<WithId>("/api/webhooks/:id/deliveries", async (request, reply) => {
    const userId = await owner(request, reply);
    if (!userId) return reply;
    const deliveries = await webhooks.deliveries(userId, request.params.id);
    return deliveries ? { deliveries } : reply.code(404).send(absent);
  });

  app.post<{ Params: { id: string; deliveryId: string } }>("/api/webhooks/:id/deliveries/:deliveryId/resend", sending, async (request, reply) => {
    const userId = await owner(request, reply);
    if (!userId) return reply;
    const delivery = await webhooks.resend(userId, request.params.id, request.params.deliveryId);
    if (!delivery) return reply.code(404).send({ error: "no such delivery, or it is still being sent" });
    return "error" in delivery ? reply.code(409).send(delivery) : { delivery };
  });
}
