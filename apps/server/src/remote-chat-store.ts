import { and, asc, desc, eq, lte, max, sql } from "drizzle-orm";
import { remoteChatEvents, remoteChats, type Database } from "@ucch/db";
import type { DomainEvent, ProviderId, ReasoningEffort, RemoteChatContextReading } from "@ucch/protocol";

/** Events one conversation keeps; past that, the oldest go. */
export const MAX_REMOTE_CHAT_EVENTS = 4000;
/** How long a title taken from the first message may be. */
const TITLE_CHARS = 60;

/** A stored conversation's own fields, without its log. */
export interface RemoteChatMeta {
  id: string;
  userId: string;
  workspaceId: string;
  hostId: string;
  title: string;
  provider: ProviderId | null;
  model: string | null;
  effort: ReasoningEffort | null;
  /** The CLI session a later turn resumes; null for the native loop or before the first CLI turn. */
  providerSessionId: string | null;
  contextReading: RemoteChatContextReading | null;
  createdAt: Date;
  updatedAt: Date;
}

export type RemoteChatMetaPatch = Partial<
  Pick<RemoteChatMeta, "title" | "provider" | "model" | "effort" | "providerSessionId" | "contextReading">
>;

export interface RemoteChatCreate {
  id: string;
  userId: string;
  workspaceId: string;
  hostId: string;
  title: string;
  provider: ProviderId | null;
  model: string | null;
  effort: ReasoningEffort | null;
}

/**
 * Where the Terminal section's conversations are kept. Every read and every
 * delete names the user: a conversation is its author's alone, and another
 * person's id answers as if it did not exist.
 */
export interface RemoteChatStore {
  /** A person's conversations on one host, newest first. */
  list(userId: string, hostId: string): Promise<RemoteChatMeta[]>;
  /** A conversation and its log, oldest first; null when it is not this person's. */
  open(chatId: string, userId: string): Promise<{ meta: RemoteChatMeta; events: DomainEvent[] } | null>;
  /** A conversation's fields alone; null when it is not this person's. */
  meta(chatId: string, userId: string): Promise<RemoteChatMeta | null>;
  /** Null when the id is already taken (by anyone). */
  create(input: RemoteChatCreate): Promise<RemoteChatMeta | null>;
  /** Appends in order, trimming the log to the newest `MAX_REMOTE_CHAT_EVENTS`. */
  append(chatId: string, events: readonly DomainEvent[]): Promise<void>;
  updateMeta(chatId: string, patch: RemoteChatMetaPatch): Promise<void>;
  /** False when there was no such conversation of this person's. */
  delete(chatId: string, userId: string): Promise<boolean>;
}

/** A conversation's title from its first message: one line, trimmed, at most 60 characters. */
export function remoteChatTitle(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (!line) return "Untitled";
  return line.length <= TITLE_CHARS ? line : line.slice(0, TITLE_CHARS).trimEnd();
}

type Row = typeof remoteChats.$inferSelect;

function toMeta(row: Row): RemoteChatMeta {
  return {
    id: row.id,
    userId: row.userId,
    workspaceId: row.workspaceId,
    hostId: row.hostId,
    title: row.title,
    provider: (row.provider as ProviderId | null) ?? null,
    model: row.model,
    effort: (row.effort as ReasoningEffort | null) ?? null,
    providerSessionId: row.providerSessionId,
    contextReading: row.contextReading ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** The store in Postgres (`remote_chats`, `remote_chat_events`). */
export class DbRemoteChatStore implements RemoteChatStore {
  constructor(private readonly db: Database) {}

  async list(userId: string, hostId: string): Promise<RemoteChatMeta[]> {
    const rows = await this.db
      .select()
      .from(remoteChats)
      .where(and(eq(remoteChats.userId, userId), eq(remoteChats.hostId, hostId)))
      .orderBy(desc(remoteChats.updatedAt));
    return rows.map(toMeta);
  }

  async meta(chatId: string, userId: string): Promise<RemoteChatMeta | null> {
    const [row] = await this.db
      .select()
      .from(remoteChats)
      .where(and(eq(remoteChats.id, chatId), eq(remoteChats.userId, userId)))
      .limit(1);
    return row ? toMeta(row) : null;
  }

  async open(chatId: string, userId: string): Promise<{ meta: RemoteChatMeta; events: DomainEvent[] } | null> {
    const meta = await this.meta(chatId, userId);
    if (!meta) return null;
    const rows = await this.db
      .select({ event: remoteChatEvents.event })
      .from(remoteChatEvents)
      .where(eq(remoteChatEvents.chatId, chatId))
      .orderBy(asc(remoteChatEvents.seq));
    return { meta, events: rows.map((row) => row.event as unknown as DomainEvent) };
  }

  async create(input: RemoteChatCreate): Promise<RemoteChatMeta | null> {
    const [row] = await this.db
      .insert(remoteChats)
      .values({
        id: input.id,
        userId: input.userId,
        workspaceId: input.workspaceId,
        hostId: input.hostId,
        title: input.title,
        provider: input.provider,
        model: input.model,
        effort: input.effort,
      })
      .onConflictDoNothing()
      .returning();
    return row ? toMeta(row) : null;
  }

  async append(chatId: string, events: readonly DomainEvent[]): Promise<void> {
    if (events.length === 0) return;
    await this.db.transaction(async (tx) => {
      // The chat's row is the lock: two appends to one conversation take turns.
      await tx.execute(sql`select 1 from ${remoteChats} where ${remoteChats.id} = ${chatId} for update`);
      const [last] = await tx
        .select({ seq: max(remoteChatEvents.seq) })
        .from(remoteChatEvents)
        .where(eq(remoteChatEvents.chatId, chatId));
      const start = (last?.seq ?? 0) + 1;
      await tx.insert(remoteChatEvents).values(
        events.map((event, i) => ({ chatId, seq: start + i, event: event as unknown as Record<string, unknown> })),
      );
      const newest = start + events.length - 1;
      if (newest > MAX_REMOTE_CHAT_EVENTS) {
        await tx
          .delete(remoteChatEvents)
          .where(and(eq(remoteChatEvents.chatId, chatId), lte(remoteChatEvents.seq, newest - MAX_REMOTE_CHAT_EVENTS)));
      }
      await tx.update(remoteChats).set({ updatedAt: new Date() }).where(eq(remoteChats.id, chatId));
    });
  }

  async updateMeta(chatId: string, patch: RemoteChatMetaPatch): Promise<void> {
    await this.db
      .update(remoteChats)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(remoteChats.id, chatId));
  }

  async delete(chatId: string, userId: string): Promise<boolean> {
    const removed = await this.db
      .delete(remoteChats)
      .where(and(eq(remoteChats.id, chatId), eq(remoteChats.userId, userId)))
      .returning({ id: remoteChats.id });
    return removed.length > 0;
  }
}

/** The store in memory: for tests, and the same rules as the database's. */
export class MemoryRemoteChatStore implements RemoteChatStore {
  readonly #chats = new Map<string, { meta: RemoteChatMeta; events: DomainEvent[]; nextSeq: number }>();

  async list(userId: string, hostId: string): Promise<RemoteChatMeta[]> {
    return [...this.#chats.values()]
      .map((chat) => chat.meta)
      .filter((meta) => meta.userId === userId && meta.hostId === hostId)
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
      .map((meta) => ({ ...meta }));
  }

  async meta(chatId: string, userId: string): Promise<RemoteChatMeta | null> {
    const chat = this.#chats.get(chatId);
    return chat && chat.meta.userId === userId ? { ...chat.meta } : null;
  }

  async open(chatId: string, userId: string): Promise<{ meta: RemoteChatMeta; events: DomainEvent[] } | null> {
    const chat = this.#chats.get(chatId);
    if (!chat || chat.meta.userId !== userId) return null;
    return { meta: { ...chat.meta }, events: [...chat.events] };
  }

  async create(input: RemoteChatCreate): Promise<RemoteChatMeta | null> {
    if (this.#chats.has(input.id)) return null;
    const now = new Date();
    const meta: RemoteChatMeta = { ...input, providerSessionId: null, contextReading: null, createdAt: now, updatedAt: now };
    this.#chats.set(input.id, { meta, events: [], nextSeq: 1 });
    return { ...meta };
  }

  async append(chatId: string, events: readonly DomainEvent[]): Promise<void> {
    const chat = this.#chats.get(chatId);
    if (!chat || events.length === 0) return;
    chat.events.push(...events);
    chat.nextSeq += events.length;
    if (chat.events.length > MAX_REMOTE_CHAT_EVENTS) chat.events.splice(0, chat.events.length - MAX_REMOTE_CHAT_EVENTS);
    chat.meta.updatedAt = new Date();
  }

  async updateMeta(chatId: string, patch: RemoteChatMetaPatch): Promise<void> {
    const chat = this.#chats.get(chatId);
    if (chat) chat.meta = { ...chat.meta, ...patch, updatedAt: new Date() };
  }

  async delete(chatId: string, userId: string): Promise<boolean> {
    const chat = this.#chats.get(chatId);
    if (!chat || chat.meta.userId !== userId) return false;
    this.#chats.delete(chatId);
    return true;
  }
}
