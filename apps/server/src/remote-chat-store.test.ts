import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { openDatabase, runMigrations, sshHosts, users, workspaces, type Database } from "@ucch/db";
import type { DomainEvent } from "@ucch/protocol";
import { DbRemoteChatStore, MAX_REMOTE_CHAT_EVENTS, MemoryRemoteChatStore, remoteChatTitle, type RemoteChatStore } from "./remote-chat-store.js";

describe("remoteChatTitle", () => {
  it("takes one trimmed line of at most 60 characters", () => {
    expect(remoteChatTitle("  why is nginx\n  down?  ")).toBe("why is nginx down?");
    expect(remoteChatTitle("x".repeat(80))).toHaveLength(60);
    expect(remoteChatTitle(" \n ")).toBe("Untitled");
  });
});

const message = (text: string): DomainEvent => ({ type: "user.message", threadId: randomUUID(), text });

let db: Database;
let alice: string;
let bob: string;
let workspace: string;
let host: string;

beforeAll(async () => {
  vi.stubEnv("DATABASE_DRIVER", "pglite");
  vi.stubEnv("MIGRATIONS_DIR", "");
  await runMigrations("memory://");
  db = await openDatabase("memory://");
  const [a] = await db.insert(users).values({ login: "alice" }).returning();
  const [b] = await db.insert(users).values({ login: "bob" }).returning();
  alice = a!.id;
  bob = b!.id;
  const [ws] = await db.insert(workspaces).values({ hash: "abc123abc123", slug: "w", name: "W", ownerUserId: alice }).returning();
  workspace = ws!.id;
  const [h] = await db
    .insert(sshHosts)
    .values({ workspaceId: workspace, name: "web", host: "203.0.113.1", port: 22, username: "root", authMethod: "password", secretEncrypted: "x" })
    .returning();
  host = h!.id;
}, 120_000);
afterAll(() => {
  vi.unstubAllEnvs();
});

for (const [name, make] of [
  ["database", () => new DbRemoteChatStore(db)],
  ["memory", () => new MemoryRemoteChatStore()],
] as const) {
  describe(`${name} store`, () => {
    const create = (store: RemoteChatStore, userId: string, id: string = randomUUID()) =>
      store.create({ id, userId, workspaceId: workspace, hostId: host, title: "t", provider: "native", model: null, effort: null });

    it("keeps a conversation for its author only", async () => {
      const store = make();
      const chat = await create(store, alice);
      expect(chat).toMatchObject({ title: "t", provider: "native", providerSessionId: null, contextReading: null });
      expect(await create(store, bob, chat!.id)).toBeNull();
      expect(await store.open(chat!.id, bob)).toBeNull();
      expect(await store.list(bob, host)).toEqual([]);
      expect((await store.list(alice, host)).map((c) => c.id)).toContain(chat!.id);
      expect(await store.delete(chat!.id, bob)).toBe(false);
      expect(await store.delete(chat!.id, alice)).toBe(true);
      expect(await store.open(chat!.id, alice)).toBeNull();
    });

    it("appends in order and keeps meta changes", async () => {
      const store = make();
      const chat = (await create(store, alice))!;
      await store.append(chat.id, [message("one"), message("two")]);
      await store.append(chat.id, [message("three")]);
      await store.updateMeta(chat.id, { providerSessionId: "s-1", contextReading: { tokens: 1200, limit: 200_000 }, effort: "high" });
      const opened = await store.open(chat.id, alice);
      expect(opened!.events.map((e) => (e as { text: string }).text)).toEqual(["one", "two", "three"]);
      expect(opened!.meta).toMatchObject({ providerSessionId: "s-1", contextReading: { tokens: 1200, limit: 200_000 }, effort: "high" });
    });

    it("lists newest first", async () => {
      const store = make();
      const first = (await create(store, alice))!;
      const second = (await create(store, alice))!;
      await new Promise((r) => setTimeout(r, 5));
      await store.append(first.id, [message("later")]);
      const ids = (await store.list(alice, host)).map((c) => c.id);
      expect(ids.indexOf(first.id)).toBeLessThan(ids.indexOf(second.id));
    });

    it(`trims the log to the newest ${MAX_REMOTE_CHAT_EVENTS}`, async () => {
      const store = make();
      const chat = (await create(store, alice))!;
      const batch = Array.from({ length: MAX_REMOTE_CHAT_EVENTS }, (_, i) => message(String(i)));
      await store.append(chat.id, batch);
      await store.append(chat.id, [message("last")]);
      const { events } = (await store.open(chat.id, alice))!;
      expect(events).toHaveLength(MAX_REMOTE_CHAT_EVENTS);
      expect((events[0] as { text: string }).text).toBe("1");
      expect((events.at(-1) as { text: string }).text).toBe("last");
    });
  });
}
