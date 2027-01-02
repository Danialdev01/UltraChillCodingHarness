import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { openDatabase, projects, projectTasks, runMigrations, threads, users, workspaceMembers, workspaces, type Database } from "@ucch/db";
import type { Command, DomainEvent } from "@ucch/protocol";
import { MAX_AUTOMATIC_TURNS } from "@ucch/protocol/plain";
import { AgentMessaging } from "../agent-messaging.js";
import type { Principal } from "../auth.js";
import { EventBus } from "../bus.js";
import { EnquiryService } from "../enquiries.js";
import { applyProjection, OrchestrationEngine } from "../engine.js";
import { EventStore } from "../eventstore.js";
import { runGit } from "../git-exec.js";
import { placeCard, projectBoard } from "../project-board-routes.js";
import { ProjectGit } from "../project-git.js";
import { SessionLanding } from "../session-landing.js";
import type { SessionRecord } from "../session-lifecycle.js";
import { listWorkspaceSessions } from "../session-routes.js";
import { projectRoot, sessionTree } from "../trees.js";
import { orchestratorRows } from "./routes.js";
import { OrchestratorService } from "./service.js";

// The database, the engine, messages between sessions and git are real; only the agents are stood in for.

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const AUTHOR = { name: "Test", email: "test@example.com" };
const sh = (cwd: string, ...argv: string[]) => runGit(["-c", "user.name=Test", "-c", "user.email=test@example.com", ...argv], cwd, 20_000);
const signal = new AbortController().signal;

let root: string;
let db: Database;
let store: EventStore;
let bus: EventBus;
let engine: OrchestrationEngine;
let messaging: AgentMessaging;
let service: OrchestratorService;
let landing: SessionLanding;
let userId: string;
let workspaceId: string;
let projectId: string;
let person: Principal;
let errors: unknown[];
let projectGit: ProjectGit;

const row = async (id: string) => (await db.select().from(threads).where(eq(threads.id, id)))[0]!;
const append = (threadId: string, batch: DomainEvent[]) => store.append({ projectId, threadId }, batch, (tx) => applyProjection(tx, batch, null));
const record = (thread: Awaited<ReturnType<typeof row>>): SessionRecord => thread;
const treeOf = async (id: string) => sessionTree(root, projectId, (await row(id)).hash);
const log = () => sh(projectRoot(root, projectId), "log", "--format=%s", "main");
const told = async (id: string) => (await store.threadHistory(id)).flatMap(({ event }) => (event.type === "agent.session_message" ? [event.text] : []));
const settled = (check: () => Promise<void>) => vi.waitFor(check, { timeout: 15_000, interval: 30 });
const call = async (id: string, name: string, args: Record<string, unknown> = {}) => {
  const result = await service.call(id, name, args, signal);
  return "text" in result ? (JSON.parse(result.text) as Record<string, never>) : result;
};

/** One turn of a session, from its start to its end. */
async function turn(threadId: string, end: { gate?: boolean; rounds?: number; say?: string; during?: () => Promise<unknown>; error?: string } = {}): Promise<string> {
  const turnId = randomUUID();
  await append(threadId, [{ type: "turn.started", threadId, turnId, provider: "claude", model: "m" }]);
  await end.during?.();
  if (end.say) await append(threadId, [{ type: "agent.message", threadId, turnId, content: [{ type: "text", text: end.say }] } as unknown as DomainEvent]);
  await append(threadId, [
    end.error
      ? ({ type: "agent.turn_failed", threadId, turnId, error: end.error, willRetry: false } as unknown as DomainEvent)
      : ({
          type: "agent.turn_completed", threadId, turnId, stopReason: "end_turn", costUsd: 0,
          usage: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
          ...(end.gate === undefined ? {} : { gate: { rounds: end.rounds ?? 0, passed: end.gate, checks: [] } }),
        } as unknown as DomainEvent),
  ]);
  return turnId;
}
const reports = (id: string, status = "done", summary = "Did it.") => () => service.call(id, "staff_report", { status, summary }, signal);

async function orchestrator() {
  const opened = await service.open(projectId, userId);
  if ("error" in opened) throw new Error(opened.error);
  return opened.id;
}
async function staff(of: string, title = "Add a page", more: Record<string, unknown> = {}) {
  const started = await call(of, "orchestrator_start", { title, brief: "Do it.", ...more });
  expect(started, JSON.stringify(started)).toHaveProperty("sessionId");
  return (started as unknown as { sessionId: string }).sessionId;
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "ucch-orchestrator-"));
  const previous = process.env.DATABASE_DRIVER;
  process.env.DATABASE_DRIVER = "pglite";
  try {
    await runMigrations(join(root, "db"));
    db = await openDatabase(join(root, "db"));
  } finally {
    if (previous === undefined) delete process.env.DATABASE_DRIVER;
    else process.env.DATABASE_DRIVER = previous;
  }
  const [user] = await db.insert(users).values({ login: "u" }).returning();
  userId = user!.id;
  person = { userId, sessionId: "s", scopes: ["exec"] } as Principal;
  const [workspace] = await db.insert(workspaces).values({ ownerUserId: userId, name: "Home", slug: "home", hash: "ws0000000000", kind: "project" }).returning();
  workspaceId = workspace!.id;
  await db.insert(workspaceMembers).values({ workspaceId, userId, role: "owner" }).onConflictDoNothing();
});
afterAll(async () => {
  await (db as unknown as { $client?: { close?(): Promise<void> } }).$client?.close?.();
  await rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  errors = [];
  await db.delete(projects);
  const [project] = await db.insert(projects).values({ hash: `p${randomUUID().replaceAll("-", "").slice(0, 11)}`, workspaceId, userId, name: "app", defaultBranch: "main", doneGate: true, autoPushBase: true }).returning();
  projectId = project!.id;
  const repo = projectRoot(root, projectId);
  await mkdir(repo, { recursive: true });
  await sh(repo, "init", "-q", "-b", "main");
  await writeFile(join(repo, "a.txt"), "a\n");
  await sh(repo, "add", "-A");
  await sh(repo, "commit", "-qm", "init");
  // A push would reach this, were there one.
  await sh(root, "init", "-q", "--bare", `${projectId}.git`);
  await sh(repo, "remote", "add", "origin", join(root, `${projectId}.git`));

  bus = new EventBus();
  store = new EventStore(db, bus);
  projectGit = new ProjectGit(root);
  const onError = (error: unknown) => void errors.push(error);
  engine = new OrchestrationEngine(db, store, {
    react: (_command: Command, events) => {
      for (const event of events) {
        if (event.type !== "thread.created" || !event.branch || event.worktreeOf) continue;
        const { threadId, branch } = event;
        void (async () => {
          await projectGit.addWorktree(projectId, (await row(threadId)).hash, branch, "main");
          await append(threadId, [{ type: "thread.worktree_ready", threadId } as unknown as DomainEvent]);
        })().catch(onError);
      }
    },
  });
  messaging = new AgentMessaging(db, store, (principal, command) => engine.dispatch(principal, command), onError);
  landing = new SessionLanding({
    projectGit, workspaceRoot: root,
    projectSettings: async () => ({ baseBranch: "main", autoPushBase: true, deleteBranchOnSettle: true }),
    credentials: async () => ({ auth: null, author: AUTHOR }),
    session: async (id) => record(await row(id)),
    busy: async () => null,
    cached: (_session, read) => read(),
    setBase: async () => {},
    ask: async (session, by, text) => {
      const sent = await engine.dispatch({ ...person, userId: by }, { type: "thread.send", threadId: session.id, text, provider: "claude" } as Command);
      return sent.ok ? null : sent.message;
    },
    announce: async () => {}, changed: () => {}, onError, afterTurnMs: 0,
  });
  service = new OrchestratorService({
    db, store,
    dispatch: (principal, command) => engine.dispatch(principal, command),
    principalOf: async (id) => (await messaging.source(id)).principal,
    message: async (from, to, text) => {
      const sent = await messaging.call(from, "ucch_message", { sessionId: to, text });
      return "error" in sent ? sent.error : null;
    },
    deliver: (id) => messaging.requestDelivery(id),
    route: async () => ({ provider: "claude", model: "m", label: "Claude Code" }),
    harnesses: async () => [],
    landing: {
      waiting: async (session) => (await landing.state(session)).waiting,
      land: (session, resolved) => landing.landStaff(session, resolved),
      fix: (session, by) => landing.fixStaff(session, by),
    },
    session: async (id) => record(await row(id)),
    changedFiles: async (session) => {
      const tree = sessionTree(root, projectId, session.hash);
      return (await sh(tree, "status", "--porcelain")).split("\n").filter(Boolean).map((line) => line.slice(3));
    },
    tasks: { open: async () => [], start: async () => null, merged: async () => {} },
    changed: () => {}, onError,
  });
  messaging.onAutomaticLimit = (id) => service.askToContinue(id);
  bus.tap(({ event }) => service.heard(event));
  bus.tap(({ event }) => {
    if (event.type === "agent.session_message") messaging.requestDelivery(event.threadId);
  });
});

describe("a project's Orchestrator", () => {
  it("is one, however many people open it at once", async () => {
    const opened = await Promise.all(Array.from({ length: 6 }, () => service.open(projectId, userId)));
    expect(new Set(opened.map((o) => ("id" in o ? o.id : o.error))).size).toBe(1);
    const rows = await db.select().from(threads).where(and(eq(threads.projectId, projectId), eq(threads.role, "orchestrator")));
    expect(rows).toHaveLength(1);
  });

  it("cannot be archived, and nobody but the server starts one or its staff", async () => {
    const id = await orchestrator();
    expect(await engine.dispatch(person, { type: "thread.update", threadId: id, archived: true } as Command)).toMatchObject({ ok: false });
    expect(await engine.dispatch(person, { type: "thread.create", projectId, title: "x", role: "orchestrator" } as Command)).toMatchObject({ ok: false });
    expect(await engine.dispatch(person, { type: "thread.create", projectId, title: "x", orchestratorThreadId: id, baseBranch: "main", ownFolder: true } as Command)).toMatchObject({ ok: false });
  });

  it("starts staff in folders of their own, four at a time, and keeps them off the Sessions list", async () => {
    const boss = await orchestrator();
    const started = await Promise.all(Array.from({ length: 6 }, (_, i) => call(boss, "orchestrator_start", { title: `Job ${i}`, brief: "Do it." })));
    expect(started.filter((s) => "sessionId" in s)).toHaveLength(4);
    expect(started.filter((s) => "error" in s)).toHaveLength(2);
    const made = await db.select().from(threads).where(eq(threads.orchestratorThreadId, boss));
    expect(new Set(made.map((t) => t.hash)).size).toBe(4);
    expect(made.every((t) => t.branch && t.worktreeState === "ready" && t.staffState === "working")).toBe(true);

    await engine.dispatch(person, { type: "thread.create", projectId, title: "Mine" } as Command);
    expect((await listWorkspaceSessions(db, workspaceId)).sessions.map((s) => s.title)).toEqual(["Mine"]);
    const [line] = await orchestratorRows(db, new EnquiryService(db, { pending: async () => [] }), workspaceId);
    expect(line).toMatchObject({ orchestrator: { id: boss }, staff: { length: 4 } });
  });

  it("warns when a new job expects files another one changes", async () => {
    const boss = await orchestrator();
    await staff(boss, "First", { files: ["src/login"] });
    expect(await call(boss, "orchestrator_start", { title: "Second", brief: "x", files: ["src/login/form.ts"] })).toMatchObject({ overlapping: [{ session: "First" }] });
  });

  it("refuses its tools to other sessions, and staff_report to sessions that are not staff", async () => {
    const boss = await orchestrator();
    const made = await engine.dispatch(person, { type: "thread.create", projectId, title: "Mine" } as Command);
    const mine = made.ok && made.events[0]!.event.type === "thread.created" ? made.events[0]!.event.threadId : "";
    expect(await service.call(mine, "orchestrator_start", { title: "x", brief: "y" }, signal)).toHaveProperty("error");
    expect(await service.call(mine, "staff_report", { status: "done", summary: "y" }, signal)).toHaveProperty("error");
    expect(await service.call(boss, "staff_report", { status: "done", summary: "y" }, signal)).toHaveProperty("error");
  });
});

describe("a staff session's finished work", () => {
  it("is merged once its checks pass, is never pushed, and is told in few words", async () => {
    const boss = await orchestrator();
    const id = await staff(boss);
    await writeFile(join(await treeOf(id), "b.txt"), "b\n");
    await turn(id, { gate: true, during: reports(id, "done", "x".repeat(6_000)) });
    await settled(async () => expect((await row(id)).staffState).toBe("merged"));
    expect(await readFile(join(projectRoot(root, projectId), "b.txt"), "utf8")).toBe("b\n");
    expect((await sh(join(root, `${projectId}.git`), "branch", "--list")).trim()).toBe("");
    await settled(async () => expect(await told(boss)).toHaveLength(1));
    expect((await told(boss))[0]!.length).toBeLessThan(2_200);
    expect((await told(boss))[0]).toContain("Merged into main");
    // Swept again, as after a restart: nothing is said or merged twice.
    await service.sweep();
    expect(await told(boss)).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  it("is not merged while its checks fail", async () => {
    const boss = await orchestrator();
    const id = await staff(boss);
    await writeFile(join(await treeOf(id), "b.txt"), "b\n");
    await turn(id, { gate: false, rounds: 2, during: reports(id) });
    await settled(async () => expect((await row(id)).staffState).toBe("blocked"));
    expect(await log()).toBe("init\n");
    expect((await told(boss))[0]).toContain("checks still fail");
  });

  it("asks the person when there are no checks, and merges on their word", async () => {
    const boss = await orchestrator();
    const id = await staff(boss);
    await writeFile(join(await treeOf(id), "b.txt"), "b\n");
    await turn(id, { during: reports(id) });
    await settled(async () => expect((await row(id)).openAsks?.open).toHaveLength(1));
    expect(await log()).toBe("init\n");
    const enquiries = new EnquiryService(db, { pending: async () => [] });
    const [enquiry] = await enquiries.ofProject(projectId);
    expect(enquiry).toMatchObject({ ask: { kind: "choice", choice: { kind: "orchestrator_merge" } }, session: { id, staff: true } });
    expect((await projectBoard(db, workspaceId))[0]).toMatchObject({ waiting: 1 });
    const requestId = (await row(id)).openAsks!.open[0]!.id;
    expect(await service.choice(id, requestId, "merge", userId)).toBe(true);
    await settled(async () => expect((await row(id)).staffState).toBe("merged"));
    expect(await enquiries.ofProject(projectId)).toEqual([]);
    // A second answer changes nothing.
    await service.choice(id, requestId, "leave", userId);
    expect((await row(id)).staffState).toBe("merged");
  });

  describe("and is blocked", () => {
    /** Work whose checks failed for good. */
    async function blocked(boss: string) {
      const id = await staff(boss);
      await writeFile(join(await treeOf(id), "b.txt"), "b\n");
      await turn(id, { gate: false, rounds: 2, during: reports(id) });
      await settled(async () => expect((await row(id)).staffState).toBe("blocked"));
      await settled(async () => expect(await told(boss)).toHaveLength(1));
      return id;
    }

    it("is merged on a person's word though its checks failed, once however often they say so, and not pushed", async () => {
      const boss = await orchestrator();
      const id = await blocked(boss);
      expect(await service.standing(id)).toEqual({ state: "blocked", problem: expect.stringContaining("checks still fail") });
      const answers = await Promise.all([service.mergeByPerson(id), service.mergeByPerson(id), service.mergeByPerson(id)]);
      expect(answers.filter((answer) => answer === null).length).toBeGreaterThanOrEqual(1);
      expect((await row(id)).staffState).toBe("merged");
      expect(await service.standing(id)).toBeNull();
      expect(await readFile(join(projectRoot(root, projectId), "b.txt"), "utf8")).toBe("b\n");
      expect((await log()).trim().split("\n")).toHaveLength(2);
      expect((await sh(join(root, `${projectId}.git`), "branch", "--list")).trim()).toBe("");
      await settled(async () => expect(await told(boss)).toHaveLength(2));
      expect((await told(boss))[1]).toContain("Merged into main");
      // Said again later: nothing is left to do.
      expect(await service.mergeByPerson(id)).toBeNull();
      expect((await log()).trim().split("\n")).toHaveLength(2);
      expect(errors).toEqual([]);
    });

    it("is merged on a person's word after they left it unmerged", async () => {
      const boss = await orchestrator();
      const id = await staff(boss);
      await writeFile(join(await treeOf(id), "b.txt"), "b\n");
      await turn(id, { during: reports(id) });
      await settled(async () => expect((await row(id)).openAsks?.open).toHaveLength(1));
      // The card is the question: it is answered first.
      expect(await service.mergeByPerson(id)).toContain("Answer it first");
      await service.choice(id, (await row(id)).openAsks!.open[0]!.id, "leave", userId);
      expect(await service.standing(id)).toEqual({ state: "blocked", problem: "it was left unmerged by a person" });
      await service.sweep();
      expect(await log()).toBe("init\n");
      expect(await service.mergeByPerson(id)).toBeNull();
      expect((await row(id)).staffState).toBe("merged");
    });

    it("is done with when a person settles the session, and the Orchestrator hears of it", async () => {
      const boss = await orchestrator();
      const id = await blocked(boss);
      bus.publish({ seq: null, projectId, threadId: null, event: { type: "thread.settled", projectId, threadId: id, state: "settled", baseBranch: "main", mergeCommitSha: null, conflicts: [], error: null } });
      await settled(async () => expect((await row(id)).staffState).toBe("merged"));
      await settled(async () => expect((await told(boss))[1]).toContain("A person settled it"));
      expect(errors).toEqual([]);
    });

    it("goes back to the session on a conflict, as the Orchestrator's own merges do", async () => {
      const id = await blocked(await orchestrator());
      const repo = projectRoot(root, projectId);
      await writeFile(join(repo, "b.txt"), "other\n");
      await sh(repo, "add", "-A");
      await sh(repo, "commit", "-qm", "main moved");
      expect(await service.mergeByPerson(id)).toBeNull();
      expect((await row(id)).staffReport?.conflicts).toEqual(["b.txt"]);
      expect((await row(id)).status).toBe("queued");
      expect(await readFile(join(repo, "b.txt"), "utf8")).toBe("other\n");
    });

    it("is not a person's to merge while the session works or its checks run", async () => {
      const id = await staff(await orchestrator());
      expect(await service.standing(id)).toEqual({ state: "held", problem: null });
      const turnId = randomUUID();
      await append(id, [{ type: "turn.started", threadId: id, turnId, provider: "claude", model: "m" }]);
      expect(await service.mergeByPerson(id)).toContain("still working");
      const idle = await blocked(await orchestrator());
      await db.update(threads).set({ staffState: "checking" }).where(eq(threads.id, idle));
      expect(await service.mergeByPerson(idle)).toContain("already");
      expect(await log()).toBe("init\n");
    });
  });

  it("goes back to the session on a conflict, and merges what it settled", async () => {
    const boss = await orchestrator();
    const id = await staff(boss);
    const tree = await treeOf(id);
    const repo = projectRoot(root, projectId);
    await writeFile(join(tree, "a.txt"), "theirs\n");
    await writeFile(join(repo, "a.txt"), "moved\n");
    await sh(repo, "commit", "-qam", "main moved");
    await turn(id, { gate: true, during: reports(id) });
    await settled(async () => expect((await row(id)).staffReport?.conflicts).toEqual(["a.txt"]));
    // Asked in its own session, which starts on it.
    await settled(async () => expect((await row(id)).status).toBe("queued"));
    expect(await told(boss)).toEqual([]);
    await writeFile(join(tree, "a.txt"), "both\n");
    await turn(id, { gate: true, during: reports(id) });
    await settled(async () => expect((await row(id)).staffState).toBe("merged"));
    expect(await readFile(join(repo, "a.txt"), "utf8")).toBe("both\n");
    expect(errors).toEqual([]);
  });

  it("reaches the person when a conflict is not settled after two tries", async () => {
    const boss = await orchestrator();
    const id = await staff(boss);
    const tree = await treeOf(id);
    const repo = projectRoot(root, projectId);
    await writeFile(join(tree, "a.txt"), "theirs\n");
    for (const text of ["one", "two", "three"]) {
      await writeFile(join(repo, "a.txt"), `${text}\n`);
      await sh(repo, "commit", "-qam", text);
      await turn(id, { gate: true, during: reports(id) });
      // Sent back to the session, or given up on and asked.
      await settled(async () => {
        const now = await row(id);
        expect(now.status === "queued" || Boolean(now.openAsks?.open.length)).toBe(true);
      });
      if ((await row(id)).openAsks?.open.length) break;
      // Settled, but the branch has moved on again by the time it reports.
      await writeFile(join(tree, "a.txt"), `theirs after ${text}\n`);
    }
    await settled(async () => expect((await row(id)).openAsks?.open[0]?.kind).toBe("choice"));
    expect((await row(id)).staffReport?.conflictTries).toBe(2);
    expect((await row(id)).staffState).not.toBe("merged");
  });

  it("is picked up after a restart that came between the report and the merge", async () => {
    const boss = await orchestrator();
    const id = await staff(boss);
    await writeFile(join(await treeOf(id), "b.txt"), "b\n");
    const heard = vi.spyOn(service, "advance").mockResolvedValue();
    await turn(id, { gate: true, during: reports(id) });
    await new Promise((resolve) => setTimeout(resolve, 100));
    heard.mockRestore();
    expect((await row(id)).staffState).toBe("reported");
    await service.sweep();
    expect((await row(id)).staffState).toBe("merged");
  });

  it("tells the Orchestrator of a turn that ended without a report", async () => {
    const boss = await orchestrator();
    const id = await staff(boss);
    await turn(id, { say: "I think it is fine." });
    await settled(async () => expect((await told(boss))[0]).toContain("without reporting"));
    expect((await row(id)).staffState).toBe("working");
  });

  it("is still the Orchestrator's when it carries on in another session", async () => {
    const boss = await orchestrator();
    const id = await staff(boss);
    await turn(id, { say: "hi" });
    const made = await engine.dispatch({ ...person, internal: true }, { type: "thread.create", projectId, title: "Carried on", worktreeOf: id } as Command);
    expect(made, JSON.stringify(made)).toMatchObject({ ok: true });
    const next = made.ok && made.events[0]!.event.type === "thread.created" ? made.events[0]!.event.threadId : "";
    expect(await row(next)).toMatchObject({ orchestratorThreadId: boss, staffState: "working" });
    expect((await row(id)).staffState).toBeNull();
  });
});

describe("questions, wherever they are answered", () => {
  const QUESTIONS = '<plan_questions>[{"question":"Which colour?","type":"select","options":["Red","Blue"],"recommended":"Red"}]</plan_questions>';
  const enquiries = () => new EnquiryService(db, { pending: async () => [] }).ofProject(projectId);

  it("takes the first answer and refuses the second", async () => {
    const boss = await orchestrator();
    const id = await staff(boss);
    await turn(id, { during: reports(id, "blocked") });
    await settled(async () => expect(await told(boss)).toHaveLength(1));
    await append(id, [{ type: "user.message", threadId: id, text: "Plan it", plan: "draft" } as unknown as DomainEvent]);
    const turnId = await turn(id, { say: QUESTIONS });
    expect(await enquiries()).toMatchObject([{ ask: { kind: "questions", turnId, draft: true, questions: [{ question: "Which colour?" }] } }]);
    const answer = () => engine.dispatch(person, { type: "thread.send", threadId: id, text: "Blue", plan: "draft", provider: "claude", answersTurnId: turnId } as Command);
    const both = await Promise.all([answer(), answer()]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect(both.find((r) => !r.ok)).toMatchObject({ code: "conflict" });
    expect(await enquiries()).toEqual([]);
    // Waiting on the person is not an end the Orchestrator hears about.
    expect(await told(boss)).toHaveLength(1);
  });

  it("is not overtaken by the Orchestrator's message, which goes after the answer", async () => {
    const boss = await orchestrator();
    const id = await staff(boss);
    const turnId = await turn(id, { say: QUESTIONS });
    await messaging.call(boss, "ucch_message", { sessionId: id, text: "How is it going?" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await enquiries()).toHaveLength(1);
    await engine.dispatch(person, { type: "thread.send", threadId: id, text: "Blue", provider: "claude", answersTurnId: turnId } as Command);
    await turn(id, { say: "ok" });
    messaging.requestDelivery(id);
    await settled(async () => expect((await store.threadHistory(id)).some(({ event }) => event.type === "user.message" && Boolean(event.agentMessageIds?.length))).toBe(true));
  });
});

describe("an Orchestrator working by itself", () => {
  it("asks after its limit of turns, and goes on when told to", async () => {
    const boss = await orchestrator();
    const id = await staff(boss);
    // The log alone: what it says is what is counted.
    const messages = Array.from({ length: MAX_AUTOMATIC_TURNS }, () => ({ type: "user.message", threadId: boss, text: "m", agentMessageIds: [randomUUID()] }) as unknown as DomainEvent);
    await store.append({ projectId, threadId: boss }, messages);
    await messaging.call(id, "ucch_message", { sessionId: boss, text: "News" });
    await settled(async () => expect((await row(boss)).openAsks?.open).toHaveLength(1));
    await service.choice(boss, (await row(boss)).openAsks!.open[0]!.id, "orchestrator_continue", userId);
    await settled(async () => expect((await store.threadHistory(boss)).filter(({ event }) => event.type === "user.message")).toHaveLength(MAX_AUTOMATIC_TURNS + 1));
  });
});

describe("the Projects page", () => {
  it("counts a project's tasks and starts projects in Ongoing", async () => {
    await db.insert(projectTasks).values(["planned", "done", "canceled"].map((stage) => ({ title: stage, stage, projectId, workspaceId, createdByUserId: userId })) as never);
    expect(await projectBoard(db, workspaceId)).toMatchObject([{ name: "app", stage: "ongoing", tasks: { done: 1, total: 2 }, link: null, running: 0, waiting: 0 }]);
  });

  it("puts a card where it was dropped, among ones that all started in the same place", async () => {
    const made = await db.insert(projects).values(["b", "c", "d"].map((name, i) => ({ hash: `q${i}0000000000`, workspaceId, userId, name, defaultBranch: "main" }))).returning();
    const order = async (stage: string) => (await projectBoard(db, workspaceId)).filter((card) => card.stage === stage).map((card) => card.name);
    expect(await order("ongoing")).toEqual(["app", "b", "c", "d"]);
    await placeCard(db, made[2]!.id, { before: made[0]!.id });
    expect(await order("ongoing")).toEqual(["app", "d", "b", "c"]);
    await Promise.all([placeCard(db, made[0]!.id, { stage: "plan", before: null }), placeCard(db, made[1]!.id, { stage: "plan", before: null })]);
    expect((await order("plan")).toSorted()).toEqual(["b", "c"]);
    await placeCard(db, projectId, { stage: "plan" });
    expect((await order("plan"))[0]).toBe("app");
  });
});

