import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { MessageImage, ProviderId, ReasoningEffort, TASK_DESCRIPTION_MAX, type Task } from "@ucch/protocol";
import { SESSION_QUEUE_MAX, type QueueTask, type SessionQueue } from "./session-queue.js";

type AnyRequest = { cookies: Record<string, string | undefined>; headers: Record<string, string | string[] | undefined> };

export interface SessionQueueRouteDeps {
  queue: Pick<SessionQueue, "get" | "start" | "reorder" | "stop">;
  userFor(request: AnyRequest): Promise<string | null>;
  /** The thread's project when the caller may see it. */
  threadProject(userId: string, threadId: string): Promise<string | null>;
  /** Whether the caller may change the project's work (send in its sessions). */
  canWrite(userId: string, projectId: string): Promise<boolean>;
  task(taskId: string): Promise<Task | null>;
}

const Uuid = z.string().uuid();
/**
 * Room for the plan and the lines around it (`taskPrompt` in the browser),
 * and the attachment block after it: the task's files as a manifest, read
 * from the workspace by the agent rather than inlined (`taskMessage`).
 */
const Text = z.string().trim().min(1).max(TASK_DESCRIPTION_MAX + 40_000);

const StartBody = z.object({
  tasks: z
    .array(z.object({ taskId: Uuid, text: Text, images: z.array(MessageImage).max(8).optional() }))
    .min(1)
    .max(SESSION_QUEUE_MAX),
  provider: ProviderId,
  model: z.string().trim().min(1).max(200).optional(),
  effort: ReasoningEffort.optional(),
});
const OrderBody = z.object({ order: z.array(Uuid).max(SESSION_QUEUE_MAX) });

/**
 * A session's task queue, under `/api/threads/:id/queue`: planned tasks
 * sent one after the other in that session (`SessionQueue`).
 */
export function registerSessionQueueRoutes(app: FastifyInstance, deps: SessionQueueRouteDeps): void {
  const notFound = { error: "session not found" };

  /** The caller and the session's project, when the caller may do `need` there. */
  async function load(
    request: AnyRequest & { params: { id: string } },
    need: "read" | "write",
  ): Promise<{ userId: string; projectId: string } | { code: number; body: unknown }> {
    const userId = await deps.userFor(request);
    if (!userId) return { code: 401, body: { error: "unauthorized" } };
    if (!Uuid.safeParse(request.params.id).success) return { code: 404, body: notFound };
    const projectId = await deps.threadProject(userId, request.params.id);
    if (!projectId) return { code: 404, body: notFound };
    if (need === "write" && !(await deps.canWrite(userId, projectId))) {
      return { code: 403, body: { error: "your role cannot run tasks in this project" } };
    }
    return { userId, projectId };
  }

  app.get<{ Params: { id: string } }>("/api/threads/:id/queue", async (request, reply) => {
    const loaded = await load(request, "read");
    if ("code" in loaded) return reply.code(loaded.code).send(loaded.body);
    return { queue: deps.queue.get(request.params.id) };
  });

  app.put<{ Params: { id: string } }>("/api/threads/:id/queue", async (request, reply) => {
    const loaded = await load(request, "write");
    if ("code" in loaded) return reply.code(loaded.code).send(loaded.body);
    const parsed = StartBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "invalid queue" });

    const items: QueueTask[] = [];
    for (const { taskId, text, images } of parsed.data.tasks) {
      const task = await deps.task(taskId);
      if (!task || task.project?.id !== loaded.projectId) {
        return reply.code(400).send({ error: "every task must be in this session's project" });
      }
      if (task.stage !== "planned") return reply.code(409).send({ error: `“${task.title}” is not Planned any more` });
      if (task.assignee?.kind === "agent") {
        return reply.code(409).send({ error: `“${task.title}” is an agent's; assign it to a person to run it here` });
      }
      items.push({ taskId, title: task.title, text, ...(images?.length ? { images } : {}) });
    }

    const { provider, model, effort } = parsed.data;
    const started = deps.queue.start(request.params.id, loaded.userId, items, {
      provider,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    });
    if (typeof started === "string") return reply.code(409).send({ error: started });
    return { queue: started };
  });

  app.patch<{ Params: { id: string } }>("/api/threads/:id/queue", async (request, reply) => {
    const loaded = await load(request, "write");
    if ("code" in loaded) return reply.code(loaded.code).send(loaded.body);
    const parsed = OrderBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "order must be the waiting tasks' ids" });
    const result = deps.queue.reorder(request.params.id, parsed.data.order);
    if (typeof result === "string") return reply.code(409).send({ error: result });
    return { queue: result };
  });

  /** Stops a running queue after its current task; clears a finished one. */
  app.delete<{ Params: { id: string } }>("/api/threads/:id/queue", async (request, reply) => {
    const loaded = await load(request, "write");
    if ("code" in loaded) return reply.code(loaded.code).send(loaded.body);
    return { queue: deps.queue.stop(request.params.id) };
  });
}
