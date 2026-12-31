import { z } from "zod";
import type { AgentPermissionMode } from "./permissions.js";

/**
 * Work one UCCH asks another to do (plan17 D4-D6): a desktop asks the cloud
 * server, or the cloud server asks its owner's desktop. The asking side is
 * the *origin*, the side that runs the work the *host*. Both run this same
 * protocol over the node link, in either direction.
 *
 * The origin makes one id and drives everything: it offers the work, sends
 * the commits, starts it, follows its events, brings the result back and says
 * it has it. Every call can be repeated with the same id, so a lost answer is
 * simply asked for again.
 */

/**
 * `task`: a subagent's, one answer. `session`: a person's, open until they end it. `move`: the session itself changes sides (D8).
 * `place`: a person's, in the project's own folder on their computer. Nothing is copied, and nothing comes back.
 */
export const DelegationKind = z.enum(["task", "session", "move", "place"]);
export type DelegationKind = z.infer<typeof DelegationKind>;

/** How much the work may do on the host, lowest first. `strict` is shown as "Ask", `normal` as "Edit", `allow_all` as "Full". */
export const DelegationAccess = z.enum(["readOnly", "strict", "normal", "allow_all"]);
export type DelegationAccess = z.infer<typeof DelegationAccess>;


/** The lowest of the levels: a grant, the parent's own mode. */
export function lowestAccess(...levels: DelegationAccess[]): DelegationAccess {
  const order = DelegationAccess.options;
  return levels.reduce((low, level) => (order.indexOf(level) < order.indexOf(low) ? level : low), "allow_all" as DelegationAccess);
}

/** The permission mode an access level runs under. Read only refuses changes by itself; what is left asks. */
export function modeOfAccess(access: DelegationAccess): AgentPermissionMode {
  return access === "readOnly" ? "strict" : access;
}

export const DelegationState = z.enum([
  "requested",
  "waiting_consent",
  "sending",
  "running",
  "waiting_answer",
  "returning",
  "done",
  "refused",
  "expired",
  "cancelling",
  "cancelled",
  "failed",
  // A move's own steps (D8), after `sending`.
  "prepared",
  "source_sealed",
  "committing",
  "active",
]);
export type DelegationState = z.infer<typeof DelegationState>;

export const FINAL_DELEGATION_STATES = ["done", "refused", "expired", "cancelled", "failed", "active"] as const satisfies readonly DelegationState[];

export function isFinalDelegation(state: string): boolean {
  return (FINAL_DELEGATION_STATES as readonly string[]).includes(state);
}

/** One piece of a bundle on the wire, before base64. */
export const DELEGATION_CHUNK = 256 * 1024;
/** The most a conversation that moves may take, as it is sent. */
export const DELEGATION_MAX_EVENTS_BYTES = 1024 ** 3;
/** The most a host takes for one part. */
export const DELEGATION_MAX_BYTES = 8 * 1024 ** 3;
/** The most one read of a computer's folder answers. */
export const DELEGATION_READ_MAX = 6 * 1024 * 1024;
/** How long a request waits for the person at the host. */
export const DELEGATION_CONSENT_MS = 10 * 60_000;
/** How long a task may take in all. */
export const DELEGATION_DEADLINE_MS = 24 * 60 * 60_000;
/** The longest a `delegate.follow` is held open for news. */
export const DELEGATION_FOLLOW_MS = 20_000;
/** A host keeps a finished task's folder this long after the origin has the result. */
export const DELEGATION_KEEP_MS = 24 * 60 * 60_000;
/** A grant nobody used for this long ends. */
export const DELEGATION_GRANT_IDLE_MS = 30 * 24 * 60 * 60_000;
/** The session id a hosted agent sends its question to: the agent that started it, on the other side. */
export const DELEGATION_PARENT = "parent";

const Sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const DelegationId = z.string().uuid();
const Text = z.string().trim().min(1).max(60_000);

/** What names a project on both sides, best first: the sync link, its repository's address, its first commits. */
export const DelegationProject = z.object({
  /** The cloud project's id: the link of a synced folder, or the project the cloud asks from. */
  cloudProjectId: z.string().uuid().optional(),
  /** `host/owner/name`, never with a user name or a token (`repoKey`). */
  repo: z.string().max(500).optional(),
  roots: z.array(Sha).max(10).default([]),
  name: z.string().max(200),
});
export type DelegationProject = z.infer<typeof DelegationProject>;

export const DelegationPart = z.enum(["commits", "events", "files"]);
export type DelegationPart = z.infer<typeof DelegationPart>;

/** Why a delegation ended other than by finishing. A fixed set: it is a metric's label. */
export const DelegationReason = z.enum([
  "no_grant",
  "scope",
  "busy",
  "denied",
  "consent_timeout",
  "deadline",
  "no_project",
  "many_projects",
  "no_server",
  "disk",
  "disabled",
  "revoked",
  "not_found",
  "agent",
  "error",
]);
export type DelegationReason = z.infer<typeof DelegationReason>;

/** What the host says about a delegation, in every answer. */
const Status = z.object({
  state: DelegationState,
  /** The level the host really uses: the lower of what was asked and what is granted. */
  access: DelegationAccess.nullable().default(null),
  /** Plain words for a person, and for the agent that asked. */
  message: z.string().max(4_000).nullable().default(null),
  reason: DelegationReason.nullable().default(null),
  /** The host's session, once made. */
  threadId: z.string().uuid().nullable().default(null),
  hash: z.string().max(40).nullable().default(null),
  /** Where on the host it runs, when the host has servers of its own. */
  server: z.string().max(200).nullable().default(null),
  /** The session's page there, for a link: a path on the host's own address. */
  path: z.string().max(500).regex(/^\/(?![/\\])/).nullable().default(null),
});
export type DelegationStatus = z.infer<typeof Status>;

export const DelegationResult = z.object({
  status: z.enum(["completed", "failed", "aborted"]),
  text: z.string(),
  /** The commit its branch ended on, and the one it started from; the same when nothing changed. */
  sha: Sha.nullable(),
  base: Sha.nullable(),
  files: z.array(z.string().max(4_096)).max(50),
  moreFiles: z.number().int().nonnegative(),
  /** The bundle `delegate.fetch` gives; null when no file changed. */
  bundle: z.object({ bytes: z.number().int().nonnegative(), sha256: Sha256 }).nullable(),
  usage: z.object({ inputTokens: z.number(), outputTokens: z.number(), cacheReadInputTokens: z.number().optional(), cacheCreationInputTokens: z.number().optional() }),
  costUsd: z.number().nonnegative(),
  toolCalls: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
});
export type DelegationResult = z.infer<typeof DelegationResult>;

export const DelegationQuestion = z.object({ id: z.string().uuid(), text: z.string().max(60_000) });
export type DelegationQuestion = z.infer<typeof DelegationQuestion>;

/** A harness signed in on a computer, with what it can run: the choices of a new session there. */
export const ComputerHarness = z.object({
  provider: z.string().min(1).max(40),
  models: z.array(z.object({ id: z.string().min(1).max(200), name: z.string().max(200) })).max(200),
});
export type ComputerHarness = z.infer<typeof ComputerHarness>;

/** What a computer's owner allows the cloud to have done there (D5). */
export const DelegationGrant = z.object({
  id: z.string().uuid(),
  /** Null: every project on the computer. */
  projectName: z.string().max(200).nullable(),
  access: DelegationAccess,
  askEachTime: z.boolean(),
  remoteApproval: z.boolean(),
  maxConcurrent: z.number().int().min(1).max(16),
  lastUsedAt: z.string().datetime().nullable(),
  expiresAt: z.string().datetime(),
});
export type DelegationGrant = z.infer<typeof DelegationGrant>;

export const DELEGATE_METHODS = {
  /**
   * Offers work, and learns what is needed next. Asked first without `bytes`,
   * to hear which commits the host has, then with them, which is when the
   * person there is asked. Repeated while they decide.
   */
  "delegate.offer": {
    params: z.object({
      id: DelegationId,
      kind: DelegationKind,
      title: z.string().max(200),
      /** The machine asking, as a person knows it. */
      from: z.string().max(200),
      /** Main names whose request it is; a device checks that against its own account. Main itself uses the link's owner. */
      ownerUserId: z.string().uuid().optional(),
      project: DelegationProject,
      /** The parent's own mode: the most the work may do. */
      access: DelegationAccess,
      /** One of the host's servers by name, or `auto`. */
      server: z.string().max(100).optional(),
      /** Absent for a `place` only: it starts from the folder as it is. */
      sha: Sha.optional(),
      /** A `place` only: the session gets a branch and a folder of its own on that computer. */
      ownBranch: z.boolean().optional(),
      bytes: z.number().int().nonnegative().optional(),
      /** The host ends it by itself then, whether or not the origin is there. Absent for a `place`, which stays. */
      deadlineAt: z.string().datetime().optional(),
    }),
    result: Status.extend({
      /** Commits the host has, newest first: what they reach need not be sent. */
      have: z.array(Sha).max(500).default([]),
      choices: z.array(z.string().max(300)).max(50).default([]),
    }),
  },
  /** One piece of a part. `received` is where the next one starts, whatever was sent. */
  "delegate.put": {
    params: z.object({
      id: DelegationId,
      part: DelegationPart,
      offset: z.number().int().nonnegative(),
      total: z.number().int().nonnegative().max(DELEGATION_MAX_BYTES),
      sha256: Sha256,
      data: z.string().max(Math.ceil(DELEGATION_CHUNK / 3) * 4),
    }),
    result: z.object({ received: z.number().int().nonnegative() }),
  },
  /** Makes the session and sends its task. Repeated, it answers with the session that exists. `resend`: the commits did not fit what the host had; send them all. */
  "delegate.start": {
    params: z.object({
      id: DelegationId,
      sha: Sha.optional(),
      task: Text,
      model: z.string().min(1).max(200).optional(),
      provider: z.string().max(40).optional(),
      /**
       * A move (D8), whose `sha` holds the uncommitted work on top of `head`.
       * Nothing runs: the copy is made, and the answer is `prepared`.
       */
      move: z.object({ head: Sha, start: Sha }).optional(),
      /** A `place`: a session that is in the folder already. It is shown from its first message on, and `task` is not sent. */
      adopt: z.string().uuid().optional(),
    }),
    result: Status.extend({ resend: z.boolean().default(false) }),
  },
  /** What happened after `cursor`, held open up to `waitMs` when nothing did. */
  "delegate.follow": {
    params: z.object({ id: DelegationId, cursor: z.number().int().min(-1), waitMs: z.number().int().min(0).max(DELEGATION_FOLLOW_MS).default(0), /** The state the origin knows: another one is news. */ known: DelegationState.optional() }),
    result: Status.extend({
      events: z.array(z.object({ seq: z.number().int().nonnegative(), event: z.unknown() })).max(1_000),
      cursor: z.number().int().min(-1),
      more: z.boolean(),
      /** Text as it is written; may be lost, and is never stored. */
      live: z.array(z.unknown()).max(1_000).default([]),
      question: DelegationQuestion.nullable().default(null),
      /** Whether a permission request may be answered from the origin. */
      approveFromOrigin: z.boolean().default(true),
      result: DelegationResult.nullable().default(null),
    }),
  },
  /** Another message into its session. Sent twice with one `messageId`, it arrives once. */
  "delegate.send": {
    params: z.object({ id: DelegationId, messageId: z.string().uuid(), text: Text, model: z.string().min(1).max(200).optional(), provider: z.string().max(40).optional() }),
    result: Status,
  },
  /**
   * An answer: to the hosted agent's question, from the parent agent; or to a
   * permission request or a limit card, from a person. A question's answer can
   * never settle a permission request: they are separate shapes.
   */
  "delegate.answer": {
    params: z.discriminatedUnion("kind", [
      z.object({ id: DelegationId, kind: z.literal("question"), questionId: z.string().uuid(), text: Text }),
      z.object({ id: DelegationId, kind: z.literal("permission"), requestId: z.string().min(1).max(200), behavior: z.enum(["allow", "deny"]), message: z.string().max(2_000).optional() }),
      z.object({ id: DelegationId, kind: z.literal("choice"), requestId: z.string().min(1).max(200), optionId: z.string().max(200).nullable() }),
    ]),
    result: Status,
  },
  /** Stops the work; `turn` only what runs now, in a session a person holds open. */
  "delegate.cancel": { params: z.object({ id: DelegationId, scope: z.enum(["all", "turn"]).default("all") }), result: Status },
  /** One piece of the result's bundle. */
  "delegate.fetch": {
    params: z.object({ id: DelegationId, offset: z.number().int().nonnegative() }),
    result: z.object({ data: z.string(), total: z.number().int().nonnegative(), sha256: Sha256 }),
  },
  /** The origin has the result: the host may drop its copy, a day later. */
  "delegate.ack": { params: z.object({ id: DelegationId }), result: Status },
  /** A move's last word: the target takes over, or gives up for good. Its answer is stored before it is given. */
  "delegate.commit": { params: z.object({ id: DelegationId, decision: z.enum(["activate", "abort"]) }), result: Status },
  /** A computer tells main what its owner allows there, and what it has. The answer names the grants the owner took away on the web meanwhile. */
  "delegate.grants": {
    params: z.object({ grants: z.array(DelegationGrant).max(500), abilities: z.array(z.string().min(1).max(100)).max(20), harnesses: z.array(ComputerHarness).max(20).optional() }),
    result: z.object({ revoked: z.array(z.string().uuid()).max(500) }),
  },
  /** Main passes on that the owner took a grant away on the web. It can only take away. */
  "delegate.revoke": { params: z.object({ grantId: z.string().uuid() }), result: z.object({ ok: z.boolean() }) },
  /** Reads a project's folder on its owner's computer, for the files and changes of its page. The path is one of the app's own, checked there. */
  "delegate.read": {
    params: z.object({
      ownerUserId: z.string().uuid(),
      cloudProjectId: z.string().uuid(),
      /** The delegation whose session's folder is meant; absent, the project's. */
      session: DelegationId.optional(),
      route: z.string().min(1).max(200),
      query: z.record(z.string().max(100), z.string().max(4_096)),
    }),
    result: z.object({ status: z.number().int().min(200).max(599), body: z.string().max(DELEGATION_READ_MAX) }),
  },
} as const;

export type DelegateMethod = keyof typeof DELEGATE_METHODS;
export type DelegateParams<M extends DelegateMethod> = z.input<(typeof DELEGATE_METHODS)[M]["params"]>;
export type DelegateRequest<M extends DelegateMethod> = z.infer<(typeof DELEGATE_METHODS)[M]["params"]>;
export type DelegateReply<M extends DelegateMethod> = z.infer<(typeof DELEGATE_METHODS)[M]["result"]>;
export type DelegateAnswer<M extends DelegateMethod> = z.input<(typeof DELEGATE_METHODS)[M]["result"]>;

export function isDelegateMethod(name: string): name is DelegateMethod {
  return Object.prototype.hasOwnProperty.call(DELEGATE_METHODS, name);
}
