import type { FastifyInstance } from "fastify";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { projects, sessions, threads, users, workspaceMembers, workspaces, type Database } from "@ucch/db";
import type { AuthService } from "./auth.js";
import { NEW_PASSWORD_MIN } from "./email-sign-in.js";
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
  /** An admin of this server (see `isServerAdmin`). */
  isServerAdmin: boolean;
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
  /**
   * Deletes one project and its files, as Delete project does. False when
   * a turn is still running in it.
   */
  deleteProject(hash: string, ownerId: string): Promise<boolean>;
}

const Password = z.string().min(NEW_PASSWORD_MIN, `the password must be at least ${NEW_PASSWORD_MIN} characters`).max(200);
/** Bytes, or null for no limit. At least a megabyte: anything less is a typo. */
const Quota = z.number().int().min(1024 * 1024, "a storage limit is at least 1 MB").max(Number.MAX_SAFE_INTEGER).nullable();

const UserCreate = z.object({
  email: z.string().trim().email("that is not an email address").max(320),
  password: Password,
  name: z.string().trim().max(100).optional(),
  canCreateWorkspaces: z.boolean().optional(),
  storageQuotaBytes: Quota.optional(),
});

const UserPatch = z
  .object({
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

/**
 * `/api/admin/users`: every account on the server, for its admins to add,
 * edit, suspend, give a new password, limit and delete. Not workspace
 * membership -- that stays with each workspace's own admins.
 */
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
        .where(inArray(workspaces.ownerUserId, ids))
        .groupBy(workspaces.ownerUserId),
      // `isServerAdmin`'s fallback when no admin addresses are configured.
      deps.adminEmails.length > 0
        ? Promise.resolve([])
        : deps.db
            .selectDistinct({ userId: workspaceMembers.userId })
            .from(workspaceMembers)
            .where(and(inArray(workspaceMembers.userId, ids), inArray(workspaceMembers.role, ["owner", "admin"]))),
      deps.quota.usedBy(ids),
    ]);
    const sessionsOf = new Map(signedIn.map((row) => [row.userId, row]));
    const ownedOf = new Map(owned.map((row) => [row.userId, row.n]));
    const roleAdmins = new Set(adminRoles.map((row) => row.userId));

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
        isServerAdmin:
          deps.adminEmails.length > 0
            ? Boolean(row.email && deps.adminEmails.includes(row.email.toLowerCase()))
            : roleAdmins.has(row.id),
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
    const { suspended, email, ...rest } = parsed.data;
    const id = request.params.id;
    if (suspended && id === callerId) return reply.code(400).send({ error: "you cannot suspend your own account" });

    const set: Partial<typeof users.$inferInsert> = { ...rest };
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
