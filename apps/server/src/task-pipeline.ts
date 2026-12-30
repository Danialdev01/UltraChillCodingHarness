import {
  ProviderId,
  ReasoningEffort,
  planForAgent,
  type Command,
  type ProjectTask,
  type TaskFinding,
  type TaskReference,
  type TaskStage,
} from "@ucch/protocol";
import { ompVerifierPrompt, parseVerifierReply } from "@ucch/providers";
import type { Principal } from "./auth.js";
import type { EventBus } from "./bus.js";
import type { EngineResult } from "./engine.js";
import type { TaskProgress, TasksService } from "./tasks.js";

export interface TaskPipelineDeps {
  tasks: Pick<TasksService, "get" | "progress" | "docsDigest">;
  dispatch(principal: Principal, command: Command): Promise<EngineResult>;
  bus: Pick<EventBus, "subscribe">;
  agent: { allowAllFor(threadId: string): void };
  /**
   * The account the turns run as: whoever asked for this run, else whoever
   * put the agent on the task -- their subscription pays.
   */
  payerFor(task: ProjectTask, requestedBy?: string): Promise<{ userId: string; defaultProvider: string | null } | null>;
  /**
   * Whether the project's workspace verifies with OMP ("Verify with OMP",
   * solution §9.4): the verification turn then runs on OMP, whatever the
   * task's agent is.
   */
  verifiesWithOmp(projectId: string): Promise<boolean>;
  /** Tells the task's people and workspace it changed. Never throws. */
  announce(task: ProjectTask): Promise<void>;
  onError(error: unknown, context: string): void;
}

export interface EnqueueOptions {
  /** The person who asked for this run; the turns run as them. */
  requestedBy?: string;
  /** Only draft a plan (the research brief), and change nothing in the project. */
  draft?: boolean;
}

/** A run that stopped because someone moved the task, not because it broke. */
class Cancelled extends Error {
  constructor() {
    super("cancelled");
  }
}

interface Running {
  controller: AbortController;
  principal: Principal;
  /** The thread a turn is running in right now, for the stop to reach. */
  threadId: string | null;
}

type Agent = { provider: ProviderId; model?: string; effort?: ReasoningEffort };

/**
 * Carries an agent's task from In progress to In review.
 *
 * Every phase is a turn in a chat thread of the project, so a person can
 * open it and watch. The coding turn works from the plan; the verifier gets
 * a thread of its own, so it judges the work rather than its own reasoning
 * about it. Tool calls in these threads are allowed without asking, since
 * there is nobody waiting to answer. A verified task stays In review: only a
 * person marks a task Done.
 *
 * It also drafts plans on request: a research turn whose brief goes on the
 * task for the person to use, the project untouched.
 *
 * One task at a time per project: two agents in one working tree would edit
 * over each other. Projects run independently.
 */
export class TaskPipeline {
  #queues = new Map<string, Promise<void>>();
  #pending = new Map<string, EnqueueOptions>();
  #running = new Map<string, Running>();

  constructor(private readonly deps: TaskPipelineDeps) {}

  /** Queues a task to be carried from wherever it is now. */
  enqueue(projectId: string, taskId: string, options: EnqueueOptions = {}): void {
    if (this.#pending.has(taskId) || this.#running.has(taskId)) return;
    this.#pending.set(taskId, options);
    const previous = this.#queues.get(projectId) ?? Promise.resolve();
    const next = previous
      .then(() => {
        // Dropped while it waited -- moved back, deleted.
        const queued = this.#pending.get(taskId);
        if (!queued) return;
        this.#pending.delete(taskId);
        return this.#carry(taskId, queued);
      })
      .catch((error) => this.deps.onError(error, "task pipeline"));
    this.#queues.set(projectId, next);
    void next.then(() => {
      if (this.#queues.get(projectId) === next) this.#queues.delete(projectId);
    });
  }

  /** Whether the pipeline holds this task, queued or running. */
  holds(taskId: string): boolean {
    return this.#pending.has(taskId) || this.#running.has(taskId);
  }

  /** Stops whatever is being done with a task; its turn is cancelled too. */
  cancel(taskId: string): void {
    this.#pending.delete(taskId);
    const run = this.#running.get(taskId);
    if (!run) return;
    run.controller.abort();
    if (run.threadId) {
      void this.deps
        .dispatch(run.principal, { type: "thread.cancel", threadId: run.threadId })
        .catch((error) => this.deps.onError(error, "task cancel"));
    }
  }

  /** Resolves once every queued task has been carried as far as it goes. */
  async drain(): Promise<void> {
    while (this.#queues.size > 0) await Promise.all([...this.#queues.values()]);
  }

  async #carry(taskId: string, options: EnqueueOptions): Promise<void> {
    const first = await this.deps.tasks.get(taskId);
    if (!first?.project) return;
    const projectId = first.project.id;
    const payer = await this.deps.payerFor(first, options.requestedBy);
    if (!payer) return;
    const agent = agentOf(first, payer.defaultProvider);

    const run: Running = {
      controller: new AbortController(),
      principal: { userId: payer.userId, sessionId: "task-pipeline", scopes: ["read", "write", "exec"] },
      threadId: null,
    };
    this.#running.set(taskId, run);
    const { signal } = run.controller;

    const write = async (progress: TaskProgress): Promise<ProjectTask | null> => {
      if (signal.aborted) throw new Cancelled();
      const task = await this.deps.tasks.progress(taskId, progress);
      if (task) await this.deps.announce(task);
      return task;
    };

    let output = "";
    try {
      if (options.draft) {
        await write({ status: "running", lastError: null });
        const threadId = await this.#thread(run, projectId, `Task: ${first.title}`);
        const brief = await this.#turn(run, threadId, researchPrompt(first), {
          ...agent,
          // The native loop has a research mode of its own -- search and
          // read tools in place of the editing ones. A CLI researches
          // with whatever it has, told not to change anything yet.
          ...(agent.provider === "native" ? { mode: "research" as const } : {}),
        });
        if (!brief.trim()) throw new Error("the research turn produced no brief");
        await write({ status: "idle", research: brief.trim() });
        return;
      }

      for (;;) {
        const task = await this.deps.tasks.get(taskId);
        if (!task || signal.aborted) return;
        if (task.status === "needs_input") return;

        switch (task.stage as TaskStage) {
          case "in_progress": {
            await write({ status: "running", lastError: null, waitingReason: null, attempts: task.attempts + 1 });
            const threadId =
              task.threadId ?? (await this.#thread(run, projectId, `Task: ${task.title}`));
            if (!task.threadId) await write({ threadId });
            const docs = await this.deps.tasks.docsDigest(projectId);
            output = await this.#turn(run, threadId, codingPrompt(task, docs), { ...agent, skillText: planText(task) });
            await write({ stage: "in_review" });
            break;
          }
          case "in_review": {
            await write({ status: "running", lastError: null });
            const threadId = await this.#thread(run, projectId, `Verify: ${task.title}`);
            // On OMP, the account's OpenRouter model: the task's model names
            // one of the coding agent's own.
            const omp = await this.deps.verifiesWithOmp(projectId);
            const workers: string[] = [];
            const reply = omp
              ? await this.#turn(run, threadId, ompVerifierPrompt(verifyBrief(task, output)), { provider: "omp" }, workers)
              : await this.#turn(run, threadId, verifyPrompt(task, output), agent);
            const verdict = omp ? ompVerdict(reply, workers) : parseVerdict(reply);
            const verification = { ...verdict, at: new Date().toISOString(), threadId };
            // Passed or not, it stays In review: a person marks it Done, or
            // says what is missing.
            await write({ status: verdict.passed ? "idle" : "needs_input", verification });
            return;
          }
          default:
            await write({ status: "idle" });
            return;
        }
      }
    } catch (error) {
      if (error instanceof Cancelled || signal.aborted) return;
      this.deps.onError(error, "task pipeline");
      const task = await this.deps.tasks.progress(taskId, {
        status: "failed",
        lastError: error instanceof Error ? error.message : String(error),
      });
      if (task) await this.deps.announce(task);
    } finally {
      if (this.#running.get(taskId) === run) this.#running.delete(taskId);
    }
  }

  async #thread(run: Running, projectId: string, title: string): Promise<string> {
    const result = await this.deps.dispatch(run.principal, {
      type: "thread.create",
      projectId,
      title: title.slice(0, 200),
    });
    if (!result.ok) throw new Error(`could not open a thread: ${result.message}`);
    const created = result.events.find((e) => e.event.type === "thread.created");
    if (!created || created.event.type !== "thread.created") throw new Error("no thread was created");
    const threadId = created.event.threadId;
    this.deps.agent.allowAllFor(threadId);
    return threadId;
  }

  /**
   * Sends one message and waits for the turn to end. Resolves with the
   * agent's last reply: the text after its final tool call, which is the
   * answer rather than the narration of getting there. `workers`, when
   * given, collects each subagent's final answer as it finishes.
   */
  async #turn(
    run: Running,
    threadId: string,
    text: string,
    options: Agent & { mode?: "research"; skillText?: string },
    workers?: string[],
  ): Promise<string> {
    const { signal } = run.controller;
    if (signal.aborted) throw new Cancelled();

    let reply = "";
    let settle!: { resolve: (text: string) => void; reject: (error: Error) => void };
    const done = new Promise<string>((resolve, reject) => {
      settle = { resolve, reject };
    });
    const unsubscribe = this.deps.bus.subscribe({ name: "thread", threadId }, ({ event }) => {
      if (event.type === "agent.text_delta") reply += event.text;
      else if (event.type === "agent.tool_use") reply = "";
      else if (event.type === "agent.subagent_finished") {
        if (workers && event.result) workers.push(event.result);
      }
      else if (event.type === "agent.turn_completed") {
        if (event.stopReason === "cancelled") settle.reject(new Cancelled());
        // Paused for resources: its continue carries the turn on.
        else if (event.stopReason !== "paused") settle.resolve(reply);
      } else if (event.type === "agent.turn_failed" && event.willRetry) {
        // Tried again by itself (`turn-retry.ts`); a try that cannot be sent is cancelled.
        reply = "";
      } else if (event.type === "thread.resume_cancelled") {
        settle.reject(event.error ? new Error(event.error) : new Cancelled());
      } else if (event.type === "agent.turn_failed") settle.reject(new Error(event.error));
      // The message was taken and no turn ever opened for it.
      else if (event.type === "turn.dequeued") {
        settle.reject(event.reason === "cancelled" ? new Cancelled() : new Error("the agent could not start this turn"));
      }
    });
    const onAbort = () => settle.reject(new Cancelled());
    signal.addEventListener("abort", onAbort, { once: true });

    run.threadId = threadId;
    try {
      const principal = options.skillText ? { ...run.principal, skillText: options.skillText } : run.principal;
      const sent = await this.deps.dispatch(principal, {
        type: "thread.send",
        threadId,
        text,
        provider: options.provider,
        ...(options.model ? { model: options.model } : {}),
        ...(options.effort ? { effort: options.effort } : {}),
        ...(options.mode ? { mode: options.mode } : {}),
      });
      if (!sent.ok) throw new Error(`could not start the agent: ${sent.message}`);
      return await done;
    } finally {
      run.threadId = null;
      unsubscribe();
      signal.removeEventListener("abort", onAbort);
    }
  }
}

/**
 * The harness and model a task's turns run on: its agent's, or -- for a
 * person's task whose plan is being drafted -- the payer's default.
 */
export function agentOf(task: ProjectTask, defaultProvider: string | null): Agent {
  if (task.assignee?.kind === "agent") {
    return {
      provider: task.assignee.provider,
      ...(task.assignee.model ? { model: task.assignee.model } : {}),
      ...(ReasoningEffort.safeParse(task.assignee.effort).success
        ? { effort: task.assignee.effort as ReasoningEffort }
        : {}),
    };
  }
  const fallback = ProviderId.safeParse(defaultProvider);
  return { provider: fallback.success ? fallback.data : "native" };
}

// -- Prompts -----------------------------------------------------------------

/** What the person wrote: the title and the plan, where `/skill` asks for a skill. */
function planText(task: ProjectTask): string {
  const heading = `# Task: ${task.title}`;
  return task.description.trim() ? `${heading}\n\n## Plan\n${planForAgent(task.description)}` : heading;
}

function describeTask(task: ProjectTask): string {
  const parts = [planText(task)];
  if (task.references.length > 0) {
    parts.push(`## References\n${task.references.map(describeReference).join("\n")}`);
  }
  if (task.feedback.length > 0) {
    parts.push(
      "## Earlier attempts that did not pass verification\n" +
        task.feedback
          .map((f, i) => `${i + 1}. Verifier: ${f.reason}\n   Person: ${f.answer}`)
          .join("\n"),
    );
  }
  return parts.join("\n\n");
}

function describeReference(ref: TaskReference): string {
  switch (ref.kind) {
    case "url":
      return `- URL: ${ref.url}`;
    case "file":
      return `- Project file: ${ref.path}`;
    case "upload":
      return `- Attached file "${ref.name}" (upload id ${ref.uploadId}; place it in the workspace with the attach_upload tool if you need it)`;
  }
}

export function researchPrompt(task: ProjectTask): string {
  return [
    describeTask(task),
    "---",
    "You are drafting the plan for this task. Investigate what it needs: read the relevant project files and references, and look things up where that helps.",
    "Do NOT change any files. Reply with a concise implementation plan: the goal, the files involved, the approach, risks, and how to tell it is done.",
  ].join("\n\n");
}

export function codingPrompt(task: ProjectTask, docs: string): string {
  return [
    describeTask(task),
    task.research ? `## Draft plan from research\n${task.research}` : "",
    docs ? `## Project documentation\n${docs}` : "",
    "---",
    "Now complete the task in this project, following the plan and the documentation. Make the changes, run whatever checks the project has, and finish with a short summary of what you changed and how you verified it.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** What the verifier is checking: the card, its research, and the coding agent's report. */
export function verifyBrief(task: ProjectTask, output: string): string {
  return [
    describeTask(task),
    task.research ? `## Draft plan from research\n${task.research}` : "",
    output.trim() ? `## What the coding agent reported\n${output.trim()}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function verifyPrompt(task: ProjectTask, output: string): string {
  return [
    verifyBrief(task, output),
    "---",
    "You are the verification step of an automated task pipeline. Check, independently, whether the task above has really been completed in this project: inspect the changes (for example with `git status` and `git diff`), read the code, and run tests or builds where the project has them. Do not fix anything yourself.",
    'End your reply with a single line of JSON and nothing after it: {"passed": true|false, "reason": "<one or two sentences>"}',
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * The verifier's verdict: the last `{"passed": ...}` object in its reply. A
 * reply without one is a failure -- an unverified task is not done.
 */
export function parseVerdict(reply: string): { passed: boolean; reason: string } {
  const matches = [...reply.matchAll(/\{[^{}]*"passed"[^{}]*\}/g)];
  for (const match of matches.reverse()) {
    try {
      const parsed = JSON.parse(match[0]) as { passed?: unknown; reason?: unknown };
      if (typeof parsed.passed === "boolean") {
        return {
          passed: parsed.passed,
          reason: typeof parsed.reason === "string" && parsed.reason.trim() ? parsed.reason.trim() : "No reason given.",
        };
      }
    } catch {
      // Not JSON after all; try the one before it.
    }
  }
  const tail = reply.trim().slice(-500);
  return {
    passed: false,
    reason: tail ? `The verifier gave no verdict. It said: ${tail}` : "The verifier gave no verdict.",
  };
}

/**
 * OMP's verdict (solution §6.4): the structured block in the main agent's
 * reply, else in the `task` worker's own answer, last worker first. Neither
 * parsing, `parseVerdict`'s regex is the fallback, and its absence of a
 * verdict a failure.
 */
export function ompVerdict(
  reply: string,
  workers: readonly string[],
): { passed: boolean; reason: string; findings?: TaskFinding[] } {
  for (const text of [reply, ...[...workers].reverse()]) {
    const verdict = parseVerifierReply(text);
    if (verdict) return verdict.findings.length > 0 ? verdict : { passed: verdict.passed, reason: verdict.reason };
  }
  return parseVerdict(reply);
}
