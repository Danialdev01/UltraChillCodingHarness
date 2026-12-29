import type { FastifyInstance } from "fastify";
import { eq, isNotNull, sql } from "drizzle-orm";
import { serverSettings, threads, users, type Database } from "@ucch/db";
import {
  readServerCodeIndex,
  readServerIntegrations,
  ServerIntegrationSettingsPatch,
  type ServerIntegrationSettings,
  type ServerIntegrationsView,
  readServerResources,
  type ServerCodeIndexSettings,
  type ServerCodeIndexSettingsPatch,
  ServerResourceSettingsPatch,
  type ServerResourceSettings,
  type ServerConsumer,
  type ServerResourcesView,
  parseServerAddress,
  type ServerAddressView,
} from "@ucch/protocol";
import { z } from "zod";
import type { AddressProbes, ServerAddressStore } from "./server-address.js";

/**
 * The server's own settings (plan6 §1), kept in memory and written through:
 * the resource governor reads them on every sample, and a sample must not
 * wait on the database.
 */
export class ServerSettingsStore {
  #resources: ServerResourceSettings = readServerResources({});
  #codeIndex: ServerCodeIndexSettings = readServerCodeIndex({});
  #integrations: ServerIntegrationSettings = readServerIntegrations({});
  readonly #listeners: ((settings: ServerResourceSettings) => void)[] = [];
  readonly #codeIndexListeners: ((settings: ServerCodeIndexSettings, before: ServerCodeIndexSettings) => void)[] = [];

  constructor(private readonly db: Database) {}

  async load(): Promise<ServerResourceSettings> {
    const [row] = await this.db
      .select({
        resources: serverSettings.resources,
        codeIndex: serverSettings.codeIndex,
        integrations: serverSettings.integrations,
      })
      .from(serverSettings)
      .where(eq(serverSettings.id, "server"))
      .limit(1);
    this.#resources = readServerResources(row?.resources);
    this.#integrations = readServerIntegrations(row?.integrations);
    const before = this.#codeIndex;
    this.#codeIndex = readServerCodeIndex(row?.codeIndex);
    this.#emit();
    for (const listener of this.#codeIndexListeners) listener(this.#codeIndex, before);
    return this.#resources;
  }

  /** The code index settings (plan7 §2). */
  get codeIndex(): ServerCodeIndexSettings {
    return this.#codeIndex;
  }

  /** Called with the new and the previous code index settings each time they change. */
  onCodeIndexChange(listener: (settings: ServerCodeIndexSettings, before: ServerCodeIndexSettings) => void): void {
    this.#codeIndexListeners.push(listener);
  }

  async setCodeIndex(patch: ServerCodeIndexSettingsPatch): Promise<ServerCodeIndexSettings> {
    const before = this.#codeIndex;
    const next = readServerCodeIndex({ ...before, ...patch, providers: { ...before.providers, ...patch.providers } });
    await this.db
      .insert(serverSettings)
      .values({ id: "server", codeIndex: next })
      .onConflictDoUpdate({ target: serverSettings.id, set: { codeIndex: next, updatedAt: sql`now()` } });
    this.#codeIndex = next;
    for (const listener of this.#codeIndexListeners) listener(next, before);
    return next;
  }

  /** Outside services, such as the draw.io server. */
  get integrations(): ServerIntegrationSettings {
    return this.#integrations;
  }

  async setIntegrations(patch: ServerIntegrationSettingsPatch): Promise<ServerIntegrationSettings> {
    const next = readServerIntegrations({ ...this.#integrations, ...patch });
    await this.db
      .insert(serverSettings)
      .values({ id: "server", integrations: next })
      .onConflictDoUpdate({ target: serverSettings.id, set: { integrations: next, updatedAt: sql`now()` } });
    this.#integrations = next;
    return next;
  }

  get resources(): ServerResourceSettings {
    return this.#resources;
  }

  /** Called with the new settings each time they change. */
  onChange(listener: (settings: ServerResourceSettings) => void): void {
    this.#listeners.push(listener);
  }

  async setResources(patch: ServerResourceSettingsPatch): Promise<ServerResourceSettings> {
    const next = readServerResources({ ...this.#resources, ...patch });
    await this.db
      .insert(serverSettings)
      .values({ id: "server", resources: next })
      .onConflictDoUpdate({ target: serverSettings.id, set: { resources: next, updatedAt: sql`now()` } });
    this.#resources = next;
    this.#emit();
    return next;
  }

  #emit(): void {
    for (const listener of this.#listeners) listener(this.#resources);
  }
}

export interface ServerSettingsRouteDeps {
  db: Database;
  store: ServerSettingsStore;
  principalFor(cookies: Record<string, string | undefined>): Promise<{ userId: string } | null>;
  /** `SERVER_ADMIN_EMAILS`: when not empty, only these accounts may change the limits. */
  adminEmails: readonly string[];
  live(): Omit<ServerResourcesView["live"], "pausedTurns" | "disk" | "consumers">;
  /** The volume projects live on. */
  disk?(): Promise<{ usedBytes: number; totalBytes: number } | null>;
  /** Top consumers; only asked for an admin, since it names every workspace's sessions. */
  consumers?(): Promise<ServerConsumer[]>;
  /** Stops one `background` consumer; false when it is no longer there. */
  stopBackground?(id: string, userId: string): Promise<boolean>;
  address: ServerAddressStore;
  probes: AddressProbes;
  /** The port previews are served on, when it is not the address's own. */
  previewPort?(): number | undefined;
  /** `COLLABORA_URL`: the Collabora server used while the setting is empty. */
  collaboraEnvUrl?: string;
}

/**
 * Whether an account is an admin of the server (of the application, not of
 * one workspace): one marked so (`users.is_server_admin`: the default and
 * bypass accounts, and whoever another admin made one on Settings → Admin →
 * Users), or one of `SERVER_ADMIN_EMAILS`. Admins see Settings → Admin and
 * may change the server's limits.
 *
 * Owning a workspace does not make anyone an admin: anyone allowed to may
 * make a workspace, and would then have run the server. Only when nobody is
 * an admin at all -- a fresh GitHub-only install -- does the first account
 * stand in, so the server can never be left without one.
 */
export async function isServerAdmin(db: Database, adminEmails: readonly string[], userId: string): Promise<boolean> {
  const [user] = await db
    .select({ email: users.email, flagged: users.isServerAdmin })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!user) return false;
  if (user.flagged) return true;
  if (user.email && adminEmails.includes(user.email.toLowerCase())) return true;
  if (adminEmails.length > 0) return false;
  const [anyAdmin] = await db.select({ id: users.id }).from(users).where(eq(users.isServerAdmin, true)).limit(1);
  if (anyAdmin) return false;
  const [first] = await db.select({ id: users.id }).from(users).orderBy(users.createdAt).limit(1);
  return first?.id === userId;
}

/**
 * `GET` and `PATCH /api/server/resources`. Anyone signed in may read them --
 * they are shown on Settings → Admin → Usage; changing them takes an admin
 * of the server: one of `SERVER_ADMIN_EMAILS`, or, with that unset, an owner
 * or admin of any workspace.
 */
export function registerServerSettingsRoutes(app: FastifyInstance, deps: ServerSettingsRouteDeps): void {
  const canEdit = (userId: string): Promise<boolean> => isServerAdmin(deps.db, deps.adminEmails, userId);

  const view = async (userId: string): Promise<ServerResourcesView> => {
    const [paused] = await deps.db
      .select({ n: sql<number>`count(*)::int` })
      .from(threads)
      .where(
        sql`${threads.status} = 'paused' or (${isNotNull(threads.scheduledResume)} and ${threads.scheduledResume} ->> 'reason' in ('memory', 'cpu', 'restart'))`,
      );
    const admin = await canEdit(userId);
    const [disk, consumers] = await Promise.all([
      deps.disk ? deps.disk().catch(() => null) : null,
      admin && deps.consumers ? deps.consumers().catch(() => null) : null,
    ]);
    return {
      settings: deps.store.resources,
      canEdit: admin,
      live: { ...deps.live(), pausedTurns: paused?.n ?? 0, disk, consumers },
    };
  };

  app.get("/api/server/resources", async (request, reply) => {
    const principal = await deps.principalFor(request.cookies);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    return view(principal.userId);
  });

  app.patch("/api/server/resources", async (request, reply) => {
    const principal = await deps.principalFor(request.cookies);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    const parsed = ServerResourceSettingsPatch.strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "invalid settings" });
    if (!(await canEdit(principal.userId))) return reply.code(403).send({ error: "only a server admin can change the server's limits" });
    await deps.store.setResources(parsed.data);
    return view(principal.userId);
  });

  /** Stops what an agent or terminal left running: a `background` row of the consumers. */
  app.post<{ Params: { id: string } }>("/api/server/background/:id/stop", async (request, reply) => {
    const principal = await deps.principalFor(request.cookies);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    if (!(await canEdit(principal.userId))) return reply.code(403).send({ error: "only a server admin can stop processes" });
    if (!(await deps.stopBackground?.(request.params.id, principal.userId))) {
      return reply.code(404).send({ error: "These processes are no longer running." });
    }
    return { ok: true };
  });

  /*
   * `GET` and `PATCH /api/server/integrations`. Anyone signed in may read
   * them: the file view needs the draw.io server to open a diagram. Changing
   * them takes an admin of the server, as the limits above do.
   */
  const integrations = async (userId: string): Promise<ServerIntegrationsView> => ({
    settings: deps.store.integrations,
    canEdit: await canEdit(userId),
    collabora: {
      enabled: Boolean(deps.store.integrations.collaboraUrl || deps.collaboraEnvUrl),
      fromEnv: deps.store.integrations.collaboraUrl ? null : (deps.collaboraEnvUrl ?? null),
    },
  });

  app.get("/api/server/integrations", async (request, reply) => {
    const principal = await deps.principalFor(request.cookies);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    return integrations(principal.userId);
  });

  app.patch("/api/server/integrations", async (request, reply) => {
    const principal = await deps.principalFor(request.cookies);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    const parsed = ServerIntegrationSettingsPatch.strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "invalid settings" });
    if (!(await canEdit(principal.userId))) {
      return reply.code(403).send({ error: "only a server admin can change the integrations" });
    }
    await deps.store.setIntegrations(parsed.data);
    return integrations(principal.userId);
  });

  /*
   * `GET` and `PATCH /api/server/address`, and a check of one before it is
   * saved. Admins only, and read-only while the environment sets it.
   */
  const addressView = (): ServerAddressView => ({
    origin: deps.address.origin,
    source: deps.address.source,
    canEdit: deps.address.source !== "environment",
  });
  /** The admin asking, or null once refused. */
  const admin = async (cookies: Record<string, string | undefined>): Promise<401 | 403 | null> => {
    const principal = await deps.principalFor(cookies);
    if (!principal) return 401;
    return (await canEdit(principal.userId)) ? null : 403;
  };
  const refusal = (code: 401 | 403) => ({ error: code === 401 ? "unauthorized" : "only a server admin can see or change the server's address" });
  const Body = z.object({ origin: z.string().max(400) }).strict();

  app.get("/api/server/address", async (request, reply) => {
    const refused = await admin(request.cookies);
    if (refused) return reply.code(refused).send(refusal(refused));
    return addressView();
  });

  app.post("/api/server/address/check", async (request, reply) => {
    const refused = await admin(request.cookies);
    if (refused) return reply.code(refused).send(refusal(refused));
    const body = Body.safeParse(request.body);
    const parsed = parseServerAddress(body.success ? body.data.origin : "");
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
    const current = parsed.address.origin === deps.address.origin;
    return deps.probes.check(parsed.address, (current ? deps.previewPort?.() : null) ?? parsed.address.port);
  });

  app.patch("/api/server/address", async (request, reply) => {
    const refused = await admin(request.cookies);
    if (refused) return reply.code(refused).send(refusal(refused));
    const body = Body.safeParse(request.body);
    const parsed = parseServerAddress(body.success ? body.data.origin : "");
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
    if (deps.address.source === "environment") {
      return reply.code(409).send({ error: "ROOT_DOMAIN or PUBLIC_WEB_ORIGIN in the server's environment sets the address" });
    }
    await deps.address.write(deps.db, parsed.address);
    deps.address.applied(parsed.address);
    return addressView();
  });
}
