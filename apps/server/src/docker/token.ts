import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Who a request to the Docker gateway comes from. The server mints one for
 * every agent turn and terminal (`agent`, scoped to one project) and one for
 * itself (`admin`). The Docker CLI and Compose send it on every request as
 * the `X-UCCH-Token` header, from `HttpHeaders` in the `config.json` that
 * `DOCKER_CONFIG` points at.
 *
 * An agent token also carries the default caps in force when it was minted:
 * every turn and terminal writes a fresh one, so a change to the defaults
 * reaches the next of each without the gateway reading the database.
 */
export interface DockerCaller {
  role: "agent" | "admin";
  /** The user the turn or terminal runs for. */
  userId?: string;
  projectId?: string;
  /** The session, for an agent turn; absent for a terminal. */
  threadId?: string;
  /** Default memory cap, MB. */
  memoryMb?: number;
  /** Default CPUs. */
  cpus?: number;
}

export const DOCKER_TOKEN_HEADER = "x-ucch-token";

interface Payload {
  r: "agent" | "admin";
  u?: string;
  p?: string;
  t?: string;
  m?: number;
  c?: number;
}

function sign(secret: string, body: string): string {
  return createHmac("sha256", secret).update(`ucch-docker:${body}`).digest("base64url");
}

export function mintDockerToken(secret: string, caller: DockerCaller): string {
  const payload: Payload = { r: caller.role };
  if (caller.userId) payload.u = caller.userId;
  if (caller.projectId) payload.p = caller.projectId;
  if (caller.threadId) payload.t = caller.threadId;
  if (caller.memoryMb !== undefined) payload.m = caller.memoryMb;
  if (caller.cpus !== undefined) payload.c = caller.cpus;
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${body}.${sign(secret, body)}`;
}

/** The caller a token names, or null when it is malformed or not signed with `secret`. */
export function verifyDockerToken(secret: string, token: string | undefined | null): DockerCaller | null {
  if (!token) return null;
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) return null;
  const body = token.slice(0, dot);
  const given = Buffer.from(token.slice(dot + 1));
  const expected = Buffer.from(sign(secret, body));
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let payload: Payload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Payload;
  } catch {
    return null;
  }
  if (payload.r !== "agent" && payload.r !== "admin") return null;
  // An agent token without a project could act on nothing: refuse it outright.
  if (payload.r === "agent" && !payload.p) return null;
  const caller: DockerCaller = { role: payload.r };
  if (payload.u) caller.userId = payload.u;
  if (payload.p) caller.projectId = payload.p;
  if (payload.t) caller.threadId = payload.t;
  if (typeof payload.m === "number") caller.memoryMb = payload.m;
  if (typeof payload.c === "number") caller.cpus = payload.c;
  return caller;
}
