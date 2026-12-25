import type { DomainEvent } from "@ucch/protocol";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";

import { checkTextPrompt, nextPromptPrompt, parseNextPrompt, parseTextFixes } from "./writing-assist.js";

type SessionRequest = { cookies: Record<string, string | undefined> };

export interface WritingAssistDeps {
  /** The signed-in person, or null. */
  userFor(request: SessionRequest): Promise<string | null>;
  canRead(userId: string, threadId: string): Promise<boolean>;
  /** `AgentTurnReactor.askCheap`. */
  ask(input: {
    threadId: string;
    userId: string;
    prompt: (history: readonly DomainEvent[]) => string | null;
    signal: AbortSignal;
  }): Promise<string | null>;
  now?: () => number;
}

const TIMEOUT_MS = 30_000;
const MINUTE_MS = 60_000;
const PER_MINUTE = { check: 20, guess: 10 } as const;
/** Guesses kept, newest last: extra tabs on a session do not pay for another. */
const GUESSES_KEPT = 500;

const CheckBody = z.object({
  sentences: z
    .array(z.string().min(1))
    .min(1)
    .max(20)
    .refine((all) => all.reduce((sum, text) => sum + text.length, 0) <= 4_000, "too much text"),
});
const GuessBody = z.object({ turn: z.string().min(1).max(100) });

type Kind = keyof typeof PER_MINUTE;

/**
 * The composer's writing help. Both answer from a small model on the
 * session's own harness, billed to the person typing. A model that cannot
 * answer is "no suggestion", never an error to show; what was typed is not
 * logged.
 */
export function registerWritingAssistRoutes(app: FastifyInstance, deps: WritingAssistDeps): void {
  const now = deps.now ?? Date.now;
  const recent = new Map<string, number[]>();
  const running = new Map<string, AbortController>();
  const guesses = new Map<string, Promise<string | null>>();

  /** Whether this person may ask once more this minute. */
  function allowed(kind: Kind, userId: string): boolean {
    const key = `${kind}:${userId}`;
    const since = now() - MINUTE_MS;
    const times = (recent.get(key) ?? []).filter((at) => at > since);
    const ok = times.length < PER_MINUTE[kind];
    if (ok) times.push(now());
    recent.set(key, times);
    return ok;
  }

  /** One call of a kind per person: a newer one stops the older. */
  async function ask(
    kind: Kind,
    userId: string,
    threadId: string,
    prompt: (history: readonly DomainEvent[]) => string | null,
    reply: FastifyReply | null,
  ): Promise<string | null> {
    const key = `${kind}:${userId}`;
    running.get(key)?.abort();
    const controller = new AbortController();
    running.set(key, controller);
    const stop = () => controller.abort();
    reply?.raw.once("close", stop);
    try {
      return await deps.ask({ threadId, userId, prompt, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(TIMEOUT_MS)]) });
    } finally {
      reply?.raw.off("close", stop);
      if (running.get(key) === controller) running.delete(key);
    }
  }

  async function reader(request: SessionRequest & { params: { id: string } }, reply: FastifyReply): Promise<string | null> {
    const userId = await deps.userFor(request);
    if (!userId) {
      await reply.code(401).send({ error: "unauthorized" });
      return null;
    }
    const { id } = request.params;
    if (!z.string().uuid().safeParse(id).success || !(await deps.canRead(userId, id))) {
      await reply.code(404).send({ error: "session not found" });
      return null;
    }
    return userId;
  }

  app.post<{ Params: { id: string } }>("/api/threads/:id/next-prompt", async (request, reply) => {
    const userId = await reader(request, reply);
    if (!userId) return reply;
    const body = GuessBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "name the turn to guess after" });
    const threadId = request.params.id;
    const key = `${userId}:${threadId}:${body.data.turn}`;
    let guess = guesses.get(key);
    if (!guess) {
      if (!allowed("guess", userId)) return reply.code(429).send({ error: "too many guesses; try again in a minute" });
      // Not tied to this request: another tab may be waiting on the same one.
      guess = ask("guess", userId, threadId, nextPromptPrompt, null).then((text) => (text === null ? null : parseNextPrompt(text)));
      guesses.set(key, guess);
      if (guesses.size > GUESSES_KEPT) guesses.delete(guesses.keys().next().value!);
    }
    try {
      return { text: await guess };
    } catch (error) {
      if (guesses.get(key) === guess) guesses.delete(key);
      request.log.debug({ err: error }, "no next prompt");
      return { text: null };
    }
  });

  app.post<{ Params: { id: string } }>("/api/threads/:id/check-text", async (request, reply) => {
    const userId = await reader(request, reply);
    if (!userId) return reply;
    const body = CheckBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "send 1 to 20 sentences, at most 4,000 characters" });
    if (!allowed("check", userId)) return reply.code(429).send({ error: "too many checks; try again in a minute" });
    const { sentences } = body.data;
    try {
      const answer = await ask("check", userId, request.params.id, () => checkTextPrompt(sentences), reply);
      return { checked: true, fixes: parseTextFixes(answer ?? "", sentences) };
    } catch (error) {
      request.log.debug({ err: error }, "text not checked");
      return { checked: false, fixes: [] };
    }
  });
}
