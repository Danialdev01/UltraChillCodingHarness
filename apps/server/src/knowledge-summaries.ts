import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { notes, resourceIndex, type Database } from "@ucch/db";
import type { Complete } from "@ucch/agent";

/** How long after the last change a description is written: a page being typed changes every second. */
const SETTLE_MS = 30_000;
/** How much of the text the model reads to describe it. */
const SAMPLE_CHARS = 6_000;
/** The longest description kept. */
export const SUMMARY_MAX = 160;

export const SUMMARY_PROMPT = `You write the one-line description of a document for an index that AI agents scan to decide which documents to open.
Reply with one plain sentence of at most 20 words that says what the document contains and what it is useful for: its subject, the period or names it covers, the kind of figures or decisions in it.
No preamble, no quotes, no Markdown, no "This document". Write in the document's language.`;

export interface SummaryModel {
  complete: Complete;
  model: string;
  /** A key that may be spent on this workspace's descriptions, or null for the first-sentence fallback. */
  apiKeyFor(workspaceId: string): Promise<string | null>;
}

export interface KnowledgeSummariesOptions {
  db: Database;
  model?: SummaryModel;
  /** A resource's cached text, by its index row. */
  resourceText(workspaceId: string, storeId: string, key: string): Promise<string | null>;
  /** A description changed: the agents' catalog is due to be built again. */
  onChanged?(workspaceId: string): void;
  onError?(error: unknown): void;
  settleMs?: number;
}

type Job = { kind: "note"; id: string; workspaceId: string } | { kind: "resource"; id: string; workspaceId: string };

/**
 * The one-line descriptions agents see in their catalog of a workspace's
 * knowledge, written in the background for notes and Resources files.
 *
 * A change is waited on until it settles, and nothing is written again for
 * text that has not changed (`summary_hash`). A cheap model writes the line
 * when a key is there; otherwise it is the text's first sentence. A line a
 * person typed (`summary_source = 'user'`) is never replaced.
 */
export class KnowledgeSummaries {
  readonly #options: KnowledgeSummariesOptions;
  readonly #timers = new Map<string, NodeJS.Timeout>();
  #chain: Promise<void> = Promise.resolve();

  constructor(options: KnowledgeSummariesOptions) {
    this.#options = options;
  }

  /** A page or a file changed: describe it once it has been still for a while. */
  schedule(job: Job): void {
    const id = `${job.kind}:${job.id}`;
    clearTimeout(this.#timers.get(id));
    const timer = setTimeout(() => {
      this.#timers.delete(id);
      this.#chain = this.#chain.then(() => this.run(job)).catch((error) => this.#options.onError?.(error));
    }, this.#options.settleMs ?? SETTLE_MS);
    timer.unref?.();
    this.#timers.set(id, timer);
  }

  /** Writes one description now. Exposed for tests and for the first catalog of a workspace. */
  async run(job: Job): Promise<void> {
    const { db } = this.#options;
    if (job.kind === "note") {
      const [row] = await db
        .select({ title: notes.title, text: notes.searchText, source: notes.summarySource, hash: notes.summaryHash })
        .from(notes)
        .where(eq(notes.id, job.id))
        .limit(1);
      if (!row || row.source === "user") return;
      const hash = digest(`${row.title}\n${row.text.slice(0, SAMPLE_CHARS)}`);
      if (hash === row.hash) return;
      const line = row.text.trim() ? await this.#describe(job.workspaceId, row.title, row.text) : null;
      await db
        .update(notes)
        .set({ summary: line?.text ?? null, summarySource: line?.source ?? null, summaryHash: hash })
        .where(eq(notes.id, job.id));
    } else {
      const [row] = await db
        .select({
          storeId: resourceIndex.storeId,
          key: resourceIndex.key,
          status: resourceIndex.status,
          source: resourceIndex.summarySource,
          hash: resourceIndex.summaryHash,
          version: resourceIndex.version,
        })
        .from(resourceIndex)
        .where(eq(resourceIndex.id, job.id))
        .limit(1);
      if (!row || row.source === "user" || row.status !== "ready") return;
      const text = (await this.#options.resourceText(job.workspaceId, row.storeId, row.key)) ?? "";
      const hash = digest(`${row.key}\n${text.slice(0, SAMPLE_CHARS)}`);
      if (hash === row.hash) return;
      const line = text.trim() ? await this.#describe(job.workspaceId, row.key, text) : null;
      await db
        .update(resourceIndex)
        .set({ summary: line?.text ?? null, summarySource: line?.source ?? null, summaryHash: hash })
        .where(eq(resourceIndex.id, job.id));
    }
    this.#options.onChanged?.(job.workspaceId);
  }

  async #describe(workspaceId: string, name: string, text: string): Promise<{ text: string; source: "model" | "heuristic" }> {
    const model = this.#options.model;
    const apiKey = model ? await model.apiKeyFor(workspaceId).catch(() => null) : null;
    if (model && apiKey) {
      try {
        const result = await model.complete(
          {
            apiKey,
            model: model.model,
            maxTokens: 200,
            effort: "off",
            messages: [
              { role: "system", content: SUMMARY_PROMPT },
              { role: "user", content: `Title or file: ${name}\n\n${text.slice(0, SAMPLE_CHARS)}` },
            ],
          },
          () => {},
        );
        const line = cleanLine(result.text);
        if (line) return { text: line, source: "model" };
      } catch (error) {
        this.#options.onError?.(error);
      }
    }
    return { text: firstSentence(text), source: "heuristic" };
  }
}

/** A model's reply as one line: no quotes, no Markdown, no label in front. */
export function cleanLine(reply: string): string {
  return reply
    .replace(/^\s*(description|summary)\s*:\s*/i, "")
    .replace(/[*_`#>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["'“”]+|["'“”]+$/g, "")
    .trim()
    .slice(0, SUMMARY_MAX);
}

/**
 * The text's first sentence, as a description when no model can be asked:
 * skipping page markers and headings-only lines, cut at a word.
 */
export function firstSentence(text: string): string {
  const lines = text
    .split("\n")
    .filter((l) => !/^\s*--- Page \d+/.test(l))
    .map((l) => l.replace(/^[#>*\-\s]+/, "").trim())
    .filter(Boolean);
  // A short first line without a full stop is a heading: it leads the sentence.
  const head = lines[0] && lines.length > 1 && lines[0].length <= 60 && !/[.!?]$/.test(lines[0]) ? lines.shift()! : ""
  const flat = lines.join(" ").replace(/\s+/g, " ").trim();
  const end = flat.search(/[.!?](\s|$)/);
  const sentence = end > 20 && end < SUMMARY_MAX ? flat.slice(0, end + 1) : flat;
  const line = head ? (sentence ? `${head}: ${sentence}` : head) : sentence;
  if (line.length <= SUMMARY_MAX) return line;
  const cut = line.slice(0, SUMMARY_MAX - 1);
  return `${cut.slice(0, cut.lastIndexOf(" ") > 40 ? cut.lastIndexOf(" ") : cut.length)}…`;
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}
