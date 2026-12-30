import { and, asc, eq, inArray, isNull, lte, ne, or, sql, type SQL } from "drizzle-orm";
import { staleFields } from "./field-guard.js";
import {
  notes,
  projects,
  projectTasks,
  threads,
  users,
  workspaceMembers,
  workspaces,
  type Database,
  type ProjectTaskRow,
} from "@ucch/db";
import {
  ProviderId,
  type Task,
  type TaskAssignee,
  type TaskFeedback,
  type TaskPriority,
  type TaskReference,
  type TaskRunSchedule,
  type TaskStage,
  type TaskStatus,
  type TaskVerification,
} from "@ucch/protocol";

export interface TaskInput {
  title: string;
  description?: string;
  references?: TaskReference[];
  priority?: TaskPriority;
  labels?: string[];
  dueDate?: string | null;
  workspaceId?: string | null;
  projectId?: string | null;
  /** Who does it, from the start; the writer is who assigned it. */
  assignee?: TaskAssignee | null;
}

/** What a person may change about a task, besides where it is. */
export interface TaskPatch {
  title?: string;
  description?: string;
  references?: TaskReference[];
  priority?: TaskPriority;
  labels?: string[];
  dueDate?: string | null;
  workspaceId?: string | null;
  projectId?: string | null;
  assignee?: TaskAssignee | null;
  runSchedule?: TaskRunSchedule | null;
  research?: string | null;
}

/** What the pipeline and the scheduler write as they carry a task along. */
export interface TaskProgress {
  stage?: TaskStage;
  status?: TaskStatus;
  research?: string | null;
  verification?: TaskVerification | null;
  feedback?: TaskFeedback[];
  threadId?: string | null;
  attempts?: number;
  lastError?: string | null;
  waitingReason?: string | null;
  nextCheckAt?: Date | null;
}

/** A task leaving the board for the completed-tasks log. */
export interface ArchivedTask {
  task: Task;
  completedAt: string;
  archivedAt: string;
}

export type TaskWriteOutcome = { task: Task } | { conflict: Task } | null;

/**
 * The lists of the `/task` pages that are about the person: the Inbox, and
 * Planned, the board of everything past it. "ongoing" is Planned's old
 * name, still answered for tabs opened before the two were one.
 */
export type TaskView = "inbox" | "planned" | "ongoing";

/** How long a Done task stays on the board before it is archived to the log (`task-archive.ts`). */
export const DONE_VISIBLE_DAYS = 7;

/** How many tasks one archive transaction takes, so none holds its locks for long. */
const ARCHIVE_BATCH = 100;

/** How much of the Documentation pages the agent is handed, at most. */
export const DOCS_DIGEST_MAX = 20_000;

/** The columns of a task read together with the names it shows. */
const COLUMNS = {
  task: projectTasks,
  workspaceHash: workspaces.hash,
  workspaceName: workspaces.name,
  projectHash: projects.hash,
  projectName: projects.name,
  assigneeName: users.name,
  assigneeLogin: users.login,
  assigneeAvatar: users.avatarUrl,
};

type JoinedRow = {
  task: ProjectTaskRow;
  workspaceHash: string | null;
  workspaceName: string | null;
  projectHash: string | null;
  projectName: string | null;
  assigneeName: string | null;
  assigneeLogin: string | null;
  assigneeAvatar: string | null;
};

/**
 * Tasks, read and written by id.
 *
 * Whether the caller may see or change one is the routes' question
 * (`tasks-routes.ts`): this is the data.
 */
export class TasksService {
  constructor(private readonly db: Database) {}

  #select() {
    return this.db
      .select(COLUMNS)
      .from(projectTasks)
      .leftJoin(workspaces, eq(workspaces.id, projectTasks.workspaceId))
      .leftJoin(projects, eq(projects.id, projectTasks.projectId))
      .leftJoin(users, eq(users.id, projectTasks.assigneeUserId));
  }

  async #where(where: SQL | undefined): Promise<Task[]> {
    const rows = await this.#select()
      .where(where)
      .orderBy(asc(projectTasks.position), asc(projectTasks.createdAt));
    return rows.map(toTask);
  }

  async get(taskId: string): Promise<Task | null> {
    const [row] = await this.#select().where(eq(projectTasks.id, taskId)).limit(1);
    return row ? toTask(row) : null;
  }

  /** Every task of a project that is not archived, for `.agent/todo.md`. */
  async list(projectId: string): Promise<Task[]> {
    return this.#where(and(eq(projectTasks.projectId, projectId), isNull(projectTasks.archivedAt)));
  }

  /**
   * The person's own lists: what they wrote, and what was given to them.
   * A task in a workspace they have since left is no longer theirs to see.
   */
  async listMine(userId: string, view: TaskView): Promise<Task[]> {
    const member = this.db
      .select({ id: workspaceMembers.workspaceId })
      .from(workspaceMembers)
      .where(eq(workspaceMembers.userId, userId));
    const stillVisible = or(isNull(projectTasks.workspaceId), inArray(projectTasks.workspaceId, member));
    const mine = or(eq(projectTasks.createdByUserId, userId), eq(projectTasks.assigneeUserId, userId));
    switch (view) {
      case "inbox":
        // Ideas are the writer's own until they are planned.
        return this.#where(
          and(eq(projectTasks.createdByUserId, userId), eq(projectTasks.stage, "inbox"), stillVisible),
        );
      case "planned":
      case "ongoing":
        return this.#where(and(mine, this.#onBoard(), stillVisible));
    }
  }

  /** A workspace's tasks, optionally one project's, Inbox ideas of others aside. */
  async listWorkspace(workspaceId: string, userId: string, projectId?: string): Promise<Task[]> {
    return this.#where(
      and(
        eq(projectTasks.workspaceId, workspaceId),
        projectId ? eq(projectTasks.projectId, projectId) : undefined,
        // Somebody's unplanned ideas are theirs: shown to them alone.
        or(ne(projectTasks.stage, "inbox"), eq(projectTasks.createdByUserId, userId)),
        isNull(projectTasks.archivedAt),
        ne(projectTasks.stage, "canceled"),
      ),
    );
  }

  /** How many of the person's ideas wait in their Inbox. */
  async inboxCount(userId: string): Promise<number> {
    const [row] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(projectTasks)
      .where(and(eq(projectTasks.createdByUserId, userId), eq(projectTasks.stage, "inbox")));
    return Number(row?.count ?? 0);
  }

  /** Open tasks in a workspace, and how many an agent waits on. For the dashboard. */
  async workspaceCounts(workspaceId: string): Promise<{ open: number; due: number }> {
    const [row] = await this.db
      .select({
        open: sql<number>`count(*) filter (where ${projectTasks.stage} in ('planned', 'in_progress', 'in_review'))::int`,
        due: sql<number>`count(*) filter (where ${projectTasks.stage} = 'planned')::int`,
      })
      .from(projectTasks)
      .where(eq(projectTasks.workspaceId, workspaceId));
    return { open: Number(row?.open ?? 0), due: Number(row?.due ?? 0) };
  }

  #onBoard(): SQL {
    return and(
      inArray(projectTasks.stage, ["planned", "in_progress", "in_review", "done"]),
      isNull(projectTasks.archivedAt),
    )!;
  }

  /**
   * Archives the tasks that have been Done for `DONE_VISIBLE_DAYS`, oldest
   * first, one batch per call. `store` gets them before they are marked: if
   * it throws, the whole batch stays on the board for the next try. The rows
   * are locked meanwhile, so one being moved back out of Done is not archived.
   */
  async archiveDone(now: Date, store: (tasks: ArchivedTask[]) => Promise<void>): Promise<ArchivedTask[]> {
    const cutoff = new Date(now.getTime() - DONE_VISIBLE_DAYS * 24 * 60 * 60 * 1000);
    return this.db.transaction(async (tx) => {
      const due = await tx
        .select({ id: projectTasks.id, completedAt: projectTasks.completedAt })
        .from(projectTasks)
        .where(
          and(eq(projectTasks.stage, "done"), isNull(projectTasks.archivedAt), lte(projectTasks.completedAt, cutoff)),
        )
        .orderBy(asc(projectTasks.completedAt))
        .limit(ARCHIVE_BATCH)
        .for("update", { skipLocked: true });
      if (due.length === 0) return [];
      const ids = due.map((row) => row.id);
      const rows = await tx
        .select(COLUMNS)
        .from(projectTasks)
        .leftJoin(workspaces, eq(workspaces.id, projectTasks.workspaceId))
        .leftJoin(projects, eq(projects.id, projectTasks.projectId))
        .leftJoin(users, eq(users.id, projectTasks.assigneeUserId))
        .where(inArray(projectTasks.id, ids))
        .orderBy(asc(projectTasks.completedAt));
      const archived = rows.map((row) => ({
        task: toTask(row),
        completedAt: row.task.completedAt!.toISOString(),
        archivedAt: now.toISOString(),
      }));
      await tx.update(projectTasks).set({ archivedAt: now }).where(inArray(projectTasks.id, ids));
      await store(archived);
      return archived;
    });
  }

  /** A new idea at the top of its writer's Inbox. */
  async create(userId: string, input: TaskInput): Promise<Task> {
    const position = await this.#topOf("inbox");
    const [row] = await this.db
      .insert(projectTasks)
      .values({
        createdByUserId: userId,
        workspaceId: input.workspaceId ?? null,
        projectId: input.projectId ?? null,
        title: input.title,
        description: input.description ?? "",
        references: input.references ?? [],
        priority: input.priority ?? 0,
        labels: input.labels ?? [],
        dueDate: input.dueDate ?? null,
        ...(input.assignee ? assigneeColumns(input.assignee, userId) : {}),
        // An agent needs to know when; "when usage allows" is the safe default.
        ...(input.assignee?.kind === "agent" ? { runSchedule: { kind: "when_available" as const } } : {}),
        stage: "inbox",
        position,
      })
      .returning({ id: projectTasks.id });
    return (await this.get(row!.id))!;
  }

  /**
   * A person's edits: what the task says, who does it and when. Only the
   * fields in `patch` are written. A conflict when the task changed since
   * `ifUpdatedAt`, or when a field being written no longer has its `base`
   * value (`staleFields`); a change to some other field is not one.
   *
   * `actorId` is who made the edit: putting an agent on the task makes them
   * the one whose subscription it runs on.
   */
  async update(
    taskId: string,
    patch: TaskPatch,
    actorId: string,
    guard: { ifUpdatedAt?: string; base?: Partial<TaskPatch> } = {},
  ): Promise<TaskWriteOutcome> {
    const outcome = await this.db.transaction(async (tx) => {
      // Locked, so the check and the write see the same task.
      const [locked] = await tx
        .select()
        .from(projectTasks)
        .where(eq(projectTasks.id, taskId))
        .for("update");
      if (!locked) return null;
      const { ifUpdatedAt, base } = guard;
      if (ifUpdatedAt && locked.updatedAt.getTime() !== new Date(ifUpdatedAt).getTime()) {
        return "conflict" as const;
      }
      if (staleFields(comparable(locked), base).length > 0) return "conflict" as const;

      const set: Partial<typeof projectTasks.$inferInsert> = { updatedAt: new Date() };
      if (patch.title !== undefined) set.title = patch.title;
      if (patch.description !== undefined) set.description = patch.description;
      if (patch.references !== undefined) set.references = patch.references;
      if (patch.priority !== undefined) set.priority = patch.priority;
      if (patch.labels !== undefined) set.labels = patch.labels;
      if (patch.dueDate !== undefined) set.dueDate = patch.dueDate;
      if (patch.research !== undefined) set.research = patch.research;
      if (patch.workspaceId !== undefined) {
        set.workspaceId = patch.workspaceId;
        // A project of another workspace cannot stay.
        if (patch.workspaceId !== locked.workspaceId && patch.projectId === undefined) set.projectId = null;
      }
      if (patch.projectId !== undefined) set.projectId = patch.projectId;
      if (patch.assignee !== undefined) Object.assign(set, assigneeColumns(patch.assignee, actorId));
      // An agent taking over from a person opens its own session: in theirs,
      // its tools would wait for an approval nobody is there to give.
      if (patch.assignee?.kind === "agent" && locked.assigneeKind !== "agent") set.threadId = null;
      if (patch.runSchedule !== undefined) set.runSchedule = patch.runSchedule;
      // Who does it or when changed: whatever the scheduler last decided is
      // stale, so it looks again at once.
      if ((patch.assignee !== undefined || patch.runSchedule !== undefined) && locked.status === "waiting") {
        set.status = "idle";
        set.waitingReason = null;
      }
      if (patch.assignee !== undefined || patch.runSchedule !== undefined) set.nextCheckAt = new Date();
      await tx.update(projectTasks).set(set).where(eq(projectTasks.id, taskId));
      return "written" as const;
    });
    if (outcome === null) return null;
    const task = await this.get(taskId);
    if (!task) return null;
    return outcome === "conflict" ? { conflict: task } : { task };
  }

  /**
   * Puts a task in a stage. With no `position` it goes to the bottom. A task
   * moved by hand starts that stage afresh: whatever the pipeline was doing
   * with it is over, so the status goes back to idle.
   */
  async move(taskId: string, stage: TaskStage, position?: number): Promise<Task | null> {
    const slot = position ?? (await this.#bottomOf(stage));
    const rows = await this.db
      .update(projectTasks)
      .set({
        stage,
        position: slot,
        status: "idle",
        lastError: null,
        waitingReason: null,
        // Planned anew: the scheduler looks at it straight away.
        nextCheckAt: stage === "planned" ? new Date() : null,
        ...completionColumns(stage),
        updatedAt: new Date(),
      })
      .where(eq(projectTasks.id, taskId))
      .returning({ id: projectTasks.id });
    return rows.length > 0 ? this.get(taskId) : null;
  }

  /** A new place in the same stage; nothing else about the task changes. */
  async reorder(taskId: string, position: number): Promise<Task | null> {
    const rows = await this.db
      .update(projectTasks)
      .set({ position, updatedAt: new Date() })
      .where(eq(projectTasks.id, taskId))
      .returning({ id: projectTasks.id });
    return rows.length > 0 ? this.get(taskId) : null;
  }

  /** The pipeline's and the scheduler's writes. Null when the task is gone. */
  async progress(taskId: string, progress: TaskProgress): Promise<Task | null> {
    const position = progress.stage !== undefined ? await this.#bottomOf(progress.stage) : undefined;
    const rows = await this.db
      .update(projectTasks)
      .set({
        ...progress,
        ...(position !== undefined && { position }),
        ...(progress.stage !== undefined && completionColumns(progress.stage)),
        updatedAt: new Date(),
      })
      .where(eq(projectTasks.id, taskId))
      .returning({ id: projectTasks.id });
    return rows.length > 0 ? this.get(taskId) : null;
  }

  /** The started tasks a session ran, in the board's order. */
  async startedIn(threadId: string): Promise<string[]> {
    const rows = await this.db
      .select({ id: projectTasks.id })
      .from(projectTasks)
      .where(and(eq(projectTasks.threadId, threadId), inArray(projectTasks.stage, ["in_progress", "in_review"])))
      .orderBy(asc(projectTasks.position));
    return rows.map((row) => row.id);
  }

  /**
   * Started tasks whose session is settled already. One changed since the
   * settle was put back by a person, and is left where they put it.
   */
  async startedInSettled(): Promise<string[]> {
    const rows = await this.db
      .select({ id: projectTasks.id })
      .from(projectTasks)
      .innerJoin(threads, eq(threads.id, projectTasks.threadId))
      .where(
        and(
          eq(threads.settleState, "settled"),
          inArray(projectTasks.stage, ["in_progress", "in_review"]),
          lte(projectTasks.updatedAt, threads.settledAt),
        ),
      )
      .orderBy(asc(projectTasks.position));
    return rows.map((row) => row.id);
  }

  async remove(taskId: string): Promise<Task | false> {
    const task = await this.get(taskId);
    if (!task) return false;
    await this.db.delete(projectTasks).where(eq(projectTasks.id, taskId));
    return task;
  }

  /**
   * Agent tasks the scheduler should look at now: planned, not started, and
   * due for another look. By priority, then oldest first.
   */
  async dueAgentTasks(now: Date): Promise<Task[]> {
    const rows = await this.#select()
      .where(
        and(
          eq(projectTasks.stage, "planned"),
          eq(projectTasks.assigneeKind, "agent"),
          inArray(projectTasks.status, ["idle", "waiting"]),
          or(isNull(projectTasks.nextCheckAt), lte(projectTasks.nextCheckAt, now)),
        ),
      )
      // Urgent first; no priority after Low.
      .orderBy(sql`case when ${projectTasks.priority} = 0 then 5 else ${projectTasks.priority} end`, asc(projectTasks.createdAt));
    return rows.map(toTask).filter((t) => t.runSchedule !== null && t.project !== null);
  }

  /**
   * Tasks the pipeline was carrying when the server stopped. Nothing is
   * carrying them now; they are marked failed so the board offers a retry
   * rather than showing a spinner for ever.
   */
  async recoverInterrupted(): Promise<number> {
    const rows = await this.db
      .update(projectTasks)
      .set({ status: "failed", lastError: "interrupted by a server restart", updatedAt: new Date() })
      .where(eq(projectTasks.status, "running"))
      .returning({ id: projectTasks.id });
    return rows.length;
  }

  /**
   * The Documentation pages as plain text, page by page, for the agent's
   * prompt. Capped: a large wiki is summarised by its first pages rather
   * than crowding out the task.
   */
  async docsDigest(projectId: string): Promise<string> {
    const pages = await this.db
      .select({ title: notes.title, text: notes.searchText })
      .from(notes)
      .where(eq(notes.projectId, projectId))
      .orderBy(asc(notes.parentId), asc(notes.position));
    let digest = "";
    for (const page of pages) {
      const body = page.text.trim();
      if (!body) continue;
      const chunk = `## ${page.title || "Untitled"}\n${body}\n\n`;
      if (digest.length + chunk.length > DOCS_DIGEST_MAX) {
        digest += chunk.slice(0, Math.max(0, DOCS_DIGEST_MAX - digest.length));
        digest += "\n[documentation truncated]";
        break;
      }
      digest += chunk;
    }
    return digest.trim();
  }

  /** The workspace a project is in, or null when there is no such project. */
  async workspaceOfProject(projectId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ workspaceId: projects.workspaceId })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    return row?.workspaceId ?? null;
  }

  async #topOf(stage: TaskStage): Promise<number> {
    const [slot] = await this.db
      .select({ next: sql<number>`coalesce(min(${projectTasks.position}), 1) - 1` })
      .from(projectTasks)
      .where(eq(projectTasks.stage, stage));
    return Number(slot?.next ?? 0);
  }

  async #bottomOf(stage: TaskStage): Promise<number> {
    const [slot] = await this.db
      .select({ next: sql<number>`coalesce(max(${projectTasks.position}), -1) + 1` })
      .from(projectTasks)
      .where(eq(projectTasks.stage, stage));
    return Number(slot?.next ?? 0);
  }
}

/** Entering Done starts its week on the board; any other stage takes the task back out of the archive. */
function completionColumns(stage: TaskStage): Pick<typeof projectTasks.$inferInsert, "completedAt" | "archivedAt"> {
  return { completedAt: stage === "done" ? new Date() : null, archivedAt: null };
}

function assigneeColumns(assignee: TaskAssignee | null, actorId: string): Partial<typeof projectTasks.$inferInsert> {
  if (!assignee) {
    return {
      assigneeKind: null,
      assigneeUserId: null,
      assignedByUserId: null,
      agentProvider: null,
      agentModel: null,
      agentEffort: null,
    };
  }
  if (assignee.kind === "user") {
    return {
      assigneeKind: "user",
      assigneeUserId: assignee.userId,
      assignedByUserId: actorId,
      agentProvider: null,
      agentModel: null,
      agentEffort: null,
    };
  }
  return {
    assigneeKind: "agent",
    assigneeUserId: null,
    assignedByUserId: actorId,
    agentProvider: assignee.provider,
    agentModel: assignee.model,
    agentEffort: assignee.effort ?? null,
  };
}

function assigneeOf(row: ProjectTaskRow): TaskAssignee | null {
  if (row.assigneeKind === "user" && row.assigneeUserId) return { kind: "user", userId: row.assigneeUserId };
  if (row.assigneeKind === "agent") {
    const provider = ProviderId.exclude(["antigravity"]).safeParse(row.agentProvider);
    return {
      kind: "agent",
      provider: provider.success ? provider.data : "native",
      model: row.agentModel,
      ...(row.agentEffort ? { effort: row.agentEffort } : {}),
    };
  }
  return null;
}

/** A row as the fields a client's `base` names, to compare against. */
function comparable(row: ProjectTaskRow): Record<string, unknown> {
  return {
    title: row.title,
    description: row.description,
    references: row.references,
    priority: row.priority,
    labels: row.labels,
    dueDate: row.dueDate,
    workspaceId: row.workspaceId,
    projectId: row.projectId,
    assignee: assigneeOf(row),
    runSchedule: row.runSchedule ?? null,
    research: row.research,
  };
}

export function toTask(joined: JoinedRow): Task {
  const row = joined.task;
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    references: row.references,
    labels: row.labels ?? [],
    dueDate: row.dueDate ?? null,
    stage: row.stage as TaskStage,
    status: row.status as TaskStatus,
    position: row.position,
    priority: (row.priority >= 0 && row.priority <= 4 ? row.priority : 0) as TaskPriority,
    workspace:
      row.workspaceId && joined.workspaceHash
        ? { id: row.workspaceId, hash: joined.workspaceHash, name: joined.workspaceName ?? "" }
        : null,
    project:
      row.projectId && joined.projectHash
        ? { id: row.projectId, hash: joined.projectHash, name: joined.projectName ?? "" }
        : null,
    createdBy: row.createdByUserId,
    assignee: assigneeOf(row),
    assigneeUser:
      row.assigneeKind === "user" && row.assigneeUserId
        ? {
            id: row.assigneeUserId,
            name: joined.assigneeName,
            login: joined.assigneeLogin,
            avatarUrl: joined.assigneeAvatar,
          }
        : null,
    assignedBy: row.assignedByUserId,
    runSchedule: row.runSchedule ?? null,
    waitingReason: row.waitingReason,
    nextCheckAt: row.nextCheckAt?.toISOString() ?? null,
    research: row.research,
    verification: row.verification ?? null,
    feedback: row.feedback,
    threadId: row.threadId,
    attempts: row.attempts,
    lastError: row.lastError,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
