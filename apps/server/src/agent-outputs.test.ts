import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { asc, eq } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, projects, threads, toolOutputChunks, toolOutputs, turns, users, workspaces } from "@ucch/db";
import { AgentOutputs, CHUNK_BYTES, chunkOutput } from "./agent-outputs.js";

/**
 * Plan12 phase 1: hidden tool output, stored in pieces and searched in
 * Postgres. The chunking itself runs everywhere; the store is opt-in, like
 * the other database tests: it needs `UCCH_TEST_DATABASE_URL`, a server
 * where it may create and drop a scratch database
 * (`postgres://user:pass@host:port/postgres`).
 */

const ADMIN_URL = process.env.UCCH_TEST_DATABASE_URL;
const MIGRATIONS = fileURLToPath(new URL("../../../packages/db/migrations", import.meta.url));

describe("chunkOutput", () => {
  it("cuts after newlines, and the pieces join back to the text", () => {
    const line = `${"x".repeat(99)}\n`;
    const text = line.repeat(500);
    const chunks = chunkOutput(text);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.map((c) => c.body).join("")).toBe(text);
    for (const chunk of chunks) {
      expect(Buffer.byteLength(chunk.body)).toBeLessThanOrEqual(CHUNK_BYTES);
      expect(chunk.body.endsWith("\n")).toBe(true);
    }
    // Each piece's first line is counted from the text before it.
    let line1 = 1;
    for (const chunk of chunks) {
      expect(chunk.firstLine).toBe(line1);
      line1 += chunk.body.split("\n").length - 1;
    }
  });

  it("cuts a line longer than a piece without splitting a character", () => {
    const text = `head\n${"é😀".repeat(10_000)}\ntail`;
    const chunks = chunkOutput(text, 1000);
    expect(chunks.map((c) => c.body).join("")).toBe(text);
    for (const chunk of chunks) {
      expect(Buffer.byteLength(chunk.body)).toBeLessThanOrEqual(1000);
      expect(chunk.body).not.toContain("�");
    }
    expect(chunks[0]!.firstLine).toBe(1);
    expect(chunks.filter((c) => c.firstLine === 2).length).toBeGreaterThan(10);
    expect(chunks.at(-1)!.body.endsWith("tail")).toBe(true);
  });
});

describe.skipIf(!ADMIN_URL)("hidden tool output in Postgres (plan12 phase 1)", () => {
  const name = `ucch_out_${randomBytes(4).toString("hex")}`;
  let admin: postgres.Sql;
  let db: ReturnType<typeof createDatabase>;
  let outputs: AgentOutputs;
  let projectId: string;

  async function newThread(): Promise<string> {
    const [thread] = await db.insert(threads).values({ projectId, hash: randomBytes(6).toString("hex") }).returning();
    return thread!.id;
  }

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`create database ${name}`);
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${name}`;
    const migrator = postgres(url.toString(), { max: 1, onnotice: () => {} });
    await migrate(drizzle(migrator), { migrationsFolder: MIGRATIONS });
    await migrator.end();
    db = createDatabase(url.toString(), { max: 4 });
    outputs = new AgentOutputs({ db });

    const [user] = await db.insert(users).values({ login: "out" }).returning();
    const [ws] = await db.insert(workspaces).values({ ownerUserId: user!.id, name: "W", slug: "w", hash: "outws0000001" }).returning();
    const [project] = await db.insert(projects).values({ hash: "outpr0000001", workspaceId: ws!.id, userId: user!.id, name: "p" }).returning();
    projectId = project!.id;
  }, 120_000);

  afterAll(async () => {
    await (db as unknown as { $client?: postgres.Sql })?.$client?.end();
    // Not `with (force)`: it must also end an autovacuum worker, which only
    // a superuser may. A plain drop asks that worker to leave by itself.
    await admin?.unsafe(`drop database if exists ${name}`);
    await admin?.end();
  });

  const ctx = (threadId: string) => ({ threadId, turnId: null, toolUseId: "t", signal: new AbortController().signal });

  it("stores a 3 MB single line in pieces under the tsvector limit, and reads and finds inside it", async () => {
    const threadId = await newThread();
    const words = Array.from({ length: 500_000 }, (_, i) => `w${i}`).join(" ");
    const text = `${words.slice(0, 3_000_000)} needle_in_haystack`;
    const stored = await outputs.store({ threadId, turnId: null, tool: "bash", title: "cat bundle.js", text });
    expect(stored.lines).toBe(1);
    expect(stored.bytes).toBe(Buffer.byteLength(text));
    const chunks = await db.select().from(toolOutputChunks).where(eq(toolOutputChunks.outputId, stored.id)).orderBy(asc(toolOutputChunks.ord));
    expect(chunks.length).toBeGreaterThan(180);
    expect(chunks.every((c) => c.firstLine === 1 && Buffer.byteLength(c.body) <= CHUNK_BYTES)).toBe(true);
    expect(chunks.map((c) => c.body).join("")).toBe(text);

    const found = await outputs.call("output_search", { query: "needle_in_haystack", output_id: stored.id, limit: null }, ctx(threadId));
    expect(found.isError).toBe(false);
    expect(found.content).toContain(stored.id);
    expect(found.content).toContain("needle");

    const read = await outputs.call("output_read", { output_id: stored.id, from_line: null, lines: null, grep: null }, ctx(threadId));
    expect(read.isError).toBe(false);
    expect(Buffer.byteLength(read.content)).toBeLessThan(17 * 1024);
    expect(read.content).toContain("line 1 continues");
    expect(read.content).toContain("(end of output)");
  }, 30_000);

  it("ranks an error line in the middle third of a 40 KB test log first, with its line number", async () => {
    const threadId = await newThread();
    const lines: string[] = [];
    for (let i = 1; i <= 800; i++) lines.push(`ok ${i} - renders component ${i % 37} without crashing (${i}ms)`);
    lines[449] = "FAIL src/router.test.ts > navigates: TypeError: Cannot read properties of undefined (reading 'push')";
    const text = lines.join("\n");
    expect(Buffer.byteLength(text)).toBeGreaterThan(40_000);
    const stored = await outputs.store({ threadId, turnId: null, tool: "bash", title: "pnpm test", text });
    // Another output of the thread, which mentions the words only loosely.
    await outputs.store({ threadId, turnId: null, tool: "bash", title: "ls", text: "properties.json\nundefined.txt\n".repeat(10) });

    const result = await outputs.call("output_search", { query: "TypeError Cannot read properties", output_id: null, limit: 3 }, ctx(threadId));
    expect(result.isError).toBe(false);
    const first = result.content.split("\n\n")[1]!;
    expect(first).toContain(stored.id);
    expect(first).toContain("pnpm test");
    expect(first).toMatch(/line 450\b/);
    expect(first).toContain("«TypeError»");
    expect(Buffer.byteLength(result.content)).toBeLessThanOrEqual(8 * 1024);

    const read = await outputs.call("output_read", { output_id: stored.id, from_line: 440, lines: 20, grep: "TypeError" }, ctx(threadId));
    expect(read.content).toContain("450:FAIL src/router.test.ts");
    expect(read.content).toContain("448-ok 448");
    expect(read.content).toContain("452-ok 452");
    expect(read.content).not.toContain("453-");
    expect(read.content).toContain("from_line=460");

    const plain = await outputs.call("output_read", { output_id: stored.id, from_line: 799, lines: 10, grep: null }, ctx(threadId));
    expect(plain.content).toContain("799\tok 799");
    expect(plain.content).toContain("800\tok 800");
    expect(plain.content).toContain("(end of output)");

    const bad = await outputs.call("output_read", { output_id: stored.id, from_line: 1, lines: 5, grep: "([" }, ctx(threadId));
    expect(bad.isError).toBe(true);
    expect(bad.content).toContain("not a valid regular expression");
  });

  it("finds an identifier inside a path by trigrams, where words miss it", async () => {
    const threadId = await newThread();
    const text = [
      "Type error in apps/web/src/hooks/useTransitionRouter.ts:12:5",
      "  Argument of type 'string' is not assignable to parameter of type 'Route'.",
      ...Array.from({ length: 200 }, (_, i) => `  at module${i} (node_modules/thing/index.js:${i}:1)`),
    ].join("\n");
    const stored = await outputs.store({ threadId, turnId: null, tool: "bash", title: "pnpm typecheck", text });
    const result = await outputs.call("output_search", { query: "useTransitionRouter", output_id: null, limit: null }, ctx(threadId));
    expect(result.isError).toBe(false);
    expect(result.content).toContain(stored.id);
    expect(result.content).toContain("useTransitionRouter.ts:12:5");
    expect(result.content).toMatch(/line 1\b|lines 1–/);
  });

  it("strips terminal escapes and masks credentials before storing", async () => {
    const threadId = await newThread();
    const text = `\u001b[31mred\u001b[0m line\nOPENROUTER_API_KEY=sk-or-abcdefghijklmnop\n${"pad\n".repeat(10)}`;
    const stored = await outputs.store({ threadId, turnId: null, tool: "bash", title: "env TOKEN=abc123", text });
    const [row] = await db.select().from(toolOutputs).where(eq(toolOutputs.id, stored.id));
    expect(row!.title).not.toContain("abc123");
    const read = await outputs.call("output_read", { output_id: stored.id, from_line: 1, lines: 3, grep: null }, ctx(threadId));
    expect(read.content).toContain("1\tred line");
    expect(read.content).not.toContain("sk-or-abcdefghijklmnop");
    expect(read.content).toContain("<redacted>");
  });

  it("reads another thread's handle as not found", async () => {
    const mine = await newThread();
    const theirs = await newThread();
    const stored = await outputs.store({ threadId: theirs, turnId: null, tool: "bash", title: "secret", text: "private build log\n".repeat(20) });
    const read = await outputs.call("output_read", { output_id: stored.id, from_line: null, lines: null, grep: null }, ctx(mine));
    expect(read).toEqual({ content: `No hidden output ${stored.id} in this session.`, isError: true });
    const search = await outputs.call("output_search", { query: "private", output_id: stored.id, limit: null }, ctx(mine));
    expect(search.isError).toBe(true);
    expect(search.content).toContain("No hidden output");
    // Without a handle, the other thread's text is simply not there.
    const all = await outputs.call("output_search", { query: "private build log", output_id: null, limit: null }, ctx(mine));
    expect(all.isError).toBe(false);
    expect(all.content).toContain("No matches");
  });

  it("evicts a thread's oldest outputs first once over its cap", async () => {
    const small = new AgentOutputs({ db, threadMaxBytes: 25_000 });
    const threadId = await newThread();
    const other = await newThread();
    const kept = await small.store({ threadId: other, turnId: null, tool: "bash", title: "other", text: "z\n".repeat(5_000) });
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      ids.push((await small.store({ threadId, turnId: null, tool: "bash", title: `run ${i}`, text: `${i}\n`.repeat(5_000) })).id);
    }
    const left = await db.select({ id: toolOutputs.id }).from(toolOutputs).where(eq(toolOutputs.threadId, threadId));
    // 10 KB each, 25 KB allowed: the two newest stay.
    expect(left.map((r) => r.id).sort()).toEqual([ids[2]!, ids[3]!].sort());
    const gone = await db.select().from(toolOutputChunks).where(eq(toolOutputChunks.outputId, ids[0]!));
    expect(gone).toEqual([]);
    // Another thread's outputs do not count against this one.
    expect(await db.select().from(toolOutputs).where(eq(toolOutputs.id, kept.id))).toHaveLength(1);
  });

  it("caps what one output stores and says so", async () => {
    const capped = new AgentOutputs({ db, maxStoredBytes: 20_000 });
    const threadId = await newThread();
    const text = "abcdefghi\n".repeat(5_000);
    const stored = await capped.store({ threadId, turnId: null, tool: "bash", title: "big", text });
    expect(stored.bytes).toBe(50_000);
    const [row] = await db.select().from(toolOutputs).where(eq(toolOutputs.id, stored.id));
    expect(row!.truncated).toBe(true);
    expect(row!.storedBytes).toBeLessThanOrEqual(20_000);
    const read = await capped.call("output_read", { output_id: stored.id, from_line: 1999, lines: null, grep: null }, ctx(threadId));
    expect(read.content).toContain("Only the first");
  });

  it("deletes a thread's outputs with the thread", async () => {
    const threadId = await newThread();
    const stored = await outputs.store({ threadId, turnId: null, tool: "bash", title: "x", text: "line\n".repeat(100) });
    await db.delete(threads).where(eq(threads.id, threadId));
    expect(await db.select().from(toolOutputs).where(eq(toolOutputs.id, stored.id))).toEqual([]);
    expect(await db.select().from(toolOutputChunks).where(eq(toolOutputChunks.outputId, stored.id))).toEqual([]);
  });

  it("counts captured outputs on the thread's own turn only", async () => {
    const threadId = await newThread();
    const other = await newThread();
    const [turn] = await db.insert(turns).values({ threadId, seq: 1 }).returning();
    const [foreign] = await db.insert(turns).values({ threadId: other, seq: 1 }).returning();
    await outputs.store({ threadId, turnId: turn!.id, tool: "bash", title: "a", text: "a\n".repeat(6_000) });
    await outputs.store({ threadId, turnId: turn!.id, tool: "bash", title: "b", text: "b\n".repeat(5_000), rawBytes: 30_000 });
    const named = await outputs.store({ threadId, turnId: foreign!.id, tool: "bash", title: "c", text: "c\n".repeat(5_000) });
    const [row] = await db.select().from(turns).where(eq(turns.id, turn!.id));
    expect(row!.capturedOutputs).toBe(2);
    expect(row!.capturedBytes).toBe(12_000 + 30_000);
    const [untouched] = await db.select().from(turns).where(eq(turns.id, foreign!.id));
    expect(untouched!.capturedOutputs).toBe(0);
    const [stored] = await db.select().from(toolOutputs).where(eq(toolOutputs.id, named.id));
    expect(stored!.turnId).toBeNull();
  });

  it("answers bad arguments and unknown tools with errors, not throws", async () => {
    const threadId = await newThread();
    expect((await outputs.call("output_search", { query: "  " }, ctx(threadId))).isError).toBe(true);
    expect((await outputs.call("output_read", { output_id: null }, ctx(threadId))).isError).toBe(true);
    expect((await outputs.call("output_read", { output_id: "out_aaaaaaaaaa", lines: "ten" }, ctx(threadId))).isError).toBe(true);
    expect((await outputs.call("output_nope", {}, ctx(threadId))).isError).toBe(true);
  });
});
