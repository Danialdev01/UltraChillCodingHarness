import { createHash } from "node:crypto";
import { createReadStream as openLocal } from "node:fs";
import * as local from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { and, asc, eq, gt, inArray, lte, sql } from "drizzle-orm";
import { events as eventLog, turns, type Database, type Transaction } from "@ucch/db";
import { DELEGATION_MAX_EVENTS_BYTES, isTransient, type DomainEvent } from "@ucch/protocol";
import { createReadStream, createWriteStream, lstat, mkdir, readFile, readdir, writeFile } from "@ucch/workspace-fs/fs";
import type { DatedEvent, EventStore } from "../eventstore.js";
import { git } from "../nodes/repo-transfer.js";
import { digestOf, type Bundle } from "./git.js";
import { isCopied, mirrored } from "./mirror.js";

/**
 * What a session that changes sides takes along besides its commits (plan17
 * D8): its conversation, one event a line, and the files git ignores that a
 * person ticked, one after another behind a list of their names.
 *
 * Both are read from this server's own disk, written there by the other
 * side: nothing in them is trusted. An event passes the same list a mirror's
 * does, and a file may only be new, inside the session's folder, outside git's.
 */

/** Work that cannot be moved as it is; the message says what to do about it. */
export class CannotPackError extends Error {}

/** The session's screenshots and attachments, which the conversation shows: git ignores them, so they always go along. */
export const OWN_FILES = ".agent/session";
const PAGE = 500;
/** An event is far smaller; a longer line is not one. */
const LINE_MAX = 64 * 1024 * 1024;
const IMPORT_EVENTS = 400;
const IMPORT_BYTES = 4 * 1024 * 1024;
const FILES_MAX = 50_000;
const LIST_MAX = 32 * 1024 * 1024;

// -- The conversation --------------------------------------------------------------

/** The last event of a session that a move carries; -1 when it has none. */
export async function lastCarried(db: Database | Transaction, threadId: string): Promise<number> {
  const rows = await db.select({ seq: eventLog.seq, type: eventLog.type }).from(eventLog).where(eq(eventLog.threadId, threadId)).orderBy(sql`${eventLog.seq} desc`).limit(PAGE);
  const found = rows.find((row) => isCopied(row.type));
  if (found || rows.length < PAGE) return found?.seq ?? -1;
  // Hundreds of others after it: asked for by name.
  const types = await db.selectDistinct({ type: eventLog.type }).from(eventLog).where(eq(eventLog.threadId, threadId));
  const wanted = types.map((row) => row.type).filter(isCopied);
  if (!wanted.length) return -1;
  const [row] = await db.select({ seq: sql<number | null>`max(${eventLog.seq})` }).from(eventLog).where(and(eq(eventLog.threadId, threadId), inArray(eventLog.type, wanted)));
  return row?.seq ?? -1;
}

/** Writes the conversation up to and with `last` to a file here. Null when there is nothing to say. */
export async function packEvents(db: Database, threadId: string, last: number, file: string): Promise<Bundle | null> {
  await local.mkdir(dirname(file), { recursive: true });
  const out = await local.open(file, "w", 0o600);
  let bytes = 0;
  try {
    for (let cursor = -1; ; ) {
      const rows = await db
        .select({ seq: eventLog.seq, type: eventLog.type, createdAt: eventLog.createdAt, payload: eventLog.payload })
        .from(eventLog)
        .where(and(eq(eventLog.threadId, threadId), gt(eventLog.seq, cursor), lte(eventLog.seq, last)))
        .orderBy(asc(eventLog.seq))
        .limit(PAGE);
      const text = rows
        .filter((row) => isCopied(row.type) && !isTransient(row.type as DomainEvent["type"]))
        .map((row) => `${JSON.stringify({ at: row.createdAt.toISOString(), event: row.payload })}\n`)
        .join("");
      if (text) {
        const data = Buffer.from(text);
        bytes += data.length;
        if (bytes > DELEGATION_MAX_EVENTS_BYTES) throw new CannotPackError("Its conversation is over 1 GB, which is too long to move.");
        await out.writeFile(data);
      }
      if (rows.length < PAGE) break;
      cursor = rows.at(-1)!.seq;
    }
  } finally {
    await out.close();
  }
  return bytes ? digestOf(file) : null;
}

async function* linesOf(file: string): AsyncGenerator<string> {
  let parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of openLocal(file)) {
    let rest = chunk as Buffer;
    for (let end = rest.indexOf(10); end >= 0; end = rest.indexOf(10)) {
      yield Buffer.concat([...parts, rest.subarray(0, end)]).toString("utf8");
      parts = [];
      size = 0;
      rest = rest.subarray(end + 1);
    }
    if (rest.length) {
      parts.push(rest);
      size += rest.length;
      if (size > LINE_MAX) throw new Error("the conversation that arrived is damaged");
    }
  }
  if (size) throw new Error("the conversation that arrived is cut off");
}

/** The id a turn gets here when its own is taken: the same one each time it is asked for. */
export function turnIdHere(moveId: string, turnId: string): string {
  const hex = createHash("sha256").update(`${moveId}/${turnId}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Which of these turns must be called something else here: one that came back to where it once was is here already. */
async function renamed(db: Database, moveId: string, threadId: string, ids: readonly string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (!ids.length) return map;
  const here = new Map(ids.map((id) => [turnIdHere(moveId, id), id]));
  const rows = await db.select({ id: turns.id, threadId: turns.threadId }).from(turns).where(inArray(turns.id, [...ids, ...here.keys()]));
  for (const row of rows) {
    const original = here.get(row.id);
    if (original && row.threadId === threadId) map.set(original, row.id);
    else if (!original && row.threadId !== threadId) map.set(row.id, turnIdHere(moveId, row.id));
  }
  return map;
}

/** The turns' own rows, and nothing else: an old event must not start, count or announce anything here. */
async function projectArrived(tx: Transaction, batch: readonly DatedEvent[]): Promise<void> {
  for (const { event, at } of batch) {
    if (event.type === "turn.started") {
      await tx.insert(turns).values({
        id: event.turnId,
        threadId: event.threadId,
        seq: sql`(select coalesce(max(${turns.seq}) + 1, 0) from ${turns} where ${turns.threadId} = ${event.threadId})`,
        model: event.model ?? null,
      });
    } else if (event.type === "agent.turn_completed") {
      await tx.update(turns).set({ stopReason: event.stopReason, endedAt: at }).where(and(eq(turns.id, event.turnId), eq(turns.threadId, event.threadId)));
    } else if (event.type === "agent.turn_failed") {
      await tx.update(turns).set({ error: event.error, endedAt: at }).where(and(eq(turns.id, event.turnId), eq(turns.threadId, event.threadId)));
    }
  }
}

/**
 * Puts a conversation into a session here, with numbers of this log's own.
 * It goes in pieces, each stored with how far it got (`done`), so a restart
 * goes on where it stopped and nothing is there twice.
 */
export async function importEvents(input: {
  db: Database;
  store: EventStore;
  file: string;
  moveId: string;
  projectId: string;
  threadId: string;
  /** Lines taken before. */
  from: number;
  done(tx: Transaction, lines: number): Promise<void>;
  now?: number;
}): Promise<void> {
  const { db, store, moveId, projectId, threadId } = input;
  const now = input.now ?? Date.now();
  let line = 0;
  let bytes = 0;
  let batch: DatedEvent[] = [];
  const flush = async () => {
    if (line <= input.from) return;
    const turnOf = (event: DomainEvent) => ("turnId" in event && typeof event.turnId === "string" ? event.turnId : null);
    const ids = [...new Set(batch.flatMap(({ event }) => turnOf(event) ?? []))];
    const map = await renamed(db, moveId, threadId, ids);
    const dated = batch.map(({ event, at }) => {
      const other = map.get(turnOf(event) ?? "");
      return { at, event: other ? ({ ...event, turnId: other } as DomainEvent) : event };
    });
    await store.importEvents({ projectId, threadId }, dated, async (tx) => {
      await projectArrived(tx, dated);
      await input.done(tx, line);
    });
    batch = [];
    bytes = 0;
  };
  for await (const text of linesOf(input.file)) {
    line += 1;
    if (line <= input.from) continue;
    let raw: { at?: unknown; event?: unknown };
    try {
      raw = JSON.parse(text) as typeof raw;
    } catch {
      throw new Error("the conversation that arrived is damaged");
    }
    const event = mirrored(raw?.event, threadId);
    // One this version does not know is left out, as an older reader of its own log would.
    if (event && !isTransient(event.type)) {
      const at = typeof raw.at === "string" ? Date.parse(raw.at) : NaN;
      batch.push({ event, at: new Date(Number.isFinite(at) ? Math.min(at, now) : now) });
      bytes += text.length;
    }
    if (batch.length >= IMPORT_EVENTS || bytes >= IMPORT_BYTES) await flush();
  }
  await flush();
}

// -- The files git ignores -----------------------------------------------------------

interface PackedFile {
  path: string;
  size: number;
  mode: number;
}

/** A path of the session's folder: relative, no steps out of it, nothing of git's. */
export function safePath(path: unknown): path is string {
  if (typeof path !== "string" || !path || path.length > 4_096 || /[\\\0:]/.test(path)) return false;
  return path.split("/").every((part) => part !== "" && part !== "." && part !== ".." && !/^\.git[. ]*$|^git~\d/i.test(part) && !/[. ]$/.test(part));
}

async function under(tree: string, path: string, found: PackedFile[]): Promise<void> {
  const info = await lstat(join(tree, path));
  if (info.isSymbolicLink()) throw new CannotPackError(`“${path}” is a link, which cannot be copied. Leave it out.`);
  if (info.isDirectory()) {
    for (const name of (await readdir(join(tree, path))) as string[]) await under(tree, `${path}/${name}`, found);
    return;
  }
  if (!info.isFile()) throw new CannotPackError(`“${path}” is not an ordinary file. Leave it out.`);
  if (!safePath(path)) throw new CannotPackError(`“${path}” has a name that cannot be copied to every computer. Leave it out.`);
  found.push({ path, size: info.size, mode: info.mode & 0o100 ? 0o755 : 0o600 });
  if (found.length > FILES_MAX) throw new CannotPackError(`More than ${FILES_MAX.toLocaleString("en")} files were chosen. Leave out the largest folder.`);
}

/** Writes the chosen files to one here. Null when there are none. */
export async function packFiles(tree: string, names: readonly string[], file: string): Promise<Bundle | null> {
  const found: PackedFile[] = [];
  for (const name of names) await under(tree, name.replace(/\/$/, ""), found);
  if (await lstat(join(tree, OWN_FILES)).then((info) => info.isDirectory(), () => false)) await under(tree, OWN_FILES, found).catch((error: unknown) => {
    // Its own scratch is no reason to stay: a chosen file is.
    if (!(error instanceof CannotPackError)) throw error;
  });
  if (!found.length) return null;
  await local.mkdir(dirname(file), { recursive: true });
  const out = await local.open(file, "w", 0o600);
  try {
    await out.writeFile(`${JSON.stringify(found)}\n`);
    for (const { path, size } of found) {
      if (!size) continue;
      let sent = 0;
      for await (const chunk of createReadStream(join(tree, path), { end: size - 1 })) {
        await out.writeFile(chunk as Buffer);
        sent += (chunk as Buffer).length;
      }
      if (sent !== size) throw new CannotPackError(`“${path}” changed while it was read. Try again.`);
    }
  } finally {
    await out.close();
  }
  return digestOf(file);
}

/** Puts them into a folder just made. A name that is there already, or leads through a link, is refused. */
export async function unpackFiles(tree: string, file: string): Promise<number> {
  const chunks = openLocal(file)[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  let rest: Buffer = Buffer.alloc(0);
  const more = async () => {
    const next = await chunks.next();
    if (next.done) return false;
    rest = rest.length ? Buffer.concat([rest, next.value]) : next.value;
    return true;
  };
  try {
    let end: number;
    while ((end = rest.indexOf(10)) < 0) if (rest.length > LIST_MAX || !(await more())) throw new Error("the files that arrived are damaged");
    const list = JSON.parse(rest.subarray(0, end).toString("utf8")) as PackedFile[];
    rest = rest.subarray(end + 1);
    if (!Array.isArray(list) || list.length > FILES_MAX) throw new Error("the files that arrived are damaged");
    for (const f of list) if (!safePath(f?.path) || !Number.isSafeInteger(f.size) || f.size < 0) throw new Error("the files that arrived name a place outside the session's folder");
    const checked = new Set<string>([""]);
    for (const { path, size, mode } of list) {
      let folder = "";
      for (const part of path.split("/").slice(0, -1)) {
        folder = folder ? `${folder}/${part}` : part;
        if (checked.has(folder)) continue;
        const info = await lstat(join(tree, folder)).catch(() => null);
        // A link among the commits could lead anywhere.
        if (info && !info.isDirectory()) throw new Error(`“${path}” would be written through something that is not a folder`);
        if (!info) await mkdir(join(tree, folder));
        checked.add(folder);
      }
      if (await lstat(join(tree, path)).catch(() => null)) throw new Error(`“${path}” is in the session's commits already`);
      // Nothing else is in this folder yet, so what was looked at is what is written.
      await pipeline(async function* () {
        for (let left = size; left > 0; ) {
          if (!rest.length && !(await more())) throw new Error("the files that arrived are cut off");
          const part = rest.subarray(0, left);
          rest = rest.subarray(part.length);
          left -= part.length;
          yield part;
        }
      }, createWriteStream(join(tree, path), { mode: mode === 0o755 ? 0o755 : 0o600 }));
    }
    await stayIgnored(tree, list.map((f) => f.path));
    return list.length;
  } finally {
    await chunks.return?.();
  }
}

/** A file ignored by the other computer's own settings would be uncommitted work here, `.env` with it. */
async function stayIgnored(tree: string, paths: readonly string[]): Promise<void> {
  const listed = await git(tree, ["ls-files", "-z", "--others", "--exclude-standard"], { read: true });
  const loose = new Set(listed.split("\0"));
  const names = paths.filter((path) => loose.has(path));
  if (!names.length) return;
  const file = join(tree, ".git", "info", "exclude");
  const before = await readFile(file, "utf8").catch(() => "");
  await mkdir(dirname(file), { recursive: true });
  const line = (path: string) => `/${path.replace(/[*?[\]!#\\]/g, "\\$&")}`;
  await writeFile(file, `${before}${before && !before.endsWith("\n") ? "\n" : ""}${names.map(line).join("\n")}\n`);
}
