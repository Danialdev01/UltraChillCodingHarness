import { and, asc, desc, eq, ilike, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { noteLinks, noteTags, noteYdocs, notes, type Database, type Note, type Transaction } from "@ucch/db";
import {
  NOTE_TITLE_MAX,
  noteOutline,
  noteText,
  parseNoteQuery as parseQuery,
  snippetAround,
  type NoteDoc,
  type NoteQuery,
} from "@ucch/protocol";

/**
 * Whose tree a page is in: a project id (its Knowledge tab), or a workspace's
 * shared notes. A bare string is a project id, which is every caller that
 * predates workspace notes.
 */
export type NoteOwner = string | { workspaceId: string };

/** The condition that keeps a query inside one tree. */
export function ownedBy(owner: NoteOwner): SQL {
  return typeof owner === "string" ? eq(notes.projectId, owner) : eq(notes.workspaceId, owner.workspaceId);
}

/** The owner columns of a new row. */
function ownerValues(owner: NoteOwner): { projectId: string } | { workspaceId: string } {
  return typeof owner === "string" ? { projectId: owner } : { workspaceId: owner.workspaceId };
}

/** A page in the link graph: just enough to draw and open it. */
export interface NoteGraphNode {
  id: string;
  parentId: string | null;
  title: string;
  icon: string | null;
  tags: string[];
}

export interface NoteGraphEdge {
  source: string;
  target: string;
  kind: "wiki" | "page";
}

/** A page that links to another, for its backlinks panel. */
export interface NoteBacklink {
  id: string;
  title: string;
  icon: string | null;
  snippet: string;
}

/**
 * A note as the tree lists it: everything but the body, which can be large
 * and is fetched one page at a time.
 */
export interface NoteSummary {
  id: string;
  parentId: string | null;
  title: string;
  icon: string | null;
  cover: string | null;
  position: number;
  updatedAt: string;
  /** One line on what the page holds; null until written. */
  summary: string | null;
  summarySource: string | null;
}

/** A page a search found, with the text around the match when it was in the body. */
export interface NoteSearchHit {
  id: string;
  parentId: string | null;
  title: string;
  icon: string | null;
  snippet: string;
}

/** A note with its body, as the editor opens it. */
export interface NoteRecord extends NoteSummary {
  content: NoteDoc;
  createdAt: string;
}

export type NoteWriteOutcome =
  /** `before` is the title and text as they were, for the activity log. */
  | { note: NoteRecord; before: { title: string; text: string } }
  | { conflict: NoteRecord }
  | null;

/**
 * A project's notes: a tree of pages with one root.
 *
 * Every method takes the project id first and scopes its query by it, so a
 * note id from another project is simply not found -- the route resolves
 * the project through `findByHash` and the ownership check happens once,
 * there.
 */
export class NotesService {
  constructor(private readonly db: Database) {}

  /**
   * The project's root page, created on first sight.
   *
   * Insert-then-select rather than select-then-insert: the partial unique
   * index on `(project_id) where parent_id is null` makes the insert a no-op
   * when two tabs open the notes at once, and neither ends up with a second
   * root.
   */
  async ensureRoot(owner: NoteOwner, rootTitle: string): Promise<NoteSummary> {
    await this.db
      .insert(notes)
      .values({
        ...ownerValues(owner),
        parentId: null,
        title: rootTitle.slice(0, NOTE_TITLE_MAX),
        updatedAt: stamp(),
      })
      .onConflictDoNothing();
    const [row] = await this.db
      .select(summaryColumns)
      .from(notes)
      .where(and(ownedBy(owner), isNull(notes.parentId)))
      .limit(1);
    return summary(row!);
  }

  /** Every page in the project, parents before children within a level. */
  async list(owner: NoteOwner, db: Database | Transaction = this.db): Promise<NoteSummary[]> {
    const rows = await db
      .select(summaryColumns)
      .from(notes)
      .where(ownedBy(owner))
      .orderBy(asc(notes.parentId), asc(notes.position), asc(notes.createdAt));
    return rows.map(summary);
  }

  async get(owner: NoteOwner, noteId: string): Promise<NoteRecord | null> {
    const [row] = await this.db
      .select(recordColumns)
      .from(notes)
      .where(and(ownedBy(owner), eq(notes.id, noteId)))
      .limit(1);
    return row ? record(row) : null;
  }

  /**
   * A new page under `parentId`, at the end of its siblings or right after
   * `afterId`. Null when the parent is not in this project.
   */
  async create(
    owner: NoteOwner,
    input: { parentId: string; title?: string; afterId?: string; id?: string },
  ): Promise<NoteRecord | null> {
    return this.db.transaction(async (tx) => {
      const [parent] = await tx
        .select({ id: notes.id })
        .from(notes)
        .where(and(ownedBy(owner), eq(notes.id, input.parentId)))
        .limit(1);
      if (!parent) return null;

      const siblings = await tx
        .select(summaryColumns)
        .from(notes)
        .where(and(ownedBy(owner), eq(notes.parentId, input.parentId)))
        .orderBy(asc(notes.position), asc(notes.createdAt));

      const afterIndex = input.afterId ? siblings.findIndex((s) => s.id === input.afterId) : -1;
      const position = afterIndex === -1 ? siblings.length : afterIndex + 1;

      const [row] = await tx
        .insert(notes)
        .values({
          ...ownerValues(owner),
          ...(input.id ? { id: input.id } : {}),
          parentId: input.parentId,
          title: (input.title ?? "Untitled").slice(0, NOTE_TITLE_MAX) || "Untitled",
          position,
          updatedAt: stamp(),
        })
        .returning(recordColumns);

      // Make room when inserted in the middle: everything from the slot on
      // moves down one. Renumbering the whole level keeps positions dense.
      if (position < siblings.length) {
        const order = [...siblings.map((s) => s.id)];
        order.splice(position, 0, row!.id);
        await renumberRows(tx, order);
      }
      return record(row!);
    });
  }

  /**
   * Writes the fields given. With `ifUpdatedAt`, only if the note has not
   * changed since -- a stale tab then gets the current note back as a
   * conflict rather than overwriting what another one saved.
   */
  async update(
    owner: NoteOwner,
    noteId: string,
    patch: {
      title?: string;
      icon?: string | null;
      cover?: string | null;
      content?: NoteDoc;
      /** A person's line on the page; null hands it back to the summariser. */
      summary?: string | null;
      ifUpdatedAt?: string;
    },
  ): Promise<NoteWriteOutcome> {
    const set: Partial<typeof notes.$inferInsert> = { updatedAt: stamp() };
    if (patch.title !== undefined) set.title = patch.title.slice(0, NOTE_TITLE_MAX) || "Untitled";
    if (patch.icon !== undefined) set.icon = patch.icon;
    if (patch.cover !== undefined) set.cover = patch.cover;
    if (patch.summary !== undefined) {
      const line = patch.summary?.replace(/\s+/g, " ").trim().slice(0, NOTE_SUMMARY_MAX) || null;
      set.summary = line;
      set.summarySource = line ? "user" : null;
      set.summaryHash = null;
    }
    if (patch.content !== undefined) {
      set.content = patch.content;
      // Kept in step with the body on every write, so search reads a column.
      set.searchText = noteText(patch.content);
    }

    const conditions = [ownedBy(owner), eq(notes.id, noteId)];
    if (patch.ifUpdatedAt) conditions.push(eq(notes.updatedAt, new Date(patch.ifUpdatedAt)));

    const [before] = await this.db
      .select({ title: notes.title, text: notes.searchText })
      .from(notes)
      .where(and(ownedBy(owner), eq(notes.id, noteId)))
      .limit(1);
    const [row] = await this.db.update(notes).set(set).where(and(...conditions)).returning(recordColumns);
    if (row && patch.content !== undefined) {
      // Written past the collab service (it was down): its stored state no
      // longer matches, and is seeded again from this body when next opened.
      await this.db.delete(noteYdocs).where(eq(noteYdocs.noteId, noteId));
      await writeOutline(this.db, noteId, patch.content);
    }
    if (row && patch.title !== undefined && before && before.title !== row.title) {
      await resolveLinksTo(this.db, row);
    }
    if (row) return { note: record(row), before: before ?? { title: row.title, text: "" } };

    const current = await this.get(owner, noteId);
    return current ? { conflict: current } : null;
  }

  /**
   * Reparents and/or reorders a page.
   *
   * Refused for the root, and for a destination inside the page's own
   * subtree -- a page under itself is unreachable from the root, and the
   * cascade on delete would have nothing to hang it from.
   */
  async move(
    owner: NoteOwner,
    noteId: string,
    to: { parentId: string; position: number; ifParentId?: string },
  ): Promise<NoteSummary[] | "root" | "cycle" | "conflict" | null> {
    return this.db.transaction(async (tx) => {
      const rows = (
        await tx.select(summaryColumns).from(notes).where(ownedBy(owner))
      ).map(summary);
      const note = rows.find((n) => n.id === noteId);
      if (!note) return null;
      if (note.parentId === null) return "root";
      // Dragged from where this tab last saw it; somebody has since moved it
      // somewhere else, and dropping it here would undo that unseen.
      if (to.ifParentId && note.parentId !== to.ifParentId) return "conflict";
      if (!rows.some((n) => n.id === to.parentId)) return null;
      if (to.parentId === noteId || isDescendant(rows, noteId, to.parentId)) return "cycle";

      const siblings = rows
        .filter((n) => n.parentId === to.parentId && n.id !== noteId)
        .sort((a, b) => a.position - b.position)
        .map((n) => n.id);
      const order = renumber(siblings, noteId, to.position);

      await tx
        .update(notes)
        .set({ parentId: to.parentId })
        .where(and(ownedBy(owner), eq(notes.id, noteId)));
      await renumberRows(tx, order);

      // The old level keeps its order; only the gap closes, which the next
      // renumber there does. Positions need only be monotonic, not dense.
      return this.list(owner, tx);
    });
  }

  /**
   * Pages matching `query`, ranked: a title match first, then full-text rank
   * (title words weigh more than body words), then the most recently edited.
   * Every word is a prefix, so results arrive while a word is half typed.
   * Plain text is a query too: it is parsed as Obsidian's syntax.
   */
  async search(owner: NoteOwner, query: string | NoteQuery, limit = 20): Promise<NoteSearchHit[]> {
    const q = typeof query === "string" ? parseQuery(query) : query;
    const conditions: SQL[] = [ownedBy(owner)];
    const terms = [...q.words];
    const ts = prefixQuery(terms);
    // Title-only words: matched against the title's own lexemes.
    if (q.titleWords.length) {
      conditions.push(sql`to_tsvector('simple', ${notes.title}) @@ to_tsquery('simple', ${prefixTerms(q.titleWords)})`);
    }
    if (ts) {
      // A title substring still finds the page when a word is cut mid-way
      // in a way the lexer splits differently ("Q3-targets").
      conditions.push(or(sql`${notes.searchVector} @@ to_tsquery('simple', ${ts})`, ilike(notes.title, `%${escapeLike(q.words.join(" "))}%`))!);
    }
    for (const phrase of q.phrases) {
      const pattern = `%${escapeLike(phrase)}%`;
      conditions.push(or(ilike(notes.title, pattern), ilike(notes.searchText, pattern))!);
    }
    for (const word of q.exclude) {
      const pattern = `%${escapeLike(word)}%`;
      conditions.push(sql`not (${notes.title} ilike ${pattern} or ${notes.searchText} ilike ${pattern})`);
    }
    for (const tag of q.tags) {
      conditions.push(
        sql`exists (select 1 from ${noteTags} where ${noteTags.noteId} = ${notes.id} and (${noteTags.tag} = ${tag} or ${noteTags.tag} like ${`${escapeLike(tag)}/%`}))`,
      );
    }
    if (q.paths.length) {
      const all = await this.list(owner);
      const allowed = q.paths.map((path) => underPath(all, path)).reduce((a, b) => new Set([...a].filter((id) => b.has(id))));
      if (!allowed.size) return [];
      conditions.push(inArray(notes.id, [...allowed]));
    }
    if (conditions.length === 1) return [];

    const firstWord = q.phrases[0] ?? q.words[0] ?? q.titleWords[0] ?? "";
    const titleMatch = firstWord ? ilike(notes.title, `%${escapeLike(firstWord)}%`) : sql`false`;
    const rank = ts ? sql`ts_rank(${notes.searchVector}, to_tsquery('simple', ${ts}))` : sql`0`;
    const rows = await this.db
      .select({
        id: notes.id,
        parentId: notes.parentId,
        title: notes.title,
        icon: notes.icon,
        searchText: notes.searchText,
        inTitle: sql<boolean>`${titleMatch}`,
      })
      .from(notes)
      .where(and(...conditions))
      // Postgres refuses a constant in ORDER BY: only the ranks this query has.
      .orderBy(...[...(firstWord ? [desc(sql`${titleMatch}`)] : []), ...(ts ? [desc(rank)] : []), desc(notes.updatedAt)])
      .limit(limit);
    return rows.map((row) => ({
      id: row.id,
      parentId: row.parentId,
      title: row.title,
      icon: row.icon,
      snippet: snippetAround(row.searchText, row.inTitle && !q.words.slice(1).length ? "" : firstWord),
    }));
  }

  /** Every page and link in the tree, for the graph. */
  async graph(owner: NoteOwner): Promise<{ nodes: NoteGraphNode[]; edges: NoteGraphEdge[] }> {
    const rows = await this.db
      .select({ id: notes.id, parentId: notes.parentId, title: notes.title, icon: notes.icon })
      .from(notes)
      .where(ownedBy(owner));
    if (!rows.length) return { nodes: [], edges: [] };
    const ids = rows.map((r) => r.id);
    const [links, tags] = await Promise.all([
      this.db
        .select({ source: noteLinks.sourceId, target: noteLinks.targetId, kind: noteLinks.kind })
        .from(noteLinks)
        .where(inArray(noteLinks.sourceId, ids)),
      this.db.select().from(noteTags).where(inArray(noteTags.noteId, ids)),
    ]);
    const known = new Set(ids);
    const tagsOf = new Map<string, string[]>();
    for (const t of tags) tagsOf.set(t.noteId, [...(tagsOf.get(t.noteId) ?? []), t.tag]);
    const seen = new Set<string>();
    const edges: NoteGraphEdge[] = [];
    for (const link of links) {
      // A link to a page in another tree is drawn nowhere: it is not in this graph.
      if (!link.target || !known.has(link.target) || link.target === link.source) continue;
      const key = `${link.source}\0${link.target}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ source: link.source, target: link.target, kind: link.kind === "page" ? "page" : "wiki" });
    }
    return {
      nodes: rows.map((r) => ({ ...r, tags: (tagsOf.get(r.id) ?? []).sort() })),
      edges,
    };
  }

  /**
   * The pages that link to `noteId`, with the words around the link; and the
   * pages that mention its title without linking ("unlinked mentions").
   */
  async backlinks(
    owner: NoteOwner,
    noteId: string,
  ): Promise<{ linked: NoteBacklink[]; unlinked: NoteBacklink[] } | null> {
    const target = await this.get(owner, noteId);
    if (!target) return null;
    const linkedRows = await this.db
      .selectDistinct({ id: notes.id, title: notes.title, icon: notes.icon, searchText: notes.searchText })
      .from(noteLinks)
      .innerJoin(notes, eq(notes.id, noteLinks.sourceId))
      .where(and(ownedBy(owner), eq(noteLinks.targetId, noteId)))
      .limit(100);
    const linkedIds = new Set(linkedRows.map((r) => r.id));
    const title = target.title.trim();
    const unlinkedRows =
      title.length >= 3 && title !== "Untitled"
        ? await this.db
            .select({ id: notes.id, title: notes.title, icon: notes.icon, searchText: notes.searchText })
            .from(notes)
            .where(and(ownedBy(owner), ilike(notes.searchText, `%${escapeLike(title)}%`)))
            .orderBy(desc(notes.updatedAt))
            .limit(50)
        : [];
    const shape = (r: { id: string; title: string; icon: string | null; searchText: string }) => ({
      id: r.id,
      title: r.title,
      icon: r.icon,
      snippet: snippetAround(r.searchText, title),
    });
    return {
      linked: linkedRows.map(shape),
      unlinked: unlinkedRows.filter((r) => r.id !== noteId && !linkedIds.has(r.id)).map(shape),
    };
  }

  /** Every tag in the tree with how many pages carry it, most used first. */
  async tags(owner: NoteOwner): Promise<{ tag: string; count: number }[]> {
    const rows = await this.db
      .select({ tag: noteTags.tag, count: sql<number>`count(*)::int` })
      .from(noteTags)
      .innerJoin(notes, eq(notes.id, noteTags.noteId))
      .where(ownedBy(owner))
      .groupBy(noteTags.tag)
      .orderBy(desc(sql`count(*)`), asc(noteTags.tag));
    return rows;
  }

  /**
   * Deletes a page and, through the cascade, everything under it. Returns
   * where it was, so readers of it can be sent to its parent.
   */
  async remove(
    owner: NoteOwner,
    noteId: string,
  ): Promise<{ parentId: string; title: string } | false | "root"> {
    const [row] = await this.db
      .select({ parentId: notes.parentId, title: notes.title })
      .from(notes)
      .where(and(ownedBy(owner), eq(notes.id, noteId)))
      .limit(1);
    if (!row) return false;
    if (row.parentId === null) return "root";
    await this.db.delete(notes).where(and(ownedBy(owner), eq(notes.id, noteId)));
    return { parentId: row.parentId, title: row.title };
  }
}

/**
 * Whether `id` sits somewhere below `ancestorId` in the tree.
 *
 * Walks up from `id` rather than down from the ancestor: the path to the
 * root is short and there is exactly one of it. A cycle already in the
 * data -- which the checks here exist to prevent -- terminates on the
 * visited set instead of looping.
 */
export function isDescendant(
  rows: readonly { id: string; parentId: string | null }[],
  ancestorId: string,
  id: string,
): boolean {
  const parentOf = new Map(rows.map((r) => [r.id, r.parentId]));
  const seen = new Set<string>();
  let current = parentOf.get(id) ?? null;
  while (current !== null && !seen.has(current)) {
    if (current === ancestorId) return true;
    seen.add(current);
    current = parentOf.get(current) ?? null;
  }
  return false;
}

/**
 * The sibling order with `movedId` placed at `position`, clamped to the
 * ends. `siblings` is the level without the moved page.
 */
export function renumber(siblings: readonly string[], movedId: string, position: number): string[] {
  const order = siblings.filter((id) => id !== movedId);
  const at = Math.max(0, Math.min(Math.floor(position), order.length));
  order.splice(at, 0, movedId);
  return order;
}

/**
 * A search term as a LIKE pattern fragment: the wildcards a person types
 * are letters to find, not patterns to match.
 */
export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * Now, at millisecond precision.
 *
 * `updated_at` is compared for equality against an ISO string a client sends
 * back, and an ISO string carries milliseconds. Postgres's `now()` carries
 * microseconds, so a row stamped by the default would never match its own
 * timestamp on the way back in. Every write stamps the column from here.
 */
function stamp(): Date {
  return new Date();
}

const summaryColumns = {
  id: notes.id,
  parentId: notes.parentId,
  title: notes.title,
  icon: notes.icon,
  cover: notes.cover,
  position: notes.position,
  updatedAt: notes.updatedAt,
  summary: notes.summary,
  summarySource: notes.summarySource,
};

function summary(row: {
  id: string;
  parentId: string | null;
  title: string;
  icon: string | null;
  cover: string | null;
  position: number;
  updatedAt: Date;
  summary: string | null;
  summarySource: string | null;
}): NoteSummary {
  return {
    id: row.id,
    parentId: row.parentId,
    title: row.title,
    icon: row.icon,
    cover: row.cover,
    position: row.position,
    updatedAt: row.updatedAt.toISOString(),
    summary: row.summary,
    summarySource: row.summarySource,
  };
}

/** A page's columns as the editor opens it; never the search vector, which can be as large as the body. */
const recordColumns = {
  ...summaryColumns,
  content: notes.content,
  createdAt: notes.createdAt,
  projectId: notes.projectId,
  workspaceId: notes.workspaceId,
};

type RecordRow = Pick<Note, "content" | "createdAt" | "projectId" | "workspaceId"> & Parameters<typeof summary>[0];

function record(row: RecordRow): NoteRecord {
  return { ...summary(row), content: row.content, createdAt: row.createdAt.toISOString() };
}

/** Writes dense positions 0..n over one level, in the order given. */
async function renumberRows(
  tx: Transaction,
  order: readonly string[],
): Promise<void> {
  for (const [index, id] of order.entries()) {
    await tx.update(notes).set({ position: index }).where(eq(notes.id, id));
  }
}

/** The most a page's one-line description may be. */
export const NOTE_SUMMARY_MAX = 160;

/**
 * Rewrites a page's rows in `note_links` and `note_tags` from its body.
 * `[[links]]` written with a title only are resolved here to a page of that
 * title in the same tree, when there is one.
 */
export async function writeOutline(db: Database | Transaction, noteId: string, content: NoteDoc): Promise<void> {
  const { links, tags } = noteOutline(content);
  const unresolved = [...new Set(links.filter((l) => !l.targetId && l.targetTitle).map((l) => l.targetTitle.toLowerCase()))];
  const byTitle = new Map<string, string>();
  if (unresolved.length) {
    const [self] = await db
      .select({ projectId: notes.projectId, workspaceId: notes.workspaceId })
      .from(notes)
      .where(eq(notes.id, noteId))
      .limit(1);
    if (self) {
      const owner: NoteOwner = self.projectId ?? { workspaceId: self.workspaceId! };
      const rows = await db
        .select({ id: notes.id, title: notes.title })
        .from(notes)
        .where(and(ownedBy(owner), inArray(sql`lower(${notes.title})`, unresolved)))
        .orderBy(asc(notes.createdAt));
      for (const row of rows) if (!byTitle.has(row.title.toLowerCase())) byTitle.set(row.title.toLowerCase(), row.id);
    }
  }
  const linkRows = links.map((l) => ({
    sourceId: noteId,
    targetId: l.targetId ?? byTitle.get(l.targetTitle.toLowerCase()) ?? null,
    targetTitle: l.targetTitle,
    kind: l.kind,
  }));
  // A link to a page deleted since would fail the foreign key: drop it.
  const targetIds = [...new Set(linkRows.map((l) => l.targetId).filter((id): id is string => !!id))];
  const existing = targetIds.length
    ? new Set((await db.select({ id: notes.id }).from(notes).where(inArray(notes.id, targetIds))).map((r) => r.id))
    : new Set<string>();
  const valid = linkRows.map((l) => (l.targetId && !existing.has(l.targetId) ? { ...l, targetId: null } : l));
  await db.delete(noteLinks).where(eq(noteLinks.sourceId, noteId));
  await db.delete(noteTags).where(eq(noteTags.noteId, noteId));
  if (valid.length) await db.insert(noteLinks).values(valid);
  if (tags.length) await db.insert(noteTags).values(tags.map((tag) => ({ noteId, tag }))).onConflictDoNothing();
}

/** A page was named: `[[links]]` in its tree waiting for that title now point at it. */
async function resolveLinksTo(
  db: Database | Transaction,
  note: { id: string; title: string; projectId: string | null; workspaceId: string | null },
): Promise<void> {
  const owner: NoteOwner = note.projectId ?? { workspaceId: note.workspaceId! };
  await db
    .update(noteLinks)
    .set({ targetId: note.id })
    .where(
      and(
        isNull(noteLinks.targetId),
        eq(sql`lower(${noteLinks.targetTitle})`, note.title.toLowerCase()),
        inArray(noteLinks.sourceId, db.select({ id: notes.id }).from(notes).where(ownedBy(owner))),
      ),
    );
}

/** `revenue tar` as `revenue:* & tar:*`; null when there is no word to look for. */
function prefixQuery(words: readonly string[]): string | null {
  return words.length ? prefixTerms(words) : null;
}

function prefixTerms(words: readonly string[]): string {
  return words.map((w) => `${w.replace(/[^\p{L}\p{N}_]/gu, "")}:*`).filter((w) => w !== ":*").join(" & ");
}

/** Every page at or below a page whose title path (`Company/Finance`) ends with `path`, case-insensitively. */
export function underPath(all: readonly NoteSummary[], path: string): Set<string> {
  const byId = new Map(all.map((n) => [n.id, n]));
  const pathOf = (note: NoteSummary): string[] => {
    const titles: string[] = [];
    const seen = new Set<string>();
    let current: NoteSummary | undefined = note;
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      // The root is the tree itself, not a folder anyone names.
      if (current.parentId !== null) titles.unshift(current.title.toLowerCase());
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    return titles;
  };
  const wanted = path.split("/").filter(Boolean);
  const out = new Set<string>();
  for (const note of all) {
    const titles = pathOf(note);
    for (let i = 0; i + wanted.length <= titles.length; i++) {
      if (wanted.every((part, j) => titles[i + j] === part)) {
        out.add(note.id);
        break;
      }
    }
  }
  return out;
}
