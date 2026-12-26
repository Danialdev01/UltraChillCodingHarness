import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { and, asc, eq, inArray, sql, ne } from "drizzle-orm";
import { ACCOUNT_AREA_LEVELS, AssignableRole, normalizeAccountAccess, type AccountAccess } from "@ucch/protocol";
import { z } from "zod";
import { projects, sessions, threads, userRegistrationLinks, users, workspaceMembers, workspaces, type Database } from "@ucch/db";
import { hashPassword } from "./password.js";
import type { AuthService } from "./auth.js";
import { NEW_PASSWORD_MIN } from "./email-sign-in.js";
import { toMembership } from "./workspaces.js";
import type { StorageQuota } from "./storage-quota.js";

/** One account as Settings -> Admin -> Users lists it. */
export interface AdminUser {
  id: string;
  email: string | null;
  login: string;
  name: string | null;
  avatarUrl: string | null;
  createdAt: string;
  /** The most recent use of any of its sessions, or null when none is signed in. */
  lastSeenAt: string | null;
  activeSessions: number;
  hasPassword: boolean;
  hasGithub: boolean;
  canCreateWorkspaces: boolean;
  suspended: boolean;
  /** An admin of this server (see `isServerAdmin`): Settings -> Admin, and no cap on access. */
  isServerAdmin: boolean;
  /**
   * Named in `SERVER_ADMIN_EMAILS`: an admin whatever the flag says, so the
   * page cannot take it away.
   */
  adminByConfig: boolean;
  /** What the account may reach, as set here; a server admin reaches everything regardless. */
  access: AccountAccess;
  /** The caller: they cannot suspend or delete themselves. */
  isSelf: boolean;
  ownedWorkspaces: number;
  storageBytes: number;
  storageQuotaBytes: number | null;
}

export interface AdminUserRouteDeps {
  db: Database;
  auth: AuthService;
  quota: StorageQuota;
  adminEmails: readonly string[];
  principalFor(cookies: Record<string, string | undefined>): Promise<{ userId: string } | null>;
  isServerAdmin(userId: string): Promise<boolean>;
  /** An account's access or admin flag changed: drop what was read of it. */
  accessChanged?(userId: string): void;
  workspaceAccessChanged?(userId: string, workspaceId: string): void;
  /**
   * Deletes one project and its files, as Delete project does. False when
   * a turn is still running in it.
   */
  deleteProject(hash: string, ownerId: string): Promise<boolean>;
}

const Password = z.string().min(NEW_PASSWORD_MIN, `the password must be at least ${NEW_PASSWORD_MIN} characters`).max(200);
/** Bytes, or null for no limit. At least a megabyte: anything less is a typo. */
const Quota = z.number().int().min(1024 * 1024, "a storage limit is at least 1 MB").max(Number.MAX_SAFE_INTEGER).nullable();

const Level = z.enum(ACCOUNT_AREA_LEVELS);
const Access = z
  .object({ terminal: Level, database: Level, knowledge: Level, resources: Level, chat: z.boolean() })
  .partial()
  .strict();

const UserCreate = z.object({
  email: z.string().trim().email("that is not an email address").max(320),
  password: Password,
  name: z.string().trim().max(100).optional(),
  canCreateWorkspaces: z.boolean().optional(),
  storageQuotaBytes: Quota.optional(),
  access: Access.optional(),
});

const UserPatch = z
  .object({
    isServerAdmin: z.boolean(),
    access: Access,
    name: z.string().trim().max(100).nullable(),
    email: z.string().trim().email("that is not an email address").max(320),
    canCreateWorkspaces: z.boolean(),
    suspended: z.boolean(),
    storageQuotaBytes: Quota,
  })
  .partial()
  .strict();

/** A unique index refused the write: the address belongs to another account. */
const isUniqueViolation = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === "23505";

const WorkspaceAccess = z.object({
  role: AssignableRole,
  canCreateProject: z.boolean().nullable(),
  canCreateSession: z.boolean().nullable(),
}).strict().nullable();

const RegistrationEmail = z.string().trim().email().max(320).transform((email) => email.toLowerCase());
const Registration = z.object({
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  username: z.string().trim().min(3).max(64).regex(/^[a-z0-9][a-z0-9_.-]*$/i, "use letters, numbers, dots, underscores or hyphens").toLowerCase(),
  password: Password,
});
const registrationHash = (token: string) => createHash("sha256").update(token).digest("hex");

export function registerAdminUserRoutes(app: FastifyInstance, deps: AdminUserRouteDeps): void {
  /** The caller, when they are a server admin; otherwise the refusal is sent. */
  const admin = async (
    request: { cookies: Record<string, string | undefined> },
    reply: { code(status: number): { send(body: unknown): unknown } },
  ): Promise<string | null> => {
    const principal = await deps.principalFor(request.cookies);
    if (!principal) {
      reply.code(401).send({ error: "unauthorized" });
      return null;
    }
    if (!(await deps.isServerAdmin(principal.userId))) {
      reply.code(403).send({ error: "only a server admin can manage users" });
      return null;
    }
    return principal.userId;
  };

  const list = async (callerId: string, only?: string): Promise<AdminUser[]> => {
    const rows = await deps.db
      .select({
        id: users.id,
        email: users.email,
        login: users.login,
        name: users.name,
        avatarUrl: users.avatarUrl,
        createdAt: users.createdAt,
        hasPassword: sql<boolean>`${users.passwordHash} is not null`,
        hasGithub: sql<boolean>`${users.githubId} is not null`,
        canCreateWorkspaces: users.canCreateWorkspaces,
        suspendedAt: users.suspendedAt,
        storageQuotaBytes: users.storageQuotaBytes,
        access: users.access,
      })
      .from(users)
      .where(only ? eq(users.id, only) : undefined)
      .orderBy(asc(users.createdAt));
    const ids = rows.map((row) => row.id);
    if (ids.length === 0) return [];

    const [signedIn, owned, adminRoles, used] = await Promise.all([
      deps.db
        .select({
          userId: sessions.userId,
          n: sql<number>`count(*)::int`,
          lastSeenAt: sql<Date | null>`max(${sessions.lastSeenAt})`,
        })
        .from(sessions)
        .where(and(inArray(sessions.userId, ids), sql`${sessions.expiresAt} > now()`))
        .groupBy(sessions.userId),
      deps.db
        .select({ userId: workspaces.ownerUserId, n: sql<number>`count(*)::int` })
        .from(workspaces)
        .where(and(inArray(workspaces.ownerUserId, ids), ne(workspaces.kind, "skills")))
        .groupBy(workspaces.ownerUserId),
      // The same rule every other admin check uses: a flag, an address, or the first-account fallback.
      Promise.all(ids.map(async (id) => ((await deps.isServerAdmin(id)) ? id : null))),
      deps.quota.usedBy(ids),
    ]);
    const sessionsOf = new Map(signedIn.map((row) => [row.userId, row]));
    const ownedOf = new Map(owned.map((row) => [row.userId, row.n]));
    const admins = new Set(adminRoles.filter((id): id is string => id !== null));

    return rows.map((row) => {
      const seen = sessionsOf.get(row.id);
      const lastSeen = seen?.lastSeenAt ? new Date(seen.lastSeenAt) : null;
      return {
        id: row.id,
        email: row.email,
        login: row.login,
        name: row.name,
        avatarUrl: row.avatarUrl,
        createdAt: row.createdAt.toISOString(),
        lastSeenAt: lastSeen ? lastSeen.toISOString() : null,
        activeSessions: seen?.n ?? 0,
        hasPassword: Boolean(row.hasPassword),
        hasGithub: Boolean(row.hasGithub),
        canCreateWorkspaces: row.canCreateWorkspaces,
        suspended: row.suspendedAt !== null,
        isServerAdmin: admins.has(row.id),
        adminByConfig: Boolean(row.email && deps.adminEmails.includes(row.email.toLowerCase())),
        access: normalizeAccountAccess(row.access),
        isSelf: row.id === callerId,
        ownedWorkspaces: ownedOf.get(row.id) ?? 0,
        storageBytes: used.get(row.id) ?? 0,
        storageQuotaBytes: row.storageQuotaBytes,
      };
    });
  };

  app.get("/api/admin/users", async (request, reply) => {
    const callerId = await admin(request, reply);
    if (!callerId) return reply;
    return { users: await list(callerId) };
  });

  app.post("/api/admin/users/registration-links", async (request, reply) => {
    if (!(await admin(request, reply))) return reply;
    const parsed = z.object({ email: RegistrationEmail }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "enter a valid email address" });
    const { email } = parsed.data;
    if (deps.adminEmails.includes(email)) {
      return reply.code(400).send({ error: "this address is reserved for a server admin" });
    }
    const [existing] = await deps.db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
    if (existing) return reply.code(409).send({ error: "an account already uses that email address" });

    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const values = { email, tokenHash: registrationHash(token), expiresAt };
    await deps.db.insert(userRegistrationLinks).values(values).onConflictDoUpdate({
      target: userRegistrationLinks.email,
      set: values,
    });
    return reply.header("cache-control", "no-store").code(201).send({ token, expiresAt: expiresAt.toISOString() });
  });

  app.post("/api/auth/register", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    const parsed = Registration.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "invalid registration" });
    const { token, username, password } = parsed.data;
    const live = and(eq(userRegistrationLinks.tokenHash, registrationHash(token)), sql`${userRegistrationLinks.expiresAt} > now()`);
    const [link] = await deps.db.select({ email: userRegistrationLinks.email }).from(userRegistrationLinks).where(live).limit(1);
    const expired = () => reply.code(410).send({ error: "this registration link has expired or already been used" });
    if (!link || deps.adminEmails.includes(link.email)) return expired();
    const passwordHash = await hashPassword(password);
    try {
      const registered = await deps.db.transaction(async (tx) => {
        const [consumed] = await tx.delete(userRegistrationLinks).where(live).returning({ email: userRegistrationLinks.email });
        if (!consumed) return false;
        await tx.insert(users).values({
          email: consumed.email,
          login: username,
          passwordUsername: username,
          passwordHash,
          canCreateWorkspaces: false,
        });
        return true;
      });
      if (!registered) return expired();
      return reply.code(201).send({ ok: true });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      return reply.code(409).send({ error: "that username or the invited email address is already in use" });
    }
  });

  const workspaceParams = z.object({ id: z.string().uuid(), workspaceId: z.string().uuid() });
  app.get<{ Params: { id: string } }>("/api/admin/users/:id/workspaces", async (request, reply) => {
    if (!(await admin(request, reply))) return reply;
    const { id } = request.params;
    if (!z.string().uuid().safeParse(id).success) return reply.code(404).send({ error: "user not found" });
    const [user] = await deps.db.select({ id: users.id }).from(users).where(eq(users.id, id)).limit(1);
    if (!user) return reply.code(404).send({ error: "user not found" });
    const rows = await deps.db.select({
      id: workspaces.id,
      name: workspaces.name,
      ownerId: workspaces.ownerUserId,
      role: workspaceMembers.role,
      canCreateProject: workspaceMembers.canCreateProject,
      canCreateSession: workspaceMembers.canCreateSession,
    }).from(workspaces).leftJoin(
      workspaceMembers,
      and(eq(workspaceMembers.workspaceId, workspaces.id), eq(workspaceMembers.userId, id)),
    ).where(ne(workspaces.kind, "skills")).orderBy(asc(workspaces.name), asc(workspaces.id));
    return { workspaces: rows.map(({ id: workspaceId, name, ownerId, role, canCreateProject, canCreateSession }) => ({
      id: workspaceId,
      name,
      membership: ownerId === id
        ? toMembership({ role: "owner", canCreateProject: null, canCreateSession: null })
        : role ? toMembership({ role, canCreateProject, canCreateSession }) : null,
    })) };
  });

  app.put("/api/admin/users/:id/workspaces/:workspaceId", async (request, reply) => {
    if (!(await admin(request, reply))) return reply;
    const params = workspaceParams.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: "workspace or user not found" });
    const parsed = z.object({ membership: WorkspaceAccess }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid workspace permissions" });
    const { id, workspaceId } = params.data;
    const { membership } = parsed.data;
    const result = await deps.db.transaction(async (tx) => {
      const [workspace] = await tx.select({ ownerId: workspaces.ownerUserId })
        .from(workspaces).where(and(eq(workspaces.id, workspaceId), ne(workspaces.kind, "skills"))).for("share");
      const [user] = await tx.select({ id: users.id }).from(users).where(eq(users.id, id)).for("key share");
      if (!workspace || !user) return 404;
      if (workspace.ownerId === id) return 403;
      const target = and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, id));
      if (membership) {
        await tx.insert(workspaceMembers).values({ workspaceId, userId: id, ...membership }).onConflictDoUpdate({
          target: [workspaceMembers.workspaceId, workspaceMembers.userId],
          set: membership,
          setWhere: sql`${workspaceMembers.role} <> 'owner'`,
        });
      } else {
        await tx.delete(workspaceMembers).where(and(target, sql`${workspaceMembers.role} <> 'owner'`));
      }
      return 200;
    });
    if (result === 404) return reply.code(404).send({ error: "workspace or user not found" });
    if (result === 403) return reply.code(403).send({ error: "the workspace owner's permissions cannot be changed" });
    deps.workspaceAccessChanged?.(id, workspaceId);
    return { ok: true };
  });

  app.post("/api/admin/users", async (request, reply) => {
    const callerId = await admin(request, reply);
    if (!callerId) return reply;
    const parsed = UserCreate.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "invalid user" });
    const id = await deps.auth.adminCreateAccount(parsed.data);
    if (!id) return reply.code(409).send({ error: "an account already uses that email address" });
    const [created] = await list(callerId, id);
    return reply.code(201).send({ user: created });
  });

  app.patch<{ Params: { id: string } }>("/api/admin/users/:id", async (request, reply) => {
    const callerId = await admin(request, reply);
    if (!callerId) return reply;
    if (!z.string().uuid().safeParse(request.params.id).success) return reply.code(404).send({ error: "user not found" });
    const parsed = UserPatch.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "invalid change" });
    const { suspended, email, access, ...rest } = parsed.data;
    const id = request.params.id;
    if (suspended && id === callerId) return reply.code(400).send({ error: "you cannot suspend your own account" });
    if (rest.isServerAdmin === false && id === callerId) {
      return reply.code(400).send({ error: "you cannot take away your own admin role" });
    }

    const set: Partial<typeof users.$inferInsert> = { ...rest };
    if (access !== undefined) {
      // Laid over what is stored, so a change to one area leaves the others.
      const [current] = await deps.db.select({ access: users.access }).from(users).where(eq(users.id, id)).limit(1);
      if (!current) return reply.code(404).send({ error: "user not found" });
      set.access = { ...normalizeAccountAccess(current.access), ...access };
    }
    if (rest.name !== undefined) set.name = rest.name || null;
    if (email !== undefined) set.email = email.toLowerCase();
    if (Object.keys(set).length > 0) {
      try {
        const updated = await deps.db.update(users).set(set).where(eq(users.id, id)).returning({ id: users.id });
        if (updated.length === 0) return reply.code(404).send({ error: "user not found" });
      } catch (error) {
        if (isUniqueViolation(error)) return reply.code(409).send({ error: "another account already uses that email address" });
        throw error;
      }
    }
    if (suspended !== undefined && !(await deps.auth.setSuspended(id, suspended))) {
      return reply.code(404).send({ error: "user not found" });
    }
    if (rest.isServerAdmin === true && id !== callerId) {
      // The caller may be an admin only as the first account (`isServerAdmin`'s
      // fallback), which naming anyone else ends: keep them one by flag too.
      await deps.db.update(users).set({ isServerAdmin: true }).where(eq(users.id, callerId));
      deps.accessChanged?.(callerId);
    }
    if (access !== undefined || rest.isServerAdmin !== undefined) deps.accessChanged?.(id);
    const [user] = await list(callerId, id);
    if (!user) return reply.code(404).send({ error: "user not found" });
    return { user };
  });

  app.post<{ Params: { id: string } }>("/api/admin/users/:id/password", async (request, reply) => {
    const callerId = await admin(request, reply);
    if (!callerId) return reply;
    if (!z.string().uuid().safeParse(request.params.id).success) return reply.code(404).send({ error: "user not found" });
    const parsed = z.object({ password: Password }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "a password is required" });
    if (!(await deps.auth.adminSetPassword(request.params.id, parsed.data.password))) {
      return reply.code(404).send({ error: "user not found" });
    }
    return { ok: true };
  });

  /*
   * Deletes the account with everything it owns: its workspaces, their
   * projects and files. Its memberships of other people's workspaces go
   * with it; what it wrote in them stays, unattributed. Refused while any
   * of its projects has a turn running, so no agent is cut off mid-write.
   */
  app.delete<{ Params: { id: string } }>("/api/admin/users/:id", async (request, reply) => {
    const callerId = await admin(request, reply);
    if (!callerId) return reply;
    const id = request.params.id;
    if (!z.string().uuid().safeParse(id).success) return reply.code(404).send({ error: "user not found" });
    if (id === callerId) return reply.code(400).send({ error: "you cannot delete your own account here" });
    const [target] = await deps.db.select({ id: users.id }).from(users).where(eq(users.id, id)).limit(1);
    if (!target) return reply.code(404).send({ error: "user not found" });

    const owned = await deps.db
      .select({ hash: projects.hash, projectId: projects.id })
      .from(projects)
      .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
      .where(eq(workspaces.ownerUserId, id));
    if (owned.length > 0) {
      const [busy] = await deps.db
        .select({ id: threads.id })
        .from(threads)
        .where(
          and(
            inArray(
              threads.projectId,
              owned.map((row) => row.projectId),
            ),
            inArray(threads.status, ["queued", "running", "paused", "cancelling"]),
          ),
        )
        .limit(1);
      if (busy) return reply.code(409).send({ error: "a session is still running in one of their projects -- stop it, then delete" });
    }

    // Signed out first, so nothing they have open writes while it goes.
    await deps.auth.setSuspended(id, true);
    for (const project of owned) {
      if (!(await deps.deleteProject(project.hash, id))) {
        return reply.code(409).send({ error: "a session started in one of their projects meanwhile -- stop it, then delete" });
      }
    }
    await deps.db.delete(users).where(eq(users.id, id));
    return { ok: true };
  });
}
