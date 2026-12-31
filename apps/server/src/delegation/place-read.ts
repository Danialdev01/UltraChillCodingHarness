import type { FastifyInstance } from "fastify";
import { and, eq } from "drizzle-orm";
import { projects, threads, type Database } from "@ucch/db";
import { DELEGATION_READ_MAX, LOCAL_NODE_ID, NODE_FEATURES, type DelegateRequest } from "@ucch/protocol";
import { NodeCallError } from "@ucch/node-link";
import type { Principal } from "../auth.js";
import { isSecretPath } from "../files.js";
import type { DelegationService } from "./service.js";

/**
 * The files and changes of a project that lives on a person's computer, for
 * its page in the cloud. Main passes the page's own reads on; the computer
 * answers them with the same routes its own files have. Reads only, of a
 * fixed list, and only for the computer's owner. What looks like a secret is
 * listed but its contents never leave the computer.
 */

const SHA = "[0-9a-f]{4,64}";
/** Under `/api/projects/:hash/`, with the query each may carry. */
const READS: readonly { path: RegExp; query: readonly string[] }[] = [
  { path: /^files$/, query: [] },
  { path: /^file$/, query: ["path"] },
  { path: /^git\/(?:status|changes|branches)$/, query: [] },
  { path: /^git\/(?:diff|head-content)$/, query: ["path", "scope"] },
  { path: /^git\/log$/, query: ["skip", "limit"] },
  { path: new RegExp(`^git/commits/${SHA}$`), query: [] },
  { path: new RegExp(`^git/commits/${SHA}/diff$`), query: ["path"] },
];

/** What else works on a project's folder: none of it exists on main for a project of a computer. */
const NEEDS_FOLDER = /^(?:file|files|folder|git|replace|preview|browser|design|docker|env|runtimes|framework|diagrams|collabora|shares|commands|omp-trust|server\/move)(?:\/|$)/;
/** Reads that only describe the project, and are empty for one that is elsewhere. */
const HARMLESS = /^(?:preview\/status|browser|docker\/containers|env|env\/requests|env\/project-key|runtimes|framework|commands|omp-trust)$/;

export function readable(route: string, query: Record<string, unknown>): Record<string, string> | null {
  const read = READS.find((one) => one.path.test(route));
  if (!read) return null;
  return Object.fromEntries(read.query.flatMap((key) => (typeof query[key] === "string" ? [[key, query[key]]] : [])));
}

/** On the computer: answers one read. */
export async function readPlace(
  deps: { app: Pick<FastifyInstance, "inject">; db: Database; service: Pick<DelegationService, "finder" | "records" | "grants">; userId: string; owner(): string | null; headers: Record<string, string> },
  input: DelegateRequest<"delegate.read">,
): Promise<{ status: number; body: string }> {
  const { db, service } = deps;
  if (!deps.owner() || deps.owner() !== input.ownerUserId) throw new NodeCallError("EACCES", "this computer is signed in to another account");
  const query = readable(input.route, input.query);
  if (!query) throw new NodeCallError("EUNSUPPORTED", "that cannot be read from here");
  const found = await service.finder.find(deps.userId, { name: "", roots: [], cloudProjectId: input.cloudProjectId });
  if ("reason" in found) return answer(404, "This project has no folder on that computer any more.");
  const grants = (await service.grants?.list()) ?? [];
  if (!(grants.find((g) => g.projectId === found.id) ?? grants.find((g) => g.projectId === null))?.remoteApproval) return answer(403, "That computer no longer lets the cloud use this project. Allow it again there, under Settings, This device.");
  if (query.path !== undefined && isSecretPath(query.path)) return answer(403, "This file may hold secrets, so it is not sent from the computer.");
  const [project] = await db.select({ hash: projects.hash }).from(projects).where(eq(projects.id, found.id)).limit(1);
  let session = "";
  if (input.session) {
    const row = await service.records.host.get(input.session);
    const [thread] = row?.kind === "place" && row.threadId ? await db.select({ hash: threads.hash }).from(threads).where(and(eq(threads.id, row.threadId), eq(threads.projectId, found.id))).limit(1) : [];
    if (!thread) return answer(404, "That session is no longer on the computer.");
    session = thread.hash;
  }
  const params = new URLSearchParams({ ...query, ...(session ? { session } : {}) });
  const reply = await deps.app.inject({ method: "GET", url: `/api/projects/${project!.hash}/${input.route}?${params}`, headers: { ...deps.headers, "accept-encoding": "identity" } });
  if (Buffer.byteLength(reply.body) > DELEGATION_READ_MAX) return answer(413, "This is too large to show from the computer.");
  return { status: reply.statusCode, body: reply.body };
}

const answer = (status: number, error: string) => ({ status, body: JSON.stringify({ error }) });

export interface PlaceGateDeps {
  db: Database;
  service: Pick<DelegationService, "client">;
  nodes: {
    store: { getNode(id: string): Promise<{ name: string; ownerUserId: string | null } | null> };
    registry: { channel(id: string): { call(method: "delegate.read", params: never, options?: { deadlineMs?: number }): Promise<unknown> } | null; has(id: string, feature: string): boolean };
  };
  principal(request: { cookies: Record<string, string | undefined> }): Promise<Principal | null>;
  project(hash: string, userId: string): Promise<{ id: string } | null>;
}

/** Whether a project's folder is on a person's computer, and which one. */
export async function computerOf(db: Database, where: { id: string } | { hash: string }): Promise<string | null> {
  const [row] = await db.select({ location: projects.location, home: projects.homeNodeId }).from(projects).where("id" in where ? eq(projects.id, where.id) : eq(projects.hash, where.hash)).limit(1);
  return row?.location === "native" && row.home && row.home !== LOCAL_NODE_ID ? row.home : null;
}

/** On main: passes on the reads of a project, or a session, whose folder is on a computer, and refuses what needs that folder here. */
export function registerPlaceGate(app: FastifyInstance, deps: PlaceGateDeps): void {
  app.addHook("preHandler", async (request, reply) => {
    const pattern = request.routeOptions.url;
    if (!pattern?.startsWith("/api/projects/:hash/")) return;
    const hash = (request.params as { hash: string }).hash;
    const route = request.url.split("?")[0]!.split("/").slice(4).join("/");
    if (!NEEDS_FOLDER.test(route)) return;
    const query = (request.query ?? {}) as Record<string, unknown>;
    let nodeId = await computerOf(deps.db, { hash });
    let session: string | undefined;
    if (typeof query.session === "string") {
      const [thread] = await deps.db.select({ id: threads.id }).from(threads).innerJoin(projects, eq(projects.id, threads.projectId)).where(and(eq(threads.hash, query.session), eq(projects.hash, hash))).limit(1);
      const place = thread ? await deps.service.client.placeOf(thread.id) : null;
      if (place) {
        nodeId = place.nodeId;
        session = place.id;
      }
    }
    if (!nodeId) return;
    const principal = await deps.principal(request);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    const project = await deps.project(hash, principal.userId);
    if (!project) return reply.code(404).send({ error: "project not found" });
    const node = await deps.nodes.store.getNode(nodeId);
    const name = node?.name ?? "its computer";
    const read = request.method === "GET" ? readable(route, query) : null;
    if (!read) {
      if (request.method === "GET" && HARMLESS.test(route)) return;
      return reply.code(409).send({ error: `This project's folder is on ${name}. That can only be done there.`, code: "on_computer" });
    }
    if (!node || node.ownerUserId !== principal.userId || principal.apiKey) return reply.code(403).send({ error: `Only the owner of ${name} can see its files.`, code: "on_computer" });
    const channel = deps.nodes.registry.channel(nodeId);
    if (!channel) return reply.code(503).send({ error: `${name} is offline. Its files show again when it is back.`, code: "computer_offline" });
    if (!deps.nodes.registry.has(nodeId, NODE_FEATURES.delegatePlace)) return reply.code(409).send({ error: `UCCH on ${name} needs an update first.`, code: "on_computer" });
    try {
      const got = (await channel.call("delegate.read", { ownerUserId: principal.userId, cloudProjectId: project.id, ...(session ? { session } : {}), route, query: read } as never, { deadlineMs: 30_000 })) as { status?: unknown; body?: unknown };
      if (typeof got?.status !== "number" || got.status < 200 || got.status > 599 || typeof got.body !== "string") throw new Error("not understood");
      // Another machine wrote it: shown as data only, whatever it says it is.
      return reply.code(got.status).header("content-type", "application/json; charset=utf-8").header("cache-control", "private, no-store").send(got.body);
    } catch (error) {
      const lost = !(error instanceof NodeCallError) || ["ENODE_DOWN", "ETIMEOUT", "ECANCELLED", "EBUSY"].includes(error.code);
      return reply.code(lost ? 503 : 409).send({ error: lost ? `${name} did not answer. Try again.` : error.message, code: lost ? "computer_offline" : "on_computer" });
    }
  });
}
