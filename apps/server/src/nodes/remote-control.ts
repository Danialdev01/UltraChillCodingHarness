import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { NativeRemoteRequest } from "@ucch/protocol";
import type { DeviceRouteDeps } from "./device-routes.js";
import type { NativeStore } from "./native-store.js";
import type { NodeRegistry } from "./registry.js";

const id = z.string().uuid();
const target = z.object({ nodeId: id, projectId: id }).strict();
const command = z.discriminatedUnion("op", [
  z.object({ op: z.literal("open") }).strict(),
  z.object({ op: z.literal("call"), sessionId: id, request: NativeRemoteRequest }).strict(),
  z.object({ op: z.literal("close"), sessionId: id }).strict(),
]);
const idleMs = 5 * 60_000;
type Session = z.infer<typeof target> & {
  sessionId: string;
  userId: string;
  login: string;
  channel: NonNullable<ReturnType<NodeRegistry["channel"]>>;
  expires: number;
  controller: AbortController;
};
type Deps = Pick<DeviceRouteDeps, "principal" | "store" | "registry" | "audit" | "now"> & { native: NativeStore; permitsRemote: NonNullable<DeviceRouteDeps["permitsRemote"]> };

/** Main knows no Native workspace paths or thread history. Bind each session
 * to one browser login and one authenticated link, even across reconnects. */
export function registerRemoteControlRoutes(app: FastifyInstance, deps: Deps): void {
  const sessions = new Map<string, Session>();
  const now = deps.now ?? Date.now;
  const audit = (s: Session, phase: "start" | "end", reason?: string) =>
    deps.audit({
      userId: s.userId, action: "node.remote_control", targetType: "node", targetId: s.nodeId,
      summary: phase === "start" ? "Started remote control" : "Ended remote control",
      details: { projectId: s.projectId, sessionId: s.sessionId, phase, ...(reason ? { reason } : {}) },
    });

  async function end(s: Session, reason: string) {
    if (!sessions.delete(s.sessionId)) return;
    s.controller.abort();
    if (deps.registry.channel(s.nodeId) === s.channel) {
      void s.channel.call("native.remote", {
        projectId: s.projectId, sessionId: s.sessionId, request: { method: "session.close" },
      }, { deadlineMs: 5000 }).catch(() => {});
    }
    await audit(s, "end", reason);
  }

  function retire(s: Session, reason: string) {
    void end(s, reason).catch(() => app.log.error("Failed to record remote control session end"));
  }
  const off = deps.registry.on((event) => {
    if (event.type === "down") {
      for (const s of sessions.values()) if (s.nodeId === event.nodeId) retire(s, "offline");
    }
  });
  const timer = setInterval(() => {
    for (const s of sessions.values()) if (s.expires <= now()) retire(s, "idle");
  }, 30_000);
  timer.unref();
  app.addHook("onClose", async () => {
    clearInterval(timer);
    off();
    await Promise.all([...sessions.values()].map((s) => end(s, "shutdown")));
  });

  async function handle(req: FastifyRequest, reply: FastifyReply, params: unknown, body: unknown) {
    reply.header("Cache-Control", "no-store");
    const p = await deps.principal(req);
    if (!p) return reply.code(401).send({ error: "unauthorized" });
    if (p.pending || p.apiKey || !p.scopes.includes("exec") || !p.scopes.includes("write") || !p.scopes.includes("read")) {
      return reply.code(403).send({ error: "forbidden" });
    }
    const parsed = target.safeParse(params);
    const action = command.safeParse(body);
    if (!parsed.success || !action.success) return reply.code(400).send({ error: "invalid remote request" });
    const { nodeId, projectId } = parsed.data;
    const op = action.data;
    const missing = () => reply.code(404).send({ error: "remote project or session unavailable" });
    const s = op.op === "open" ? undefined : sessions.get(op.sessionId);
    if (op.op !== "open") {
      if (!s || s.userId !== p.userId || s.login !== p.sessionId || s.nodeId !== nodeId || s.projectId !== projectId) return missing();
      if (s.expires <= now()) {
        await end(s, "idle");
        return missing();
      }
      if (op.op === "close") {
        await end(s, "closed");
        return { closed: true };
      }
    }
    const allowed = async () => {
      const node = await deps.store.getNode(nodeId);
      if (node?.kind !== "personal" || node.ownerUserId !== p.userId || node.status !== "active") return false;
      if (!(await deps.permitsRemote(p.userId, nodeId, projectId))) return false;
      return (await deps.native.stubsOf([nodeId])).some((stub) =>
        stub.nodeId === nodeId && stub.projectId === projectId && stub.remoteControl);
    };
    if (!(await allowed())) {
      if (s) await end(s, "revoked");
      return missing();
    }
    const channel = deps.registry.channel(nodeId);
    if (!channel || (s && s.channel !== channel)) {
      if (s) await end(s, "offline");
      return reply.code(503).send({ error: "device offline" });
    }
    if (op.op === "open") {
      if ([...sessions.values()].filter((item) => item.userId === p.userId).length >= 16) {
        return reply.code(429).send({ error: "too many remote sessions" });
      }
      const sessionId = randomUUID();
      const opened = { sessionId, nodeId, projectId, userId: p.userId, login: p.sessionId,
        channel, expires: now() + idleMs, controller: new AbortController() };
      await audit(opened, "start");
      sessions.set(sessionId, opened);
      if (deps.registry.channel(nodeId) !== channel) {
        await end(opened, "offline");
        return reply.code(503).send({ error: "device offline" });
      }
      return { sessionId, url: `/remote/${nodeId}/${projectId}#${sessionId}` };
    }
    if (!s || op.op !== "call" || s.controller.signal.aborted) return missing();
    s.expires = now() + idleMs;
    let result;
    try {
      result = await channel.call("native.remote", { projectId, sessionId: s.sessionId, request: op.request },
        { signal: s.controller.signal, deadlineMs: 30_000 });
    } catch {
      return reply.code(502).send({ error: "remote request failed" });
    }
    if (!(await allowed()) || deps.registry.channel(nodeId) !== channel || s.controller.signal.aborted) {
      await end(s, "revoked");
      return missing();
    }
    return { data: result.data };
  }

  app.post("/api/account/native-projects/:nodeId/:projectId/remote", (req, reply) => handle(req, reply, req.params, req.body));
  app.post<{ Params: { projectId: string } }>("/api/account/native-projects/:projectId/open", (req, reply) => {
    const device = z.object({ nodeId: id }).strict().safeParse(req.body);
    return handle(req, reply, device.success ? { ...device.data, projectId: req.params.projectId } : null, { op: "open" });
  });
}
