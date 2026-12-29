import { USAGE_RANGES } from "@ucch/protocol";
import { WEBHOOK_EVENTS } from "../webhooks.js";
import { MAX_STREAMS_PER_CALLER } from "./event-stream.js";
import { PUBLIC_API_PREFIX } from "./rewrite.js";
import { SESSION_STATUSES } from "./sessions.js";

/**
 * The API's description, `GET /api/v1/openapi.json`: the public API's own
 * routes, and those of the app's an application is most likely to need. What
 * is listed here is kept stable; `openapi.test.ts` holds it to the routes.
 */

type Schema = Record<string, unknown>;

const string: Schema = { type: "string" };
const uuid: Schema = { type: "string", format: "uuid" };
const integer: Schema = { type: "integer" };
const number: Schema = { type: "number" };
const boolean: Schema = { type: "boolean" };
const time: Schema = { type: "string", format: "date-time" };
const anything: Schema = { type: "object", additionalProperties: true };
const orNull = (schema: Schema): Schema => ({ anyOf: [schema, { type: "null" }] });
const list = (items: Schema): Schema => ({ type: "array", items });
const oneOf = (...values: readonly string[]): Schema => ({ type: "string", enum: [...values] });
const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
/** Every property required, but those named with a trailing `?`. */
const object = (properties: Record<string, Schema>): Schema => ({
  type: "object",
  required: Object.keys(properties).filter((key) => !key.endsWith("?")),
  properties: Object.fromEntries(Object.entries(properties).map(([key, value]) => [key.replace(/\?$/, ""), value])),
});

interface Operation {
  tag: string;
  summary: string;
  description?: string;
  query?: Record<string, Schema & { about?: string }>;
  body?: Schema;
  answer?: Schema;
  status?: number;
  /** Not JSON: the event stream. */
  stream?: true;
  open?: true;
}

const prompt = {
  text: string,
  "provider?": oneOf("native", "claude", "codex", "omp", "antigravity"),
  "model?": string,
  "effort?": oneOf("off", "low", "medium", "high", "xhigh", "max"),
  "mode?": oneOf("research", "documentation", "design"),
};
const page = {
  after: { ...integer, about: "Events after this sequence number, oldest first" },
  before: { ...integer, about: "The newest events before this sequence number" },
  limit: { ...integer, minimum: 1, maximum: 500, default: 100 },
};
const session = { session: ref("SessionDetail") };
const accepted = object({ ok: boolean, events: list(anything) });

const OPERATIONS: Record<string, Operation> = {
  "GET /status": {
    tag: "Monitoring",
    summary: "What is running, queued and waiting for an answer, and today's AI usage",
    query: { tz: { ...string, about: "The time zone \"today\" is in, such as Europe/Paris; UTC by default" } },
    answer: object({
      running: integer,
      queued: integer,
      waiting: integer,
      sessions: list(ref("Session")),
      usageToday: object({ costUsd: number, requests: integer, tokens: integer }),
      time,
    }),
  },
  "GET /events": {
    tag: "Monitoring",
    summary: "Live events, as Server-Sent Events",
    description:
      "Stays open. Each message's data is an Event. Without a filter: every project the key may open, live only. " +
      "With `session`, messages carry ids, and `Last-Event-ID` or `after` resumes without a gap. " +
      `A key may hold ${MAX_STREAMS_PER_CALLER} streams.`,
    query: {
      session: { ...uuid, about: "One session, with its answer as it is written" },
      project: { ...string, about: "One project, by its hash" },
      workspace: { ...uuid, about: "One workspace" },
      types: { ...string, about: "Event types, separated by commas; agent.* for a group" },
      after: { ...integer, about: "With session: send what followed this sequence number first" },
    },
    stream: true,
  },
  "GET /openapi.json": { tag: "Monitoring", summary: "This description", answer: anything, open: true },
  "GET /sessions": {
    tag: "Sessions",
    summary: "Sessions in every workspace, newest activity first",
    query: {
      workspace: uuid,
      project: { ...string, about: "A project's hash" },
      status: { ...string, about: `Separated by commas: ${SESSION_STATUSES.join(", ")}` },
      archived: { ...oneOf("0", "1"), about: "1 includes archived sessions" },
      cursor: { ...string, about: "nextCursor of the page before" },
      limit: { ...integer, minimum: 1, maximum: 200, default: 50 },
    },
    answer: object({ sessions: list(ref("Session")), nextCursor: orNull(string) }),
  },
  "POST /projects/{hash}/sessions": {
    tag: "Sessions",
    summary: "Start a session, with a first prompt if you like",
    description: "The session is made even when its prompt is refused: `prompt.sent` says which. Send that prompt again to the session rather than making another.",
    body: object({ "title?": string, "baseBranch?": { ...string, description: "Gives the session a branch and folder of its own, forked from this branch" }, "prompt?": object(prompt) }),
    answer: object({ ...session, "prompt?": object({ sent: boolean, "error?": string, "code?": string }) }),
    status: 201,
  },
  "GET /sessions/{id}": { tag: "Sessions", summary: "A session: its state, latest turn, cost and open questions", answer: object(session) },
  "GET /sessions/{id}/messages": {
    tag: "Sessions",
    summary: "What was said: the prompts and the agent's answers",
    query: page,
    answer: object({ messages: list(ref("Message")), firstSeq: orNull(integer), lastSeq: orNull(integer), hasMore: boolean }),
  },
  "GET /sessions/{id}/events": {
    tag: "Sessions",
    summary: "The session's whole stored history",
    query: page,
    answer: object({ events: list(ref("Event")), hasMore: boolean }),
  },
  "POST /sessions/{id}/messages": {
    tag: "Sessions",
    summary: "Send a prompt",
    description: "Answers once the prompt is accepted; follow the turn with /events or /sessions/{id}. Sending it again runs it again.",
    body: object(prompt),
    answer: accepted,
    status: 202,
  },
  "POST /sessions/{id}/cancel": { tag: "Sessions", summary: "Stop the running turn", answer: accepted, status: 202 },
  "POST /sessions/{id}/permissions/{requestId}": {
    tag: "Sessions",
    summary: "Allow or deny what the agent asked to do",
    body: object({ behavior: oneOf("allow", "deny"), "message?": string, "scope?": oneOf("once", "session") }),
    answer: accepted,
  },
  "POST /sessions/{id}/choices/{requestId}": {
    tag: "Sessions",
    summary: "Answer a choice the session put to you",
    body: object({ optionId: string, "model?": string, "at?": time }),
    answer: accepted,
  },
  "POST /commands": {
    tag: "Sessions",
    summary: "Run any command the app can send",
    description: "For what has no route of its own: compacting, steering, runs, reviews, terminals. `type` names the command; the commands are listed in documentation/reference.md.",
    body: { ...object({ type: string }), additionalProperties: true },
    answer: accepted,
  },

  "GET /me": { tag: "Account", summary: "Whose key this is", answer: anything },
  "GET /me/usage-report": {
    tag: "Account",
    summary: "Your AI usage and its cost",
    query: { range: { ...oneOf(...USAGE_RANGES), default: "month" }, tz: string },
    answer: anything,
  },
  "GET /account/quotas": { tag: "Account", summary: "What is left of your AI providers' limits", answer: anything },
  "GET /activity": { tag: "Account", summary: "Your account's activity log", query: { before: integer, limit: integer }, answer: anything },
  "GET /workspaces": { tag: "Projects", summary: "Your workspaces", answer: anything },
  "GET /workspaces/{id}/projects": { tag: "Projects", summary: "A workspace's projects", answer: anything },
  "GET /projects/{hash}": { tag: "Projects", summary: "A project", answer: anything },
  "PATCH /projects/{hash}": { tag: "Projects", summary: "Change a project", body: anything, answer: anything },
  "DELETE /projects/{hash}": { tag: "Projects", summary: "Delete a project and its files", answer: anything },
  "GET /projects/{hash}/activity": { tag: "Projects", summary: "A project's activity log", answer: anything },
  "GET /projects/{hash}/files": { tag: "Files", summary: "The file tree", answer: anything },
  "GET /projects/{hash}/file": { tag: "Files", summary: "Read a file", query: { path: string }, answer: anything },
  "PUT /projects/{hash}/file": { tag: "Files", summary: "Save a file", body: anything, answer: anything },
  "POST /projects/{hash}/file": { tag: "Files", summary: "Create a file or folder", body: anything, answer: anything },
  "DELETE /projects/{hash}/file": { tag: "Files", summary: "Delete a file", query: { path: string }, answer: anything },
  "GET /projects/{hash}/git/status": { tag: "Git", summary: "The branch and what has changed", answer: anything },
  "GET /projects/{hash}/git/diff": { tag: "Git", summary: "A file's changes", query: { path: string }, answer: anything },
  "GET /projects/{hash}/git/log": { tag: "Git", summary: "The history", answer: anything },
  "GET /projects/{hash}/git/branches": { tag: "Git", summary: "The branches", answer: anything },
  "POST /projects/{hash}/git/stage": { tag: "Git", summary: "Stage files", body: anything, answer: anything },
  "POST /projects/{hash}/git/unstage": { tag: "Git", summary: "Unstage files", body: anything, answer: anything },
  "POST /projects/{hash}/git/commit": { tag: "Git", summary: "Commit what is staged", body: anything, answer: anything },
  "POST /projects/{hash}/git/pull": { tag: "Git", summary: "Pull", answer: anything },
  "POST /projects/{hash}/git/push": { tag: "Git", summary: "Push", answer: anything },
  "GET /tasks": {
    tag: "Tasks",
    summary: "Your tasks, or a workspace's",
    query: { workspace: { ...string, about: "A workspace's hash; without it, your own inbox" }, project: { ...string, about: "With workspace: a project's hash" } },
    answer: object({ tasks: list(anything) }),
  },
  "POST /tasks": { tag: "Tasks", summary: "Add a task", body: anything, answer: object({ task: anything }), status: 201 },
  "GET /tasks/{id}": { tag: "Tasks", summary: "A task", answer: object({ task: anything }) },
  "PATCH /tasks/{id}": { tag: "Tasks", summary: "Change a task", body: anything, answer: anything },
  "DELETE /tasks/{id}": { tag: "Tasks", summary: "Delete a task", answer: anything },
};

const Session = {
  id: uuid,
  hash: string,
  title: string,
  status: oneOf(...SESSION_STATUSES),
  waiting: { ...boolean, description: "It needs a permission or a choice answered" },
  provider: orNull(string),
  branch: orNull(string),
  baseBranch: orNull(string),
  worktreeState: orNull(string),
  settleState: orNull(string),
  archivedAt: orNull(time),
  lastActivityAt: time,
  createdAt: time,
  project: object({ id: uuid, hash: string, name: string }),
  workspaceId: uuid,
  url: string,
};

const SCHEMAS: Record<string, Schema> = {
  Session: object(Session),
  SessionDetail: object({
    ...Session,
    latestTurn: orNull(
      object({ id: uuid, model: orNull(string), costUsd: number, stopReason: orNull(string), error: orNull(string), endedAt: orNull(time) }),
    ),
    turns: integer,
    costUsd: number,
    pending: object({
      permissions: list(object({ requestId: string, toolName: string, description: orNull(string), input: {} })),
      choices: list(object({ requestId: string, kind: string, title: string, "detail?": string, options: list(anything) })),
    }),
  }),
  Message: object({ seq: integer, at: time, role: oneOf("user", "agent"), turnId: orNull(uuid), text: string }),
  Event: object({
    seq: { ...orNull(integer), description: "Null for a passing event, which is not stored" },
    at: time,
    projectId: uuid,
    sessionId: orNull(uuid),
    event: { ...object({ type: string }), additionalProperties: true },
  }),
  Error: object({ error: string, "code?": oneOf("invalid", "unauthorized", "forbidden", "not_found", "conflict", "rate_limited", "internal") }),
  WebhookNotice: object({
    id: { ...uuid, description: "The delivery: the same when it is sent again" },
    event: oneOf(...WEBHOOK_EVENTS, "test"),
    createdAt: time,
    "workspaceId?": uuid,
    "project?": object({ id: uuid, hash: string, name: string }),
    "session?": orNull(object({ id: uuid, hash: string })),
    "url?": string,
    data: anything,
  }),
};

const json = (schema: Schema) => ({ "application/json": { schema } });
const failure = (description: string) => ({ description, content: json(ref("Error")) });

/** Each `METHOD /path` the description lists. */
export const DESCRIBED = Object.keys(OPERATIONS);

export function openApiDocument(origin: string): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const [key, operation] of Object.entries(OPERATIONS)) {
    const [method, path] = key.split(" ") as [string, string];
    const parameters = [
      ...[...path.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({ name, in: "path", required: true, schema: string })),
      ...Object.entries(operation.query ?? {}).map(([name, { about, ...schema }]) => ({ name, in: "query", ...(about ? { description: about } : {}), schema })),
    ];
    const status = String(operation.status ?? 200);
    (paths[path] ??= {})[method.toLowerCase()] = {
      tags: [operation.tag],
      summary: operation.summary,
      operationId: `${method.toLowerCase()}${path.replace(/\.json$/, "").replace(/[{}]/g, "").replace(/[/-](\w)/g, (_all, letter: string) => letter.toUpperCase())}`,
      ...(operation.description ? { description: operation.description } : {}),
      ...(operation.open ? { security: [] } : {}),
      ...(parameters.length > 0 ? { parameters } : {}),
      ...(operation.body ? { requestBody: { required: true, content: json(operation.body) } } : {}),
      responses: {
        [status]: operation.stream
          ? { description: "The stream", content: { "text/event-stream": { schema: string } } }
          : { description: "Done", content: json(operation.answer ?? anything) },
        ...(operation.open
          ? {}
          : {
              "400": failure("The request is not valid"),
              "401": failure("No key, or one that no longer works"),
              "403": failure("The key or your role does not allow it"),
              "404": failure("Not there, or not yours to see"),
              "409": failure("Not possible as things are now"),
              "429": failure("Too many requests; wait for Retry-After"),
            }),
      },
    };
  }
  return {
    openapi: "3.1.0",
    info: { title: "UCCH API", version: "1.0.0", description: "Run and follow coding sessions from another application. Send your API key as a bearer token." },
    servers: [{ url: `${origin.replace(/\/+$/, "")}${PUBLIC_API_PREFIX}` }],
    security: [{ apiKey: [] }],
    paths,
    components: { securitySchemes: { apiKey: { type: "http", scheme: "bearer", bearerFormat: "ucch_pat_..." } }, schemas: SCHEMAS },
  };
}
