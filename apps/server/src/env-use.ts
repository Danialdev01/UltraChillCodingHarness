import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import type { Executor } from "@ucch/agent";
import { envUseRequests, threads, type Database } from "@ucch/db";
import {
  ENV_MASK_MIN,
  ENV_USE_MAX_VARS,
  formatEnvRef,
  isEnvRefName,
  isEnvUseTool,
  type EnvUseGrant,
  type EnvUseRequest,
  type EnvUseSpec,
  type EnvUseTool,
} from "@ucch/protocol";
import type { AuditInput } from "./audit.js";
import { EnvSpecError, hostOf, requestRefs, requestSpec, sendEnvRequest } from "./env-request.js";
import { runSpec, runWithEnv } from "./env-run.js";
import type { EnvVarService } from "./env-vars.js";
import type { VaultVar } from "./env-vault.js";

/** How long a tool call waits for an answer: less than the shortest wait a CLI allows a tool. */
export const ENV_WAIT_MS = 25 * 60_000;
/** How long an approval for a session holds, and an approval nobody has used yet. */
export const ENV_GRANT_MS = 12 * 60 * 60_000;
const MAX_PENDING = 20;

/** A value held in memory while an approval for it holds. `cipher` tells whether the variable has changed since. */
interface Held {
  id: string;
  name: string;
  cipher: string;
  value: string;
}

interface Grant {
  id: string;
  projectId: string;
  threadId: string;
  kind: EnvUseSpec["kind"];
  target: string;
  values: Held[];
  expiresAt: number;
}

type Answer = { behavior: "allow"; values: Held[] } | { behavior: "deny"; message?: string } | { behavior: "later" };
type Row = typeof envUseRequests.$inferSelect;
type Result = { content: string; isError: boolean };

export interface EnvUseSession {
  projectId: string;
  executor: Executor;
  save(path: string, bytes: Buffer): Promise<void>;
}

/** The turn asking, and where its card is shown. */
export interface EnvUseCall {
  threadId: string;
  turnId: string | null;
  /** The turn's own: aborted when it is stopped. */
  signal: AbortSignal;
  /** The tool call's connection: gone when the CLI is, which leaves the question open. */
  gone?: AbortSignal | undefined;
  requested(id: string, tool: EnvUseTool, spec: EnvUseSpec, description: string): Promise<void>;
  resolved(id: string, behavior: "allow" | "deny"): Promise<void>;
}

export interface EnvUseDeps {
  db: Database;
  env: Pick<EnvVarService, "stored" | "open">;
  session(threadId: string): Promise<EnvUseSession | null>;
  /** The open requests or approvals of a project changed: its pages read them again. */
  changed(projectId: string): void;
  audit(entry: AuditInput): void;
  /** Starts a turn on a session whose turn ended while a request waited, once it is free. Says why when it could not. */
  followUp(threadId: string, userId: string, text: string): Promise<string | null>;
  onError(error: unknown): void;
  now?: () => number;
  waitMs?: number;
  send?: typeof sendEnvRequest;
}

const toolOf = (spec: EnvUseSpec): EnvUseTool => (spec.kind === "run" ? "env_run" : "env_request");
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** What an approval for the session covers: the same variables with the same website, or the exact same command. */
function scopeOf(threadId: string, spec: EnvUseSpec, variables: readonly { id: string }[]): string {
  const ids = variables.map((v) => v.id).sort();
  return hash(spec.kind === "run" ? [threadId, "run", ids, spec.command, spec.cwd, spec.variables] : [threadId, "request", ids, hostOf(spec.url)]);
}

function summaryOf(spec: EnvUseSpec): string {
  return spec.kind === "run" ? spec.command.replace(/\s+/g, " ").slice(0, 200) : `${spec.method} ${spec.url.slice(0, 200)}`;
}

/** The value's length, read off its ciphertext: AES-GCM adds nothing to it. */
function isShort(variable: VaultVar): boolean {
  return Buffer.from(variable.value.split(".")[2] ?? "", "base64url").length < ENV_MASK_MIN;
}

/**
 * An agent's use of the project's environment variables.
 *
 * The agent names a variable; a person approves the exact request or
 * command, with the project key when their browser does not hold it; the
 * server decrypts the named values, uses them, and takes them back out of
 * what comes back. The project key is never kept. Values are kept in memory
 * only, for an approval nobody has used yet or one given for the session,
 * and end with the process.
 *
 * What is asked is stored first (`env_use_requests`), so a question
 * outlives the tool call's wait, the turn and a restart. An answer after
 * the turn ended starts another, which carries out the stored request by
 * its id: what runs is what was shown, not what the agent says next.
 */
export class EnvUseService {
  readonly #waiting = new Map<string, (answer: Answer) => void>();
  readonly #approved = new Map<string, { values: Held[]; expiresAt: number }>();
  readonly #grants = new Map<string, Grant>();
  #closing = false;

  constructor(private readonly deps: EnvUseDeps) {}

  /** Whether the project has a project key, and so the tools. */
  async offered(projectId: string): Promise<boolean> {
    try {
      return (await this.deps.env.stored(projectId)).length > 0;
    } catch {
      return false;
    }
  }

  /**
   * At start: an approval nobody used lost its values with the last
   * process, and maybe the message that would have told the session. Its
   * question opens again, rather than waiting where nobody sees it.
   */
  async restore(): Promise<void> {
    await this.deps.db.update(envUseRequests).set({ status: "pending", answeredByUserId: null, answeredAt: null }).where(eq(envUseRequests.status, "approved"));
  }

  /** The process is stopping: turns are cut off, but their questions stay open. */
  shutdown(): void {
    this.#closing = true;
  }

  async call(call: EnvUseCall, name: string, args: Record<string, unknown>): Promise<Result> {
    try {
      const session = await this.deps.session(call.threadId);
      if (!session) throw new EnvSpecError("the session is gone");
      if (name === "env_list") return { content: await this.#list(session.projectId), isError: false };
      if (!isEnvUseTool(name)) throw new EnvSpecError(`there is no tool called ${name}`);
      const id = typeof args.request_id === "string" ? args.request_id.trim() : "";
      if (id) return await this.#carryOut(call, session, id);

      const spec = name === "env_run" ? runSpec(args) : requestSpec(args);
      const names = spec.kind === "run" ? spec.variables.map((v) => v.name) : requestRefs(spec);
      if (!names.length) throw new EnvSpecError("the request refers to no variable; write @{ENV-NAME} where the value goes, or use your ordinary web tools");
      const variables = await this.#find(session.projectId, names);
      const granted = await this.#granted(call.threadId, spec, variables);
      if (granted) {
        this.#audit(session.projectId, null, "env.use", spec, variables, call.threadId, "Used under an approval for the session");
        return await this.#use(randomUUID(), spec, granted, session, call.signal);
      }
      return await this.#ask(call, session, await this.#open(call, session.projectId, spec, variables));
    } catch (error) {
      if (error instanceof EnvSpecError) return { content: error.message, isError: true };
      this.deps.onError(error);
      return { content: `The environment variable could not be used: ${error instanceof Error ? error.message : "unknown error"}`, isError: true };
    }
  }

  async #list(projectId: string): Promise<string> {
    const vars = await this.deps.env.stored(projectId);
    if (!vars.length) return "This project has no environment variables. A person can add one under Docs, Environment Variables.";
    return vars
      .map((v) => {
        const label = isEnvRefName(v.name) ? formatEnvRef(v.name) : `${JSON.stringify(v.name)} (cannot be used: its name needs renaming to letters, digits, _, . and -)`;
        return `- ${label}${v.tags.length ? ` [${v.tags.join(", ")}]` : ""}${v.url ? ` ${v.url}` : ""}`;
      })
      .join("\n");
  }

  async #find(projectId: string, names: readonly string[]): Promise<VaultVar[]> {
    const unique = [...new Set(names)];
    if (unique.length > ENV_USE_MAX_VARS) throw new EnvSpecError(`at most ${ENV_USE_MAX_VARS} variables at a time`);
    const stored = await this.deps.env.stored(projectId);
    return unique.map((name) => {
      const found = stored.filter((v) => v.name === name);
      if (found.length === 1) return found[0]!;
      throw new EnvSpecError(
        found.length ? `the project has ${found.length} variables called ${name}; the person has to rename one` : `the project has no variable called ${name}; env_list gives the names`,
      );
    });
  }

  /** Whether the variables are still the ones a person approved: a new value, name or project key ends it. */
  async #current(projectId: string, values: readonly Held[]): Promise<boolean> {
    const stored = new Map((await this.deps.env.stored(projectId)).map((v) => [v.id, v]));
    return values.every((v) => stored.get(v.id)?.value === v.cipher && stored.get(v.id)?.name === v.name);
  }

  async #granted(threadId: string, spec: EnvUseSpec, variables: readonly VaultVar[]): Promise<Held[] | null> {
    const key = scopeOf(threadId, spec, variables);
    const grant = this.#grants.get(key);
    if (!grant) return null;
    if (grant.expiresAt > this.#now() && (await this.#current(grant.projectId, grant.values))) return grant.values;
    this.#grants.delete(key);
    this.deps.changed(grant.projectId);
    return null;
  }

  /** The stored question: the one already open for this very use, or a new one. */
  async #open(call: EnvUseCall, projectId: string, spec: EnvUseSpec, variables: readonly VaultVar[]): Promise<Row> {
    const { db } = this.deps;
    const fingerprint = hash([spec, variables.map((v) => v.id)]);
    const open = await db
      .select()
      .from(envUseRequests)
      .where(and(eq(envUseRequests.threadId, call.threadId), eq(envUseRequests.status, "pending")));
    const same = open.find((row) => row.fingerprint === fingerprint && !this.#waiting.has(row.id));
    if (same) return same;
    if (open.length >= MAX_PENDING) throw new EnvSpecError("too many uses are already waiting for the person; end your turn until they are answered");
    const [row] = await db
      .insert(envUseRequests)
      .values({
        id: randomUUID(),
        projectId,
        threadId: call.threadId,
        turnId: call.turnId,
        spec: spec as unknown as Record<string, unknown>,
        fingerprint,
        variables: variables.map(({ id, name }) => ({ id, name })),
      })
      .returning();
    return row!;
  }

  async #ask(call: EnvUseCall, session: EnvUseSession, row: Row): Promise<Result> {
    const spec = row.spec as unknown as EnvUseSpec;
    if (call.signal.aborted) {
      if (!this.#closing) await this.#move(row.id, "pending", "cancelled");
      return { content: "The turn was cancelled.", isError: true };
    }
    // Registered before the card shows, so no answer can come too early.
    const waiting = new Promise<Answer>((resolve) => {
      const settle = (answer: Answer) => {
        clearTimeout(timer);
        call.signal.removeEventListener("abort", stopped);
        call.gone?.removeEventListener("abort", later);
        if (this.#waiting.get(row.id) === settle) this.#waiting.delete(row.id);
        resolve(answer);
      };
      const later = () => settle({ behavior: "later" });
      const stopped = () => settle(this.#closing ? { behavior: "later" } : { behavior: "deny", message: "The turn was cancelled." });
      const timer = setTimeout(later, this.deps.waitMs ?? ENV_WAIT_MS);
      timer.unref?.();
      call.signal.addEventListener("abort", stopped, { once: true });
      call.gone?.addEventListener("abort", later, { once: true });
      this.#waiting.set(row.id, settle);
    });
    const names = row.variables.map((v) => v.name).join(", ");
    try {
      await call.requested(row.id, toolOf(spec), spec, `Use ${names}`);
    } catch (error) {
      // Nobody reads this wait any more: an answer has to start a turn instead.
      this.#waiting.get(row.id)?.({ behavior: "later" });
      throw error;
    }
    this.deps.changed(row.projectId);
    const answer = await waiting;
    if (answer.behavior === "deny" && call.signal.aborted) await this.#move(row.id, "pending", "cancelled");
    await call.resolved(row.id, answer.behavior === "allow" ? "allow" : "deny").catch(this.deps.onError);
    this.deps.changed(row.projectId);
    if (answer.behavior === "later") return { content: waitingText(row.id), isError: false };
    if (answer.behavior === "deny") return { content: `The person denied this use of ${names}.${answer.message ? ` They said: ${answer.message}` : " Do not ask again for the same thing."}`, isError: true };
    if (!(await this.#move(row.id, "approved", "used"))) return { content: "This approval was already used.", isError: true };
    this.#approved.delete(row.id);
    return this.#use(row.id, spec, answer.values, session, call.signal);
  }

  /** An earlier request by its id, once a person has approved it. */
  async #carryOut(call: EnvUseCall, session: EnvUseSession, id: string): Promise<Result> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new EnvSpecError("request_id is not an id you were given");
    const [row] = await this.deps.db
      .select()
      .from(envUseRequests)
      .where(and(eq(envUseRequests.id, id), eq(envUseRequests.threadId, call.threadId)))
      .limit(1);
    if (!row) throw new EnvSpecError("this session has no such request");
    if (row.status === "pending") return this.#waiting.has(id) ? { content: waitingText(id), isError: false } : this.#ask(call, session, row);
    if (row.status !== "approved") throw new EnvSpecError(row.status === "used" ? "that approval was already used; make the request again if it is still needed" : "that request was not approved");
    const held = this.#approved.get(id);
    if (!held || held.expiresAt <= this.#now() || !(await this.#current(row.projectId, held.values))) {
      // The server restarted, the approval ran out, or the variable changed: the same question again.
      this.#approved.delete(id);
      if (!(await this.#move(id, "approved", "pending"))) throw new EnvSpecError("that approval was already used");
      return this.#ask(call, session, row);
    }
    if (!(await this.#move(id, "approved", "used"))) throw new EnvSpecError("that approval was already used");
    this.#approved.delete(id);
    return this.#use(id, row.spec as unknown as EnvUseSpec, held.values, session, call.signal);
  }

  async #use(id: string, spec: EnvUseSpec, values: readonly Held[], session: EnvUseSession, signal: AbortSignal): Promise<Result> {
    return spec.kind === "run"
      ? runWithEnv(spec, values, session.executor, signal)
      : (this.deps.send ?? sendEnvRequest)(id, spec, values, { save: session.save, signal });
  }

  /** One step of a request's life; false when someone else took it first. */
  async #move(id: string, from: string, to: string, userId?: string): Promise<boolean> {
    const moved = await this.deps.db
      .update(envUseRequests)
      .set({ status: to, ...(userId ? { answeredByUserId: userId, answeredAt: new Date(this.#now()) } : {}) })
      .where(and(eq(envUseRequests.id, id), eq(envUseRequests.status, from)))
      .returning({ id: envUseRequests.id });
    return moved.length > 0;
  }

  /** What waits for a person in a project, oldest first. */
  async pending(projectId: string): Promise<EnvUseRequest[]> {
    const rows = await this.deps.db
      .select({ row: envUseRequests })
      .from(envUseRequests)
      .innerJoin(threads, eq(threads.id, envUseRequests.threadId))
      .where(and(eq(envUseRequests.projectId, projectId), eq(envUseRequests.status, "pending"), isNull(threads.archivedAt)))
      .orderBy(asc(envUseRequests.createdAt));
    if (!rows.length) return [];
    const stored = new Map((await this.deps.env.stored(projectId)).map((v) => [v.id, v]));
    return rows.map(({ row }) => {
      const spec = row.spec as unknown as EnvUseSpec;
      return {
        id: row.id,
        threadId: row.threadId,
        spec,
        variables: row.variables.map(({ id, name }) => ({ id, name, short: stored.has(id) && isShort(stored.get(id)!) })),
        host: spec.kind === "request" ? hostOf(spec.url) : null,
        createdAt: row.createdAt.toISOString(),
      };
    });
  }

  /** Whether a session has a use nobody has answered. */
  async waits(threadId: string): Promise<boolean> {
    const rows = await this.deps.db
      .select({ id: envUseRequests.id })
      .from(envUseRequests)
      .where(and(eq(envUseRequests.threadId, threadId), eq(envUseRequests.status, "pending")))
      .limit(1);
    return rows.length > 0;
  }

  /**
   * A person's yes, with the project key. Throws `WrongProjectKey`, which
   * leaves the request open. Null when there is no such open request.
   */
  async approve(input: { projectId: string; id: string; userId: string; projectKey: string; scope: "once" | "session" }): Promise<{ warning: string | null } | null> {
    const row = await this.#pendingRow(input.projectId, input.id);
    if (!row) return null;
    const opened = await this.deps.env.open(row.projectId, input.projectKey, row.variables.map((v) => v.id));
    const values = opened.map(({ stored, value }): Held => ({ id: stored.id, name: stored.name, cipher: stored.value, value }));
    if (row.variables.some((asked) => !values.some((v) => v.id === asked.id && v.name === asked.name))) {
      throw new EnvSpecError("A variable in this request was renamed or removed. Deny it, and ask the agent to try again.");
    }
    if (!(await this.#move(row.id, "pending", "approved", input.userId))) return null;
    const spec = row.spec as unknown as EnvUseSpec;
    const expiresAt = this.#now() + ENV_GRANT_MS;
    if (input.scope === "session") {
      this.#sweep();
      this.#grants.set(scopeOf(row.threadId, spec, row.variables), {
        id: randomUUID(),
        projectId: row.projectId,
        threadId: row.threadId,
        kind: spec.kind,
        target: spec.kind === "run" ? spec.command : hostOf(spec.url),
        values,
        expiresAt,
      });
    }
    this.#audit(row.projectId, input.userId, "env.approve", spec, row.variables, row.threadId, input.scope === "session" ? "Allowed for the session" : "Allowed once");
    this.deps.changed(row.projectId);
    const waiter = this.#waiting.get(row.id);
    if (waiter) {
      waiter({ behavior: "allow", values });
      return { warning: null };
    }
    this.#approved.set(row.id, { values, expiresAt });
    return {
      warning: await this.deps.followUp(
        row.threadId,
        input.userId,
        `The person approved your use of ${refs(row)} for: ${summaryOf(spec)}\n\nCall ${toolOf(spec)} with only request_id "${row.id}" to carry it out, then continue. It works once.`,
      ),
    };
  }

  /** A person's no. False when there is no such open request. */
  async deny(input: { projectId: string; id: string; userId: string; message?: string | undefined }): Promise<boolean> {
    const row = await this.#pendingRow(input.projectId, input.id);
    if (!row || !(await this.#move(row.id, "pending", "denied", input.userId))) return false;
    const spec = row.spec as unknown as EnvUseSpec;
    this.#audit(row.projectId, input.userId, "env.deny", spec, row.variables, row.threadId, "Denied");
    this.deps.changed(row.projectId);
    const waiter = this.#waiting.get(row.id);
    if (waiter) waiter({ behavior: "deny", ...(input.message ? { message: input.message } : {}) });
    else {
      const warning = await this.deps.followUp(
        row.threadId,
        input.userId,
        `The person denied your use of ${refs(row)} for: ${summaryOf(spec)}\n\n${input.message || "Continue without it if you can. Do not ask again for the same thing."}`,
      );
      if (warning) this.deps.onError(new Error(warning));
    }
    return true;
  }

  async grants(projectId: string): Promise<EnvUseGrant[]> {
    this.#sweep();
    const mine = [...this.#grants.values()].filter((grant) => grant.projectId === projectId);
    if (!mine.length) return [];
    const rows = await this.deps.db
      .select({ id: threads.id, title: threads.title, hash: threads.hash })
      .from(threads)
      .where(inArray(threads.id, [...new Set(mine.map((g) => g.threadId))]))
      .orderBy(desc(threads.createdAt));
    const byId = new Map(rows.map((row) => [row.id, row]));
    return mine.flatMap((grant) => {
      const thread = byId.get(grant.threadId);
      if (!thread) return [];
      return [{
        id: grant.id,
        threadId: grant.threadId,
        threadTitle: thread.title ?? "",
        threadHash: thread.hash,
        variables: grant.values.map((v) => v.name),
        target: grant.target,
        kind: grant.kind,
        expiresAt: new Date(grant.expiresAt).toISOString(),
      }];
    });
  }

  revoke(projectId: string, id: string, userId: string): boolean {
    for (const [key, grant] of this.#grants) {
      if (grant.id !== id || grant.projectId !== projectId) continue;
      this.#grants.delete(key);
      this.deps.audit({
        projectId, userId, clientId: null, action: "env.revoke", targetType: "thread", targetId: grant.threadId,
        summary: `Ended the session's use of ${grant.values.map((v) => v.name).join(", ")}`,
      });
      this.deps.changed(projectId);
      return true;
    }
    return false;
  }

  /** A session was archived or deleted: its approvals end and its questions close. */
  async endSession(threadId: string): Promise<void> {
    for (const [key, grant] of this.#grants) if (grant.threadId === threadId) this.#grants.delete(key);
    const closed = await this.deps.db
      .update(envUseRequests)
      .set({ status: "cancelled" })
      .where(and(eq(envUseRequests.threadId, threadId), inArray(envUseRequests.status, ["pending", "approved"])))
      .returning({ id: envUseRequests.id, projectId: envUseRequests.projectId });
    for (const { id } of closed) {
      this.#approved.delete(id);
      this.#waiting.get(id)?.({ behavior: "deny", message: "The session was closed." });
    }
    if (closed[0]) this.deps.changed(closed[0].projectId);
  }

  async #pendingRow(projectId: string, id: string): Promise<Row | null> {
    const [row] = await this.deps.db
      .select()
      .from(envUseRequests)
      .where(and(eq(envUseRequests.id, id), eq(envUseRequests.projectId, projectId), eq(envUseRequests.status, "pending")))
      .limit(1);
    return row ?? null;
  }

  /** Forgets values whose approval has run out. */
  #sweep(): void {
    const now = this.#now();
    for (const [key, grant] of this.#grants) if (grant.expiresAt <= now) this.#grants.delete(key);
    for (const [id, held] of this.#approved) if (held.expiresAt <= now) this.#approved.delete(id);
  }

  #audit(projectId: string, userId: string | null, action: string, spec: EnvUseSpec, variables: readonly { name: string }[], threadId: string, what: string): void {
    this.deps.audit({
      projectId,
      userId,
      clientId: null,
      action,
      targetType: "thread",
      targetId: threadId,
      summary: `${what}: ${variables.map((v) => v.name).join(", ")} for ${spec.kind === "run" ? "a command" : hostOf(spec.url)}`,
      details: { variables: variables.map((v) => v.name), use: summaryOf(spec) },
    });
  }

  #now(): number {
    return this.deps.now?.() ?? Date.now();
  }
}

const refs = (row: Row) => row.variables.map((v) => formatEnvRef(v.name)).join(", ");

function waitingText(id: string): string {
  return `Still waiting for the person to approve this (request ${id}). End your turn now and say what you are waiting for. Their answer starts a new turn by itself; do not ask again or poll.`;
}
