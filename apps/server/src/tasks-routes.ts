import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  can,
  ProviderId,
  ReasoningEffort,
  TASK_DESCRIPTION_MAX,
  TASK_FEEDBACK_MAX,
  TASK_LABEL_MAX,
  TASK_LABELS_MAX,
  TASK_REFERENCES_MAX,
  TASK_STAGES,
  TASK_TITLE_MAX,
  taskReadiness,
  verificationText,
  type ChangeOrigin,
  type DomainEvent,
  type Membership,
  type Task,
  type TaskStage,
} from "@ucch/protocol";
import type { AuditInput } from "./audit.js";
import type { TaskPipeline } from "./task-pipeline.js";
import type { TaskScheduler } from "./task-scheduler.js";
import type { TaskPatch, TasksService, TaskView } from "./tasks.js";
import type { UploadStore } from "./uploads.js";

export type TaskChangedEvent = Extract<DomainEvent, { type: "task.changed" }>;

type AnyRequest = {
  cookies: Record<string, string | undefined>;
  headers: Record<string, string | string[] | undefined>;
};

export interface TaskRouteDeps {
  tasks: TasksService;
  pipeline: Pick<TaskPipeline, "enqueue" | "cancel" | "holds">;
  scheduler: Pick<TaskScheduler, "poke">;
  uploads: Pick<UploadStore, "retain" | "carryOver">;
  /** The projects of every workspace the person belongs to: where a task's file may have been staged. */
  uploadSources(userId: string): Promise<string[]>;
  /** Tells the task's creator, its assignee and its workspace; never throws. */
  announce(event: TaskChangedEvent, task: Task | null): Promise<void>;
  originOf(request: AnyRequest): Promise<ChangeOrigin | undefined>;
  audit(input: AuditInput): Promise<unknown>;
  membership(workspaceId: string, userId: string): Promise<Membership | null>;
  workspaceIdOfHash(hash: string): Promise<string | null>;
  projectIdOfHash(hash: string): Promise<string | null>;
  /** Whether a chat thread is one of this project's. */
  threadInProject(threadId: string, projectId: string): Promise<boolean>;
}

const Uuid = z.string().uuid();
const Title = z.string().trim().min(1).max(TASK_TITLE_MAX);
const Description = z.string().max(TASK_DESCRIPTION_MAX);
const Reference = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("url"), url: z.string().url().max(2000) }),
  z.object({ kind: z.literal("file"), path: z.string().min(1).max(1000) }),
  z.object({ kind: z.literal("upload"), uploadId: z.string().min(1).max(100), name: z.string().min(1).max(300) }),
]);
const References = z.array(Reference).max(TASK_REFERENCES_MAX);
const Labels = z
  .array(z.string().trim().min(1).max(TASK_LABEL_MAX))
  .max(TASK_LABELS_MAX)
  .transform((labels) => [...new Map(labels.map((l) => [l.toLowerCase(), l])).values()]);
/** A calendar day that exists, `YYYY-MM-DD`. */
const DueDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((day) => !Number.isNaN(Date.parse(`${day}T00:00:00Z`)) && new Date(`${day}T00:00:00Z`).toISOString().startsWith(day), "not a date");
const Priority = z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4)]);
const Time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const Assignee = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("user"), userId: Uuid }),
  z.object({
    kind: z.literal("agent"),
    // The Antigravity pilot runs chat turns only (plan11): tasks never name it.
    provider: ProviderId.exclude(["antigravity"]),
    model: z.string().trim().min(1).max(200).nullable(),
    effort: ReasoningEffort.nullable().optional(),
  }),
]);
const Schedule = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("now") }),
  z.object({ kind: z.literal("at"), at: z.string().datetime({ offset: true }) }),
  z.object({ kind: z.literal("when_available") }),
  z.object({
    kind: z.literal("window"),
    days: z.array(z.number().int().min(0).max(6)).min(1).max(7),
    from: Time,
    to: Time,
    timezone: z.string().min(1).max(100).refine(isTimeZone, "unknown time zone"),
  }),
]);

const TaskCreate = z.object({
  title: Title,
  description: Description.optional(),
  references: References.optional(),
  priority: Priority.optional(),
  labels: Labels.optional(),
  dueDate: DueDate.nullable().optional(),
  workspaceId: Uuid.nullable().optional(),
  projectId: Uuid.nullable().optional(),
  assignee: Assignee.nullable().optional(),
});

const Fields = z.object({
  title: Title.optional(),
  description: Description.optional(),
  references: References.optional(),
  priority: Priority.optional(),
  labels: Labels.optional(),
  dueDate: DueDate.nullable().optional(),
  workspaceId: Uuid.nullable().optional(),
  projectId: Uuid.nullable().optional(),
  assignee: Assignee.nullable().optional(),
  runSchedule: Schedule.nullable().optional(),
  research: z.string().max(TASK_DESCRIPTION_MAX).nullable().optional(),
});

const TaskPatchBody = Fields.extend({
  ifUpdatedAt: z.string().datetime().optional(),
  /**
   * What the fields being changed held when the edit began. A field
   * somebody else has changed since is a conflict; any other is not.
   */
  base: z.record(z.string(), z.unknown()).optional(),
}).refine(({ ifUpdatedAt: _, base: __, ...p }) => Object.values(p).some((v) => v !== undefined), {
  message: "nothing to change",
});

const TaskMove = z.object({ stage: z.enum(TASK_STAGES), position: z.number().finite().optional() });
const Feedback = z.object({ answer: z.string().trim().min(1).max(TASK_FEEDBACK_MAX) });
const Start = z.object({ threadId: Uuid });
const View = z.enum(["inbox", "planned", "ongoing"]);
const ListQuery = z.object({
  view: View.optional(),
  workspace: z.string().regex(/^[a-z0-9]{12}$/).optional(),
  project: z.string().min(1).max(64).optional(),
});

/** The stages only an agent's pipeline puts its task in. */
const PIPELINE_STAGES: ReadonlySet<TaskStage> = new Set(["in_progress", "in_review"]);

type Access = "read" | "write";

/**
 * Tasks, under `/api/tasks`. A task belongs to the person who wrote it;
 * whoever it is assigned to, and the members of its workspace, may see it
 * too, and change it when they may change the workspace's projects.
 */
export function registerTaskRoutes(app: FastifyInstance, deps: TaskRouteDeps): void {
  const { tasks, pipeline, scheduler, uploads, announce, originOf, audit } = deps;

  const noTask = { error: "task not found" };
  const signIn = { error: "unauthorized" };

  const by = (task: Task, origin: ChangeOrigin) => ({
    projectId: task.project?.id ?? null,
    userId: origin.userId,
    clientId: origin.clientId,
    targetType: "task",
  });

  async function accessTo(task: Task, userId: string): Promise<Access | null> {
    if (task.createdBy === userId) return "write";
    if (task.assignee?.kind === "user" && task.assignee.userId === userId) return "write";
    if (!task.workspace) return null;
    const membership = await deps.membership(task.workspace.id, userId);
    if (!membership) return null;
    return can(membership, "project.write") ? "write" : "read";
  }

  /** The task and the caller, when the caller may do `need` with it. */
  async function load(
    request: AnyRequest & { params: { id: string } },
    need: Access,
  ): Promise<{ task: Task; origin: ChangeOrigin } | { code: number; body: unknown }> {
    const origin = await originOf(request);
    if (!origin) return { code: 401, body: signIn };
    if (!Uuid.safeParse(request.params.id).success) return { code: 404, body: noTask };
    const task = await tasks.get(request.params.id);
    if (!task) return { code: 404, body: noTask };
    const access = await accessTo(task, origin.userId);
    if (!access) return { code: 404, body: noTask };
    if (need === "write" && access !== "write") return { code: 403, body: { error: "you cannot change this task" } };
    return { task, origin };
  }

  /** Tells the other tabs; a saved task goes along whole, so they put it in place without a refetch. */
  const changed = (task: Task, change: TaskChangedEvent["change"], origin: ChangeOrigin | undefined) =>
    announce(
      {
        type: "task.changed",
        projectId: task.project?.id ?? null,
        workspaceId: task.workspace?.id ?? null,
        taskId: task.id,
        change,
        updatedAt: change === "deleted" ? new Date().toISOString() : task.updatedAt,
        ...(origin ? { origin } : {}),
        ...(change !== "deleted" ? { task } : {}),
      },
      task,
    );

  /**
   * Attached files outlive the upload sweep for as long as the task names
   * them, and are in the staging of the task's project: one staged under
   * another project (attached before the task moved, or before its project
   * was changed in the new-task dialog) is copied over, from `from` first and
   * then from any project in the person's workspaces. Without that, the
   * project's `/list` and its `.agent/references/todo/` would leave it out.
   */
  const retain = async (
    projectId: string | null | undefined,
    references: Task["references"] | undefined,
    userId: string,
    from: readonly (string | null | undefined)[] = [],
  ) => {
    if (!projectId) return;
    let sources: string[] | null = null;
    for (const ref of references ?? []) {
      if (ref.kind !== "upload") continue;
      const near = from.filter((id): id is string => !!id && id !== projectId);
      let present = await uploads.carryOver(projectId, ref.uploadId, near).catch(() => false);
      if (!present) {
        sources ??= await deps.uploadSources(userId).catch(() => []);
        present = await uploads.carryOver(projectId, ref.uploadId, sources).catch(() => false);
      }
      if (present) await uploads.retain(projectId, ref.uploadId).catch(() => {});
    }
  };

  /**
   * Whether the caller may file a task under this workspace and project,
   * and the project is in that workspace. A message when not.
   */
  async function placeProblem(
    userId: string,
    workspaceId: string | null | undefined,
    projectId: string | null | undefined,
  ): Promise<string | null> {
    if (workspaceId) {
      const membership = await deps.membership(workspaceId, userId);
      if (!can(membership, "project.write")) return "you cannot add tasks to that workspace";
    }
    if (projectId) {
      if (!workspaceId) return "choose the project's workspace first";
      if ((await tasks.workspaceOfProject(projectId)) !== workspaceId) return "that project is not in this workspace";
    }
    return null;
  }

  app.get<{ Querystring: Record<string, string> }>("/api/tasks", async (request, reply) => {
    const origin = await originOf(request);
    if (!origin) return reply.code(401).send(signIn);
    const parsed = ListQuery.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: describe(parsed.error) });
    const { view, workspace, project } = parsed.data;
    if (workspace) {
      const workspaceId = await deps.workspaceIdOfHash(workspace);
      if (!workspaceId || !(await deps.membership(workspaceId, origin.userId))) {
        return reply.code(404).send({ error: "workspace not found" });
      }
      const projectId = project ? await deps.projectIdOfHash(project) : undefined;
      if (project && !projectId) return reply.code(404).send({ error: "project not found" });
      return { tasks: await tasks.listWorkspace(workspaceId, origin.userId, projectId ?? undefined) };
    }
    return { tasks: await tasks.listMine(origin.userId, (view ?? "inbox") as TaskView) };
  });

  app.get("/api/tasks/counts", async (request, reply) => {
    const origin = await originOf(request);
    if (!origin) return reply.code(401).send(signIn);
    return { inbox: await tasks.inboxCount(origin.userId) };
  });

  app.get<{ Params: { id: string } }>("/api/tasks/:id", async (request, reply) => {
    const loaded = await load(request, "read");
    if ("code" in loaded) return reply.code(loaded.code).send(loaded.body);
    return { task: loaded.task };
  });

  app.post("/api/tasks", async (request, reply) => {
    const origin = await originOf(request);
    if (!origin) return reply.code(401).send(signIn);
    const parsed = TaskCreate.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: describe(parsed.error) });
    const problem = await placeProblem(origin.userId, parsed.data.workspaceId, parsed.data.projectId);
    if (problem) return reply.code(400).send({ error: problem });
    const assignee = parsed.data.assignee;
    if (assignee?.kind === "user" && assignee.userId !== origin.userId) {
      const workspaceId = parsed.data.workspaceId ?? null;
      if (!workspaceId || !(await deps.membership(workspaceId, assignee.userId))) {
        return reply.code(400).send({ error: "assign the task to a member of its workspace" });
      }
    }

    await retain(parsed.data.projectId, parsed.data.references, origin.userId);
    const task = await tasks.create(origin.userId, parsed.data);
    await changed(task, "created", origin);
    void audit({ ...by(task, origin), action: "task.create", targetId: task.id, summary: `Added task “${task.title}”` });
    return reply.code(201).send({ task });
  });

  app.patch<{ Params: { id: string } }>("/api/tasks/:id", async (request, reply) => {
    const loaded = await load(request, "write");
    if ("code" in loaded) return reply.code(loaded.code).send(loaded.body);
    const { task: current, origin } = loaded;
    const parsed = TaskPatchBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: describe(parsed.error) });
    const { ifUpdatedAt, base, ...patch } = parsed.data;

    // Where it is filed: checked as it will be after the edit.
    if (patch.workspaceId !== undefined || patch.projectId !== undefined) {
      const workspaceId = patch.workspaceId !== undefined ? patch.workspaceId : (current.workspace?.id ?? null);
      const projectId =
        patch.projectId !== undefined
          ? patch.projectId
          : patch.workspaceId !== undefined && patch.workspaceId !== current.workspace?.id
            ? null
            : (current.project?.id ?? null);
      const problem = await placeProblem(origin.userId, workspaceId, projectId);
      if (problem) return reply.code(400).send({ error: problem });
    }
    if (patch.assignee?.kind === "user") {
      const workspaceId = patch.workspaceId !== undefined ? patch.workspaceId : (current.workspace?.id ?? null);
      const own = patch.assignee.userId === origin.userId;
      if (!own && (!workspaceId || !(await deps.membership(workspaceId, patch.assignee.userId)))) {
        return reply.code(400).send({ error: "assign the task to a member of its workspace" });
      }
    }
    if (current.status === "running" && (patch.assignee !== undefined || patch.workspaceId !== undefined || patch.projectId !== undefined)) {
      return reply.code(409).send({ error: "the agent is working on this task; stop it first", task: current });
    }

    const projectAfter = patch.projectId !== undefined ? patch.projectId : (current.project?.id ?? null);
    // A move brings the files the task already names; an edit, the ones it adds.
    await retain(projectAfter, patch.references ?? current.references, origin.userId, [current.project?.id]);
    const outcome = await tasks.update(current.id, patch as TaskPatch, origin.userId, {
      ifUpdatedAt,
      base: base as Partial<TaskPatch> | undefined,
    });
    if (outcome === null) return reply.code(404).send(noTask);
    if ("conflict" in outcome) {
      return reply.code(409).send({ error: "this task was changed elsewhere", task: outcome.conflict });
    }
    let task = outcome.task;
    // A planned task that no longer has what it needs goes back to the Inbox.
    if (task.stage === "planned" && taskReadiness(task).length > 0) {
      task = (await tasks.move(task.id, "inbox")) ?? task;
    }
    if (task.stage === "planned" && (patch.assignee !== undefined || patch.runSchedule !== undefined)) scheduler.poke();
    await changed(task, "updated", origin);
    void audit({
      ...by(task, origin),
      action: "task.update",
      targetId: task.id,
      summary: `Changed task “${task.title}”`,
      details: { fields: Object.keys(patch) },
      coalesce: true,
    });
    return { task };
  });

  app.post<{ Params: { id: string } }>("/api/tasks/:id/move", async (request, reply) => {
    const loaded = await load(request, "write");
    if ("code" in loaded) return reply.code(loaded.code).send(loaded.body);
    const { task: current, origin } = loaded;
    const parsed = TaskMove.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: describe(parsed.error) });
    const { stage, position } = parsed.data;

    let task: Task | null;
    if (stage === current.stage) {
      // Reordering within a stage: the task's place, nothing else.
      task = position === undefined ? current : await tasks.reorder(current.id, position);
    } else {
      if (stage !== "inbox" && stage !== "canceled") {
        const missing = taskReadiness(current);
        if (missing.length > 0) {
          return reply.code(400).send({ error: `before planning this task, set its ${missing.join(", ")}`, missing });
        }
      }
      const agent = current.assignee?.kind === "agent";
      if (agent && PIPELINE_STAGES.has(stage)) {
        return reply
          .code(400)
          .send({ error: "an agent's task moves to In progress and In review by itself, on its schedule" });
      }
      // Whatever the pipeline was doing with it is over.
      pipeline.cancel(current.id);
      task = await tasks.move(current.id, stage, position);
      if (task?.stage === "planned" && agent) scheduler.poke();
    }
    if (!task) return reply.code(404).send(noTask);

    await changed(task, "updated", origin);
    if (stage !== current.stage) {
      void audit({
        ...by(task, origin),
        action: "task.move",
        targetId: task.id,
        summary: `Moved task “${task.title}” to ${stage}`,
        details: { from: current.stage, to: stage },
      });
    }
    return { task };
  });

  /** A person starts work on their task in a session they just opened. */
  app.post<{ Params: { id: string } }>("/api/tasks/:id/start", async (request, reply) => {
    const loaded = await load(request, "write");
    if ("code" in loaded) return reply.code(loaded.code).send(loaded.body);
    const { task: current, origin } = loaded;
    const parsed = Start.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: describe(parsed.error) });
    if (!current.project) return reply.code(400).send({ error: "file the task under a project first" });
    if (current.assignee?.kind === "agent") {
      return reply.code(409).send({ error: "this task is an agent's; assign it to a person to work on it yourself" });
    }
    if (!(await deps.threadInProject(parsed.data.threadId, current.project.id))) {
      return reply.code(400).send({ error: "that session is not in the task's project" });
    }
    if (current.stage !== "in_progress") await tasks.move(current.id, "in_progress");
    const task = await tasks.progress(current.id, { threadId: parsed.data.threadId });
    if (!task) return reply.code(404).send(noTask);
    await changed(task, "updated", origin);
    void audit({ ...by(task, origin), action: "task.start", targetId: task.id, summary: `Started task “${task.title}”` });
    return { task };
  });

  /** The AI drafts a plan: research only, the project untouched. */
  app.post<{ Params: { id: string } }>("/api/tasks/:id/draft-plan", async (request, reply) => {
    const loaded = await load(request, "write");
    if ("code" in loaded) return reply.code(loaded.code).send(loaded.body);
    const { task: current, origin } = loaded;
    if (!current.project) return reply.code(400).send({ error: "file the task under a project first" });
    if (current.status === "running" || pipeline.holds(current.id)) return { task: current };
    pipeline.enqueue(current.project.id, current.id, { requestedBy: origin.userId, draft: true });
    return reply.code(202).send({ task: current });
  });

  app.post<{ Params: { id: string } }>("/api/tasks/:id/feedback", async (request, reply) => {
    const loaded = await load(request, "write");
    if ("code" in loaded) return reply.code(loaded.code).send(loaded.body);
    const { task: current, origin } = loaded;
    const parsed = Feedback.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: describe(parsed.error) });
    if (current.status !== "needs_input" || !current.project) {
      return reply.code(409).send({ error: "this task is not waiting for an answer", task: current });
    }
    const round = {
      // With what the verifier cited, so the next round sees where.
      reason: current.verification ? verificationText(current.verification) : "",
      answer: parsed.data.answer,
      at: new Date().toISOString(),
    };
    // Back to work with both sides of the failed round on the task.
    await tasks.move(current.id, "in_progress");
    const task = await tasks.progress(current.id, { feedback: [...current.feedback, round], verification: null });
    if (!task) return reply.code(404).send(noTask);
    pipeline.enqueue(current.project.id, task.id, { requestedBy: origin.userId });

    await changed(task, "updated", origin);
    void audit({
      ...by(task, origin),
      action: "task.feedback",
      targetId: task.id,
      summary: `Sent task “${task.title}” back to the agent`,
    });
    return { task };
  });

  app.post<{ Params: { id: string } }>("/api/tasks/:id/retry", async (request, reply) => {
    const loaded = await load(request, "write");
    if ("code" in loaded) return reply.code(loaded.code).send(loaded.body);
    const { task: current, origin } = loaded;
    if (!current.project || current.assignee?.kind !== "agent" || !PIPELINE_STAGES.has(current.stage)) {
      return reply.code(409).send({ error: "there is nothing to run for this task", task: current });
    }
    if (pipeline.holds(current.id)) return { task: current };
    const task = await tasks.progress(current.id, { status: "idle", lastError: null });
    if (!task) return reply.code(404).send(noTask);
    pipeline.enqueue(current.project.id, task.id, { requestedBy: origin.userId });
    await changed(task, "updated", origin);
    return { task };
  });

  app.delete<{ Params: { id: string } }>("/api/tasks/:id", async (request, reply) => {
    const loaded = await load(request, "write");
    if ("code" in loaded) return reply.code(loaded.code).send(loaded.body);
    const { task: current, origin } = loaded;
    pipeline.cancel(current.id);
    const removed = await tasks.remove(current.id);
    if (!removed) return reply.code(404).send(noTask);
    await changed(removed, "deleted", origin);
    void audit({
      ...by(removed, origin),
      action: "task.delete",
      targetId: removed.id,
      summary: `Deleted task “${removed.title}”`,
    });
    return reply.code(204).send();
  });
}

function isTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** The first thing wrong with the body, in the words of the field it is about. */
function describe(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "invalid request";
  const field = issue.path.join(".");
  return field ? `${field}: ${issue.message}` : issue.message;
}
