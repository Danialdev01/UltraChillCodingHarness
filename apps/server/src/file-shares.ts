import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { fileShareRecipients, fileShares, projects, users, type Database } from "@ucch/db";
import { decryptSecret, encryptSecret } from "./crypto.js";
import { isSecretPath } from "./files.js";
import type { WorkspaceService } from "./workspaces.js";

export type ShareAccess = "view" | "edit";
/** `members`: anyone signed in who belongs to the project's workspace. */
export type ShareAudience = "public" | "users" | "members";

export interface ShareRecipient {
  email: string;
  access: ShareAccess;
}

/** A share as Workspace Settings lists it. `publicAccess` is also what members get on a `members` share. */
export interface ShareSummary {
  id: string;
  projectId: string;
  projectHash: string;
  projectName: string;
  paths: string[];
  audience: ShareAudience;
  publicAccess: ShareAccess;
  recipients: ShareRecipient[];
  createdBy: { id: string; name: string } | null;
  createdAt: Date;
  /** The raw token, so the link can be copied again; null when the server cannot decrypt it. */
  token: string | null;
}

export interface ShareInput {
  audience: ShareAudience;
  publicAccess: ShareAccess;
  recipients: ShareRecipient[];
}

/** A live share as a visitor's request resolves it. */
export interface LiveShare {
  id: string;
  workspaceId: string;
  projectId: string;
  projectName: string;
  paths: string[];
  audience: ShareAudience;
  publicAccess: ShareAccess;
}

export type ShareError = "not_found" | "forbidden" | "invalid";

/** At most this many files in one link, and this many people on it. */
export const SHARE_MAX_PATHS = 200;
export const SHARE_MAX_RECIPIENTS = 50;

export function hashShareToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export const normalizeEmail = (email: string) => email.trim().toLowerCase();

/**
 * Links to a project's files for people outside it.
 *
 * Anyone who can write to the project may share its files. The person who
 * made a link, or anyone who manages the workspace's members, may change who
 * it is for or revoke it; everyone else in the workspace sees only their own.
 */
export class FileShareService {
  constructor(
    private readonly db: Database,
    private readonly workspaces: WorkspaceService,
    private readonly secretKey: string | undefined,
  ) {}

  async create(
    project: { id: string; workspaceId: string },
    actorId: string,
    paths: readonly string[],
    input: ShareInput,
  ): Promise<{ token: string; share: ShareSummary } | { error: ShareError; message: string }> {
    if (!(await this.workspaces.allows(project.workspaceId, actorId, "project.write"))) {
      return { error: "forbidden", message: "your role cannot share this project's files" };
    }
    const cleaned = cleanPaths(paths);
    if ("error" in cleaned) return cleaned;
    const recipients = cleanRecipients(input);
    if ("error" in recipients) return recipients;

    const token = randomBytes(24).toString("base64url");
    const id = await this.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(fileShares)
        .values({
          workspaceId: project.workspaceId,
          projectId: project.id,
          tokenHash: hashShareToken(token),
          tokenEncrypted: this.secretKey ? encryptSecret(token, this.secretKey) : null,
          paths: cleaned.paths,
          audience: input.audience,
          publicAccess: input.publicAccess,
          createdBy: actorId,
        })
        .returning({ id: fileShares.id });
      if (recipients.list.length > 0) {
        await tx.insert(fileShareRecipients).values(recipients.list.map((r) => ({ shareId: row!.id, ...r })));
      }
      return row!.id;
    });
    const [share] = await this.#summaries(eq(fileShares.id, id));
    return { token, share: { ...share!, token } };
  }

  /** The workspace's live shares: all of them for a manager, else the caller's own. */
  /**
   * The shares a member of the workspace can open, newest first: every
   * members-only link, every link naming their address, and their own. Another
   * member's public link is left out -- it is theirs to hand around.
   */
  async sharedWith(workspaceId: string, actorId: string, email: string | null): Promise<ShareSummary[] | null> {
    if (!(await this.workspaces.canView(workspaceId, actorId))) return null;
    const named = email
      ? this.db
          .select({ id: fileShareRecipients.shareId })
          .from(fileShareRecipients)
          .where(eq(fileShareRecipients.email, normalizeEmail(email)))
      : null;
    return this.#summaries(
      and(
        eq(fileShares.workspaceId, workspaceId),
        isNull(fileShares.revokedAt),
        or(
          eq(fileShares.audience, "members"),
          eq(fileShares.createdBy, actorId),
          named ? and(eq(fileShares.audience, "users"), inArray(fileShares.id, named)) : undefined,
        ),
      )!,
    );
  }

  /** Whether an account belongs to the workspace a `members` share is in. */
  isMember(workspaceId: string, userId: string): Promise<boolean> {
    return this.workspaces.canView(workspaceId, userId);
  }

  async list(workspaceId: string, actorId: string): Promise<ShareSummary[] | null> {
    if (!(await this.workspaces.canView(workspaceId, actorId))) return null;
    const manages = await this.workspaces.allows(workspaceId, actorId, "members.manage");
    return this.#summaries(
      and(
        eq(fileShares.workspaceId, workspaceId),
        isNull(fileShares.revokedAt),
        manages ? undefined : eq(fileShares.createdBy, actorId),
      )!,
    );
  }

  async update(
    workspaceId: string,
    actorId: string,
    shareId: string,
    input: ShareInput,
  ): Promise<{ share: ShareSummary } | { error: ShareError; message: string }> {
    if (!(await this.#mayManage(workspaceId, actorId, shareId))) {
      return { error: "not_found", message: "share not found" };
    }
    const recipients = cleanRecipients(input);
    if ("error" in recipients) return recipients;
    await this.db.transaction(async (tx) => {
      await tx
        .update(fileShares)
        .set({ audience: input.audience, publicAccess: input.publicAccess })
        .where(eq(fileShares.id, shareId));
      await tx.delete(fileShareRecipients).where(eq(fileShareRecipients.shareId, shareId));
      if (recipients.list.length > 0) {
        await tx.insert(fileShareRecipients).values(recipients.list.map((r) => ({ shareId, ...r })));
      }
    });
    const [share] = await this.#summaries(eq(fileShares.id, shareId));
    return { share: share! };
  }

  async revoke(workspaceId: string, actorId: string, shareId: string): Promise<boolean> {
    if (!(await this.#mayManage(workspaceId, actorId, shareId))) return false;
    await this.db.update(fileShares).set({ revokedAt: new Date() }).where(eq(fileShares.id, shareId));
    return true;
  }

  /** A share by its raw token, or null for one that is unknown or revoked. */
  async resolve(token: string): Promise<LiveShare | null> {
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(token)) return null;
    const [row] = await this.db
      .select({
        id: fileShares.id,
        workspaceId: fileShares.workspaceId,
        projectId: fileShares.projectId,
        projectName: projects.name,
        paths: fileShares.paths,
        audience: fileShares.audience,
        publicAccess: fileShares.publicAccess,
      })
      .from(fileShares)
      .innerJoin(projects, eq(projects.id, fileShares.projectId))
      .where(and(eq(fileShares.tokenHash, hashShareToken(token)), isNull(fileShares.revokedAt)))
      .limit(1);
    if (!row) return null;
    return {
      ...row,
      audience: row.audience as ShareAudience,
      publicAccess: row.publicAccess as ShareAccess,
    };
  }

  /** What one address may do with a `users` share, or null when it is not on it. */
  async recipientAccess(shareId: string, email: string): Promise<ShareAccess | null> {
    const [row] = await this.db
      .select({ access: fileShareRecipients.access })
      .from(fileShareRecipients)
      .where(and(eq(fileShareRecipients.shareId, shareId), eq(fileShareRecipients.email, normalizeEmail(email))))
      .limit(1);
    return (row?.access as ShareAccess | undefined) ?? null;
  }

  async #mayManage(workspaceId: string, actorId: string, shareId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ createdBy: fileShares.createdBy })
      .from(fileShares)
      .where(and(eq(fileShares.id, shareId), eq(fileShares.workspaceId, workspaceId), isNull(fileShares.revokedAt)))
      .limit(1);
    if (!row) return false;
    if (row.createdBy === actorId && (await this.workspaces.canView(workspaceId, actorId))) return true;
    return this.workspaces.allows(workspaceId, actorId, "members.manage");
  }

  async #summaries(where: SQL): Promise<ShareSummary[]> {
    const rows = await this.db
      .select({
        id: fileShares.id,
        projectId: fileShares.projectId,
        projectHash: projects.hash,
        projectName: projects.name,
        paths: fileShares.paths,
        audience: fileShares.audience,
        publicAccess: fileShares.publicAccess,
        createdById: fileShares.createdBy,
        createdByName: sql<string | null>`coalesce(${users.name}, ${users.login})`,
        createdAt: fileShares.createdAt,
        tokenEncrypted: fileShares.tokenEncrypted,
      })
      .from(fileShares)
      .innerJoin(projects, eq(projects.id, fileShares.projectId))
      .leftJoin(users, eq(users.id, fileShares.createdBy))
      .where(where)
      .orderBy(desc(fileShares.createdAt));
    if (rows.length === 0) return [];

    const recipients = await this.db
      .select()
      .from(fileShareRecipients)
      .where(
        inArray(
          fileShareRecipients.shareId,
          rows.map((r) => r.id),
        ),
      )
      .orderBy(fileShareRecipients.createdAt);

    return rows.map((row) => ({
      id: row.id,
      projectId: row.projectId,
      projectHash: row.projectHash,
      projectName: row.projectName,
      paths: row.paths,
      audience: row.audience as ShareAudience,
      publicAccess: row.publicAccess as ShareAccess,
      recipients: recipients
        .filter((r) => r.shareId === row.id)
        .map((r) => ({ email: r.email, access: r.access as ShareAccess })),
      createdBy: row.createdById ? { id: row.createdById, name: row.createdByName ?? "" } : null,
      createdAt: row.createdAt,
      token: this.#decrypt(row.tokenEncrypted),
    }));
  }

  #decrypt(encoded: string | null): string | null {
    if (!encoded || !this.secretKey) return null;
    try {
      return decryptSecret(encoded, this.secretKey);
    } catch {
      return null;
    }
  }
}

/** Unique, trimmed, never a secret, never a path that climbs out. */
function cleanPaths(paths: readonly string[]): { paths: string[] } | { error: ShareError; message: string } {
  const out = [...new Set(paths.map((p) => p.trim().replace(/^\/+|\/+$/g, "")))].filter(Boolean);
  if (out.length === 0) return { error: "invalid", message: "pick at least one file to share" };
  if (out.length > SHARE_MAX_PATHS) return { error: "invalid", message: `at most ${SHARE_MAX_PATHS} files in one link` };
  for (const path of out) {
    if (path.split("/").some((part) => part === ".." || part === ".")) {
      return { error: "invalid", message: `${path} is not a file in the project` };
    }
    if (isSecretPath(path)) return { error: "forbidden", message: `${path} holds secrets and cannot be shared` };
  }
  return { paths: out };
}

function cleanRecipients(input: ShareInput): { list: ShareRecipient[] } | { error: ShareError; message: string } {
  if (input.audience !== "users") return { list: [] };
  const byEmail = new Map<string, ShareAccess>();
  for (const r of input.recipients) byEmail.set(normalizeEmail(r.email), r.access);
  if (byEmail.size === 0) return { error: "invalid", message: "add the email address of at least one person" };
  if (byEmail.size > SHARE_MAX_RECIPIENTS) {
    return { error: "invalid", message: `at most ${SHARE_MAX_RECIPIENTS} people on one link` };
  }
  return { list: [...byEmail].map(([email, access]) => ({ email, access })) };
}
