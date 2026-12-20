import { and, desc, eq, lt, sql, type SQL } from "drizzle-orm";
import { toolOutputChunks, toolOutputs, turns, type Database } from "@ucch/db";
import { lineCount, newOutputHandle, OUTPUT_MAX_STORED_BYTES, OUTPUT_THREAD_MAX_BYTES } from "@ucch/protocol";
import type { OutputStore, ToolResult } from "@ucch/agent";
import { maskSecrets } from "./log-redact.js";
import { plainOutput } from "./terminal-executor.js";

/**
 * The most one stored piece holds. Postgres caps a `tsvector` at 1 MB with
 * positions under 16,384, and `ts_headline` re-parses the whole text it is
 * given, so search works on small pieces, never on a whole output.
 */
export const CHUNK_BYTES = 16 * 1024;
/** Candidates each search method contributes before they are merged. */
const SEARCH_POOL = 20;
const SEARCH_DEFAULT = 5;
const SEARCH_MAX = 10;
/** Reciprocal rank fusion's constant: the usual 60, so no single list dominates. */
const RRF_K = 60;
const SNIPPET_BYTES = 800;
const REPLY_BYTES = 8 * 1024;
const READ_DEFAULT_LINES = 200;
const READ_MAX_LINES = 400;
const READ_BYTES = 16 * 1024;
const GREP_CONTEXT = 2;
/** The most text a read pulls to reach its lines: bounds a read inside a 5 MB single-line output. */
const READ_SCAN_BYTES = 2 * 1024 * 1024;
/** Chunks fetched per round trip while a read walks forward. */
const READ_PAGE = 8;
const STORE_ATTEMPTS = 4;
const TITLE_MAX = 500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HANDLE = /^out_[a-z2-7]{10}$/;
/** One token of word characters and path punctuation: a name, a path, a symbol -- what trigrams find and words do not. */
const IDENTIFIER = /^[\p{L}\p{N}_$.:/@#\\-]{3,200}$/u;

export interface AgentOutputsDeps {
  db: Database;
  /** The most one output keeps; tests shrink it. */
  maxStoredBytes?: number;
  /** The most one thread keeps before its oldest outputs go; tests shrink it. */
  threadMaxBytes?: number;
}

export interface StoreInput {
  threadId: string;
  turnId: string | null;
  tool: string;
  title: string;
  text: string;
  /**
   * The output's size before the sender cut it, when it did: the bridge
   * sends at most what is stored, but the turn's counters and the reply
   * should still say how much the tool produced.
   */
  rawBytes?: number;
  /** The command's exit code, when the harness ran it itself (plan15 L5b). */
  exitCode?: number;
}

export interface OutputChunk {
  /** The 1-based line the piece's first character belongs to. */
  firstLine: number;
  body: string;
}

type Args = Record<string, unknown>;

class Refusal extends Error {}

const bytesOf = (text: string) => Buffer.byteLength(text, "utf8");

/** The longest prefix of `buf` from `start` within `max` bytes that does not end inside a UTF-8 sequence. */
function utf8Cut(buf: Buffer, start: number, max: number): number {
  let cut = Math.min(buf.length, start + max);
  if (cut === buf.length) return cut;
  while (cut > start && (buf[cut]! & 0xc0) === 0x80) cut--;
  return cut;
}

/** `text` held to `max` bytes, cut on a character boundary. */
function clipBytes(text: string, max: number): { text: string; clipped: boolean } {
  if (text.length * 3 <= max || bytesOf(text) <= max) return { text, clipped: false };
  const buf = Buffer.from(text, "utf8");
  return { text: buf.toString("utf8", 0, utf8Cut(buf, 0, max)), clipped: true };
}

/**
 * An output in pieces of at most `max` bytes, cut after a newline so a line
 * stays whole and line numbers can be counted from each piece's
 * `firstLine`. A line longer than a piece (a minified bundle, a JSON blob)
 * is the exception: it is cut at a byte boundary that does not split a
 * UTF-8 sequence, and its continuation pieces keep the line's number.
 * Concatenated in order, the pieces are the text exactly.
 */
export function chunkOutput(text: string, max = CHUNK_BYTES): OutputChunk[] {
  const chunks: OutputChunk[] = [];
  let body = "";
  let bodyBytes = 0;
  let firstLine = 1;
  let line = 1;
  let start = 0;
  while (start < text.length) {
    const newline = text.indexOf("\n", start);
    const end = newline < 0 ? text.length : newline + 1;
    const piece = text.slice(start, end);
    const bytes = bytesOf(piece);
    start = end;
    if (bodyBytes + bytes <= max) {
      body += piece;
      bodyBytes += bytes;
    } else {
      if (body) chunks.push({ firstLine, body });
      firstLine = line;
      if (bytes <= max) {
        body = piece;
        bodyBytes = bytes;
      } else {
        const buf = Buffer.from(piece, "utf8");
        let at = 0;
        while (buf.length - at > max) {
          const cut = utf8Cut(buf, at, max);
          chunks.push({ firstLine: line, body: buf.toString("utf8", at, cut) });
          at = cut;
        }
        body = buf.toString("utf8", at);
        bodyBytes = buf.length - at;
      }
    }
    if (newline >= 0) line++;
  }
  if (body) chunks.push({ firstLine, body });
  return chunks;
}

/**
 * What is stored of an output: terminal escapes out (colours, cursor moves,
 * progress-bar rewrites, NULs Postgres text cannot hold) and anything that
 * looks like a credential masked. Masked line by line so a quoted value
 * spanning lines cannot take its newlines with it: line numbers here must
 * match the ones the model saw in the head and tail.
 */
function cleanOutput(text: string): string {
  return plainOutput(text).split("\n").map(maskSecrets).join("\n");
}

function isUniqueViolation(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code ?? (error as { cause?: { code?: string } } | null)?.cause?.code;
  return code === "23505";
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
/** A whole number from an argument, or null when absent; anything else is refused. */
function int(v: unknown, name: string): number | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Refusal(`${name} must be a number.`);
  return Math.floor(v);
}

const fmt = (n: number) => n.toLocaleString("en-US");
const range = (from: number, to: number) => (from === to ? `line ${fmt(from)}` : `lines ${fmt(from)}–${fmt(to)}`);

interface Hit {
  outputId: string;
  ord: number;
  /** Whether full-text search found it, so `ts_headline` has terms to mark. */
  fts: boolean;
  score: number;
}

/**
 * The server's half of the hidden-output tools (plan12): tool output too
 * large for the context is stored here whole, and the model gets it back
 * piece by piece through `output_search` and `output_read`.
 *
 * Every call is scoped to the calling thread, taken from the turn that
 * called -- never from an argument -- so another thread's handle is simply
 * "not found": it does not even confirm the handle exists.
 */
export class AgentOutputs implements OutputStore {
  readonly #maxStored: number;
  readonly #threadMax: number;

  constructor(private readonly deps: AgentOutputsDeps) {
    this.#maxStored = deps.maxStoredBytes ?? OUTPUT_MAX_STORED_BYTES;
    this.#threadMax = deps.threadMaxBytes ?? OUTPUT_THREAD_MAX_BYTES;
  }

  /**
   * Keeps one output and returns its handle. Throws on failure: the caller
   * fails open, giving the model the output as it would have without a store.
   */
  async store(input: StoreInput): Promise<{ id: string; bytes: number; lines: number }> {
    const db = this.deps.db;
    const textBytes = bytesOf(input.text);
    const bytes = Math.max(textBytes, Math.floor(input.rawBytes ?? 0));
    const lines = lineCount(input.text);
    // Cut before cleaning too, so a 100 MB log is not masked line by line
    // only to be thrown away; cleaning shrinks text, masking barely grows it.
    const capped = clipBytes(cleanOutput(clipBytes(input.text, this.#maxStored).text), this.#maxStored);
    const stored = capped.text;
    const storedBytes = bytesOf(stored);
    const truncated = bytes > storedBytes && (capped.clipped || textBytes > this.#maxStored || bytes > textBytes);
    const chunks = chunkOutput(stored);
    const tool = input.tool.slice(0, 100) || "tool";
    const title = maskSecrets(plainOutput(input.title)).replace(/\s+/g, " ").trim().slice(0, TITLE_MAX);

    for (let attempt = 1; ; attempt++) {
      const id = newOutputHandle();
      try {
        await db.transaction(async (tx) => {
          // Only a turn of this very thread is credited, and named: a stale
          // or foreign turn id would break the foreign key or count elsewhere.
          const turnId =
            input.turnId && UUID.test(input.turnId)
              ? ((
                  await tx
                    .select({ id: turns.id })
                    .from(turns)
                    .where(and(eq(turns.id, input.turnId), eq(turns.threadId, input.threadId)))
                    .limit(1)
                )[0]?.id ?? null)
              : null;
          await tx.insert(toolOutputs).values({ id, threadId: input.threadId, turnId, tool, title, bytes, lines, storedBytes, truncated, ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}) });
          for (let i = 0; i < chunks.length; i += 64) {
            await tx.insert(toolOutputChunks).values(
              chunks.slice(i, i + 64).map((chunk, j) => ({ outputId: id, ord: i + j, firstLine: chunk.firstLine, body: chunk.body })),
            );
          }
          if (turnId) {
            await tx
              .update(turns)
              .set({ capturedOutputs: sql`${turns.capturedOutputs} + 1`, capturedBytes: sql`${turns.capturedBytes} + ${bytes}` })
              .where(eq(turns.id, turnId));
          }
          // The thread's cap: keep the newest outputs that fit, this one
          // first whatever its size, and let everything older go.
          await tx.execute(sql`
            delete from tool_outputs where id in (
              select id from (
                select id, sum(stored_bytes) over (order by (id = ${id}) desc, created_at desc, id desc) as running
                from tool_outputs where thread_id = ${input.threadId}
              ) kept
              where running > ${this.#threadMax} and id <> ${id}
            )`);
        });
        return { id, bytes, lines };
      } catch (error) {
        // A handle clash (ten base32 characters: rare) rolls the whole insert back; draw again.
        if (attempt < STORE_ATTEMPTS && isUniqueViolation(error)) continue;
        throw error;
      }
    }
  }

  /** `output_search` and `output_read`, for the calling thread. Never throws: a failure is an error result. */
  async call(name: string, args: Args, context: { threadId: string }): Promise<ToolResult> {
    try {
      if (name === "output_search") return { content: await this.#search(context.threadId, args), isError: false };
      if (name === "output_read") return { content: await this.#read(context.threadId, args), isError: false };
      return { content: `Unknown output tool: ${name}`, isError: true };
    } catch (error) {
      if (error instanceof Refusal) return { content: error.message, isError: true };
      return { content: `The hidden-output store failed: ${error instanceof Error ? error.message : String(error)}`, isError: true };
    }
  }

  /**
   * What a handle cited as evidence stands for (plan15 L5b): this thread's
   * output, with the command and how it exited. Null for one that is not
   * this thread's, or never was.
   */
  async evidence(threadId: string, outputId: string): Promise<{ title: string; tool: string; exitCode: number | null } | null> {
    if (!HANDLE.test(outputId)) return null;
    const [row] = await this.deps.db
      .select({ title: toolOutputs.title, tool: toolOutputs.tool, exitCode: toolOutputs.exitCode })
      .from(toolOutputs)
      .where(and(eq(toolOutputs.id, outputId), eq(toolOutputs.threadId, threadId)))
      .limit(1);
    return row ?? null;
  }

  /** The output a handle names, if it is this thread's. */
  async #output(threadId: string, outputId: string) {
    const missing = new Refusal(`No hidden output ${outputId} in this session.`);
    if (!HANDLE.test(outputId)) throw missing;
    const [row] = await this.deps.db
      .select()
      .from(toolOutputs)
      .where(and(eq(toolOutputs.id, outputId), eq(toolOutputs.threadId, threadId)))
      .limit(1);
    if (!row) throw missing;
    return row;
  }

  // ---- search -------------------------------------------------------------

  async #search(threadId: string, args: Args): Promise<string> {
    const query = str(args.query)?.slice(0, 300);
    if (!query) throw new Refusal("query is empty: give words, a name or a path to look for.");
    const outputId = str(args.output_id);
    if (outputId) await this.#output(threadId, outputId);
    const limit = Math.min(SEARCH_MAX, Math.max(1, int(args.limit, "limit") ?? SEARCH_DEFAULT));
    const db = this.deps.db;
    const scope: SQL = outputId ? sql`and o.id = ${outputId}` : sql``;
    const from = sql`tool_output_chunks c join tool_outputs o on o.id = c.output_id`;
    type Row = { output_id: string; ord: number };

    // Words first: ranked by cover density, which rewards the terms appearing close together.
    const fts = await db.execute<Row>(sql`
      select c.output_id, c.ord from ${from}, websearch_to_tsquery('simple', ${query}) q
      where o.thread_id = ${threadId} ${scope} and c.tsv @@ q
      order by ts_rank_cd(c.tsv, q) desc, o.created_at desc, c.ord
      limit ${SEARCH_POOL}`);
    // A name or a path: the parser files `src/useThing.ts` as one path
    // token, so the word `useThing` misses it. Trigrams match it inside.
    const trigram = IDENTIFIER.test(query)
      ? await db.execute<Row>(sql`
          select c.output_id, c.ord from ${from}
          where o.thread_id = ${threadId} ${scope} and ${query} <% c.body
          order by word_similarity(${query}, c.body) desc, o.created_at desc, c.ord
          limit ${SEARCH_POOL}`)
      : [];
    // Nothing by words: a plain substring, for punctuation-heavy text the parser drops.
    const substring =
      fts.length === 0
        ? await db.execute<Row>(sql`
            select c.output_id, c.ord from ${from}
            where o.thread_id = ${threadId} ${scope} and c.body ilike ${`%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`}
            order by o.created_at desc, c.ord
            limit ${SEARCH_POOL}`)
        : [];

    const hits = new Map<string, Hit>();
    const lists: [readonly Row[], boolean][] = [
      [fts, true],
      [trigram, false],
      [substring, false],
    ];
    for (const [list, isFts] of lists) {
      list.forEach((row, rank) => {
        const key = `${row.output_id}/${row.ord}`;
        const hit = hits.get(key) ?? { outputId: row.output_id, ord: Number(row.ord), fts: false, score: 0 };
        hit.score += 1 / (RRF_K + rank + 1);
        hit.fts ||= isFts;
        hits.set(key, hit);
      });
    }
    const ranked = [...hits.values()].sort((a, b) => b.score - a.score);
    const where = outputId ? ` in ${outputId}` : "";
    if (ranked.length === 0) return `No matches for ${JSON.stringify(query)}${where} in this session's hidden output.`;
    const capped = lists.some(([list]) => list.length >= SEARCH_POOL);
    const top = ranked.slice(0, limit);

    // Only now the expensive part, on the few pieces shown.
    const rows = await db.execute<{
      output_id: string;
      ord: number;
      first_line: number;
      body: string;
      tool: string;
      title: string;
      headline: string | null;
    }>(sql`
      select c.output_id, c.ord, c.first_line, c.body, o.tool, o.title,
        case when c.tsv @@ q then ts_headline('simple', c.body, q, ${'StartSel=«, StopSel=», MaxFragments=2, MaxWords=30, MinWords=10, FragmentDelimiter=" … "'}) end as headline
      from ${from}, websearch_to_tsquery('simple', ${query}) q
      where o.thread_id = ${threadId}
        and (c.output_id, c.ord) in (${sql.join(
          top.map((hit) => sql`(${hit.outputId}::text, ${hit.ord}::int)`),
          sql`, `,
        )})`);
    const byKey = new Map(rows.map((row) => [`${row.output_id}/${row.ord}`, row]));

    const header = `Matches for ${JSON.stringify(query)}${where}:`;
    let reply = header;
    let shown = 0;
    for (const hit of top) {
      const row = byKey.get(`${hit.outputId}/${hit.ord}`);
      if (!row) continue;
      const snippet = snippetOf(row.body, Number(row.first_line), query, hit.fts ? row.headline : null);
      const label = [row.output_id, row.tool, row.title].filter(Boolean).join(" · ");
      const block = `\n\n${label} · ${range(snippet.from, snippet.to)}\n${snippet.text}`;
      // Room is kept for the closing "more:" line.
      if (bytesOf(reply) + bytesOf(block) > REPLY_BYTES - 200) break;
      reply += block;
      shown++;
    }
    const rest = ranked.length - shown;
    if (rest > 0 || capped) {
      reply +=
        `\n\nmore: ${rest > 0 ? fmt(rest) : "further"}${capped ? "+" : ""} matches not shown — ` +
        `${outputId ? "" : "pass output_id to search one output, "}raise limit (max ${SEARCH_MAX}), refine the query, or output_read(output_id, from_line).`;
    }
    return reply;
  }

  // ---- read ---------------------------------------------------------------

  async #read(threadId: string, args: Args): Promise<string> {
    const outputId = str(args.output_id);
    if (!outputId) throw new Refusal("output_id is required: the out_… handle from a hidden-output marker.");
    const output = await this.#output(threadId, outputId);
    const from = Math.max(1, int(args.from_line, "from_line") ?? 1);
    const count = Math.min(READ_MAX_LINES, Math.max(1, int(args.lines, "lines") ?? READ_DEFAULT_LINES));
    let grep: RegExp | null = null;
    const pattern = typeof args.grep === "string" && args.grep ? args.grep : null;
    if (pattern) {
      try {
        grep = new RegExp(pattern);
      } catch (error) {
        throw new Refusal(`grep is not a valid regular expression: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const db = this.deps.db;

    const [last] = await db
      .select({ firstLine: toolOutputChunks.firstLine, body: toolOutputChunks.body })
      .from(toolOutputChunks)
      .where(eq(toolOutputChunks.outputId, outputId))
      .orderBy(desc(toolOutputChunks.ord))
      .limit(1);
    const total = last ? last.firstLine + lineCount(last.body) - 1 : 0;
    const head = `${[output.id, output.tool, output.title].filter(Boolean).join(" · ")} · ${fmt(output.bytes)} bytes, ${fmt(total)} lines stored`;
    const storedNote = output.truncated ? `\nOnly the first ${fmt(output.storedBytes)} of ${fmt(output.bytes)} bytes were stored.` : "";
    if (from > total) throw new Refusal(`${output.id} has ${fmt(total)} lines; from_line ${fmt(from)} is past its end.`);
    const end = Math.min(total, from + count - 1);

    // Start at the piece holding line `from`'s first character: the last one
    // beginning on an earlier line (its tail may be that line's start), else the first.
    const [start] = await db
      .select({ ord: toolOutputChunks.ord })
      .from(toolOutputChunks)
      .where(and(eq(toolOutputChunks.outputId, outputId), lt(toolOutputChunks.firstLine, from)))
      .orderBy(desc(toolOutputChunks.ord))
      .limit(1);
    let ord = start?.ord ?? 0;
    let text = "";
    let base = 0;
    let scanEnd = end;
    walk: for (;;) {
      const page = await db
        .select({ ord: toolOutputChunks.ord, firstLine: toolOutputChunks.firstLine, body: toolOutputChunks.body })
        .from(toolOutputChunks)
        .where(and(eq(toolOutputChunks.outputId, outputId), sql`${toolOutputChunks.ord} >= ${ord}`))
        .orderBy(toolOutputChunks.ord)
        .limit(READ_PAGE);
      for (const chunk of page) {
        if (chunk.firstLine > end) break walk;
        if (!text) base = chunk.firstLine;
        text += chunk.body;
        if (text.length > READ_SCAN_BYTES) {
          // Lines this long cannot all be read; stop at the last one seen whole.
          scanEnd = Math.min(end, Math.max(from, chunk.firstLine - 1));
          break walk;
        }
      }
      if (page.length < READ_PAGE) break;
      ord = page[page.length - 1]!.ord + 1;
    }
    const all = text.split("\n");
    const lines: { n: number; text: string }[] = [];
    for (let i = 0; i < all.length; i++) {
      const n = base + i;
      if (n < from) continue;
      if (n > scanEnd) break;
      lines.push({ n, text: all[i]! });
    }

    let body = "";
    let next = scanEnd + 1;
    const add = (line: string, n: number): boolean => {
      if (bytesOf(body) + bytesOf(line) + 1 <= READ_BYTES) {
        body += `${line}\n`;
        return true;
      }
      if (!body) {
        // One line alone over the cap: its start, and the reader moves past it.
        const clipped = clipBytes(line, READ_BYTES - 120).text;
        body = `${clipped}\n… (line ${fmt(n)} continues for ${fmt(bytesOf(line) - bytesOf(clipped))} more bytes; output_search finds text inside it)\n`;
        next = n + 1;
        return false;
      }
      next = n;
      return false;
    };

    let shownTo = from;
    if (!grep) {
      for (const line of lines) {
        if (!add(`${line.n}\t${line.text}`, line.n)) break;
        shownTo = line.n;
      }
    } else {
      const keep = new Set<number>();
      const matched = new Set<number>();
      lines.forEach((line, i) => {
        if (!grep.test(line.text)) return;
        matched.add(i);
        for (let j = Math.max(0, i - GREP_CONTEXT); j <= Math.min(lines.length - 1, i + GREP_CONTEXT); j++) keep.add(j);
      });
      let previous = -2;
      for (const i of [...keep].sort((a, b) => a - b)) {
        const line = lines[i]!;
        if (previous >= 0 && i > previous + 1 && !add("--", line.n)) break;
        if (!add(`${line.n}${matched.has(i) ? ":" : "-"}${line.text}`, line.n)) break;
        previous = i;
        shownTo = line.n;
      }
      // Every line of the range was looked at, whether or not it is shown.
      if (next === scanEnd + 1) shownTo = scanEnd;
      if (matched.size === 0) body = `No line in ${range(from, scanEnd)} matches /${pattern}/.\n`;
    }

    const span = next > from ? `${range(from, Math.max(from, Math.min(shownTo, next - 1)))} of ${fmt(total)}` : `of ${fmt(total)}`;
    const footer = next <= total ? `next: output_read(output_id="${output.id}", from_line=${next})` : `(end of output)${storedNote}`;
    return `${head} · ${span}${grep ? ` · grep /${pattern}/` : ""}\n${body}${footer}`;
  }
}

/**
 * A hit's snippet and the lines it covers. With full-text terms,
 * `ts_headline`'s fragments, located back in the piece for their line
 * numbers; otherwise (trigram, substring) the lines around the query's
 * first occurrence, or around the line sharing most trigrams with it.
 */
function snippetOf(body: string, firstLine: number, query: string, headline: string | null): { text: string; from: number; to: number } {
  const lineAt = (index: number) => {
    let n = firstLine;
    for (let i = body.indexOf("\n"); i >= 0 && i < index; i = body.indexOf("\n", i + 1)) n++;
    return n;
  };
  if (headline && headline.includes("«")) {
    // A fragment is a run of words, so it starts and ends mid-line and
    // takes in neighbours of a short line. Only its lines that hold a
    // marked term are kept, numbered by finding the fragment in the piece.
    let from = Infinity;
    let to = -Infinity;
    const kept: string[] = [];
    for (const fragment of headline.split(" … ")) {
      const at = body.indexOf(fragment.replace(/[«»]/g, ""));
      let offset = 0;
      for (const line of fragment.split("\n")) {
        if (line.includes("«")) {
          kept.push(line.trim());
          if (at >= 0) {
            const n = lineAt(at + offset);
            from = Math.min(from, n);
            to = Math.max(to, n);
          }
        }
        offset += line.replace(/[«»]/g, "").length + 1;
      }
    }
    const text = clipBytes(kept.join("\n"), SNIPPET_BYTES);
    const clipped = text.clipped ? `${text.text}…` : text.text;
    if (Number.isFinite(from)) return { text: clipped, from, to };
    return { text: clipped, from: firstLine, to: lineAt(body.length - 1) };
  }

  let at = body.toLowerCase().indexOf(query.toLowerCase());
  if (at < 0) at = closestLine(body, query);
  // The line holding the match, with one line either side, held to the snippet budget around the match.
  const lineStart = body.lastIndexOf("\n", at - 1) + 1;
  const before = body.lastIndexOf("\n", Math.max(0, lineStart - 2)) + 1;
  const lineEnd = body.indexOf("\n", at);
  const afterEnd = lineEnd < 0 ? body.length : body.indexOf("\n", lineEnd + 1) < 0 ? body.length : body.indexOf("\n", lineEnd + 1);
  let start = lineStart > 0 ? before : lineStart;
  let stop = afterEnd;
  // A long line: a window around the match instead of whole lines.
  if (bytesOf(body.slice(start, stop)) > SNIPPET_BYTES) {
    start = Math.max(lineStart, at - 300);
    stop = Math.min(lineEnd < 0 ? body.length : lineEnd, at + 480);
  }
  const text = clipBytes(body.slice(start, stop).replace(/\n$/, ""), SNIPPET_BYTES);
  return { text: text.clipped ? `${text.text}…` : text.text, from: lineAt(start), to: lineAt(Math.max(start, stop - 1)) };
}

/** Where the line sharing most trigrams with the query starts: a fuzzy match's best guess. */
function closestLine(body: string, query: string): number {
  const grams = (s: string) => {
    const set = new Set<string>();
    const t = ` ${s.toLowerCase()} `;
    for (let i = 0; i + 3 <= t.length; i++) set.add(t.slice(i, i + 3));
    return set;
  };
  const wanted = grams(query);
  let best = 0;
  let bestScore = -1;
  let offset = 0;
  for (const line of body.split("\n")) {
    const have = grams(line.slice(0, 4096));
    let score = 0;
    for (const gram of wanted) if (have.has(gram)) score++;
    if (score > bestScore) {
      bestScore = score;
      best = offset;
    }
    offset += line.length + 1;
  }
  return best;
}
