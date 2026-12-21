import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

import type { TaskChangedEvent } from "./tasks-routes.js";
import type { AuditInput } from "./audit.js";
import type { ArchivedTask, TasksService } from "./tasks.js";
import type { Task } from "@ucch/protocol";

const RUN_EVERY_MS = 60 * 60_000;

/** One line of the completed-tasks log. */
export interface TaskLogLine {
  completedAt: string;
  archivedAt: string;
  /** Null for a task that was never filed under a project. */
  project: string | null;
  workspace: string | null;
  title: string;
  description: string;
  /** Tells apart tasks of one title, and a line written twice after a crash. */
  taskId: string;
}

export function taskLogLine({ task, completedAt, archivedAt }: ArchivedTask): TaskLogLine {
  return {
    completedAt,
    archivedAt,
    project: task.project?.name ?? null,
    workspace: task.workspace?.name ?? null,
    title: task.title,
    description: task.description,
    taskId: task.id,
  };
}

export interface TaskArchiverDeps {
  tasks: Pick<TasksService, "archiveDone">;
  /** The log: one JSON object per line, only ever appended to. */
  file: string;
  audit(input: AuditInput): Promise<unknown>;
  announce(event: TaskChangedEvent, task: Task): Promise<void>;
  onError(error: unknown): void;
}

/**
 * Moves tasks that have been Done for a week off the board and into the
 * completed-tasks log, for future reference. The same goes to the Activity
 * log, which is where people without access to the server's disk read it.
 */
export class TaskArchiver {
  #running = false;

  constructor(private readonly deps: TaskArchiverDeps) {}

  /** Now, for the weeks that ended while the server was down, then hourly. */
  start(): void {
    void this.tick();
    setInterval(() => void this.tick(), RUN_EVERY_MS).unref();
  }

  /** Returns how many were archived. Never throws. */
  async tick(now = new Date()): Promise<number> {
    if (this.#running) return 0;
    this.#running = true;
    let total = 0;
    try {
      for (;;) {
        const archived = await this.deps.tasks.archiveDone(now, (tasks) => this.#append(tasks));
        if (archived.length === 0) break;
        total += archived.length;
        for (const entry of archived) await this.#tell(entry);
      }
    } catch (error) {
      this.deps.onError(error);
    } finally {
      this.#running = false;
    }
    return total;
  }

  async #append(tasks: ArchivedTask[]): Promise<void> {
    await mkdir(dirname(this.deps.file), { recursive: true });
    const lines = tasks.map((entry) => `${JSON.stringify(taskLogLine(entry))}\n`).join("");
    // Every workspace's tasks are in it: for the server's operator only.
    await appendFile(this.deps.file, lines, { mode: 0o600 });
  }

  async #tell(entry: ArchivedTask): Promise<void> {
    const { task, completedAt, archivedAt } = entry;
    const line = taskLogLine(entry);
    await this.deps.audit({
      projectId: task.project?.id ?? null,
      // A task without a project is on its writer's own activity.
      userId: task.project ? null : task.createdBy,
      clientId: null,
      action: "task.archive",
      targetType: "task",
      targetId: task.id,
      summary: `Archived task “${task.title}”, completed ${completedAt.slice(0, 10)}`,
      details: { title: line.title, description: line.description, project: line.project, completedAt },
    });
    // "deleted" is what takes a card off the open boards.
    await this.deps.announce(
      {
        type: "task.changed",
        projectId: task.project?.id ?? null,
        workspaceId: task.workspace?.id ?? null,
        taskId: task.id,
        change: "deleted",
        updatedAt: archivedAt,
      },
      task,
    );
  }
}
