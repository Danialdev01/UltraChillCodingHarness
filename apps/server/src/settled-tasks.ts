import type { Task } from "@ucch/protocol";
import type { TasksService } from "./tasks.js";

export interface SettledTasksDeps {
  tasks: Pick<TasksService, "startedIn" | "startedInSettled" | "move">;
  /** Stops whatever the pipeline is still doing with a task, such as checking it. */
  cancel(taskId: string): void;
  announce(task: Task): Promise<void>;
  onError(error: unknown, threadId: string | null): void;
}

/**
 * Moves a session's tasks to Done when the session is settled: settling is
 * a person accepting its work. Only tasks that were started (In progress or
 * In review) move. Never throws: a settle must not fail over the board.
 */
export class SettledTasks {
  constructor(private readonly deps: SettledTasksDeps) {}

  /** A session was settled and its row kept. */
  async settled(threadId: string): Promise<void> {
    await (await this.removing(threadId))();
  }

  /**
   * A settle is about to delete the session's row, and the tasks' link to it
   * with that. Finds them now; the returned function moves them, once the
   * row is gone.
   */
  async removing(threadId: string): Promise<() => Promise<void>> {
    let ids: string[] = [];
    try {
      ids = await this.deps.tasks.startedIn(threadId);
    } catch (error) {
      this.deps.onError(error, threadId);
    }
    return () => this.#complete(ids, threadId);
  }

  /** At start: tasks of sessions settled before this existed, or just before a crash. */
  async catchUp(): Promise<void> {
    try {
      await this.#complete(await this.deps.tasks.startedInSettled(), null);
    } catch (error) {
      this.deps.onError(error, null);
    }
  }

  async #complete(ids: string[], threadId: string | null): Promise<void> {
    for (const id of ids) {
      try {
        this.deps.cancel(id);
        const task = await this.deps.tasks.move(id, "done");
        if (task) await this.deps.announce(task);
      } catch (error) {
        this.deps.onError(error, threadId);
      }
    }
  }
}
