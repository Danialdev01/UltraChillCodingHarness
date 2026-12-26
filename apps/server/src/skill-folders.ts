import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "@ucch/workspace-fs/fs";
import { dirname, join } from "node:path";
import {
  MAX_SKILLS,
  SKILL_BODY_MAX,
  SKILL_DESCRIPTION_MAX,
  SKILL_FILES_MAX,
  SKILL_FILE_MAX,
  SKILL_NAME_PATTERN,
  SKILL_TOTAL_MAX,
  parseSkillMd,
} from "@ucch/protocol/plain";
import { SKILL_FILE_NAME, extraFiles, hashOf, hashSkill, type SkillFile, type SkillRecord, type SkillStore } from "./skills.js";

/**
 * Skills as folders. Each account has a hidden workspace (kind `skills`)
 * with one project holding a folder per skill: `<name>/SKILL.md` plus
 * reference files and scripts, built in an ordinary session chat there.
 *
 * The folder is the source of truth for content; the database holds the
 * synced copy that is audited and served, and the trigger word and usage
 * mode, which a folder never sets. Nothing is deleted because the project
 * itself is missing or unreadable, and nothing at all before the folders
 * have first been written out (`READY_MARKER`).
 */

/** In `.agent/`, which the sync ignores: the person's skills have been written out here. */
const READY_MARKER = join(".agent", "skills-ready");

export interface SkillProject {
  workspaceId: string;
  workspaceHash: string;
  projectId: string;
  projectHash: string;
}

/** The hidden workspace and project, which live outside this module. */
export interface SkillHome {
  find(userId: string): Promise<SkillProject | null>;
  /** Finds them, or creates them and waits for the project's folder. */
  ensure(userId: string): Promise<SkillProject>;
  /** Whose skills project this is; null for any other project. */
  ownerOf(projectId: string): Promise<string | null>;
  /** The most recent unsettled session's hash, or a new session's. */
  session(userId: string, project: SkillProject): Promise<string>;
}

export interface SkillFields {
  name: string;
  description: string;
  body: string;
}

export class SkillConflict extends Error {}

export interface SkillLibraryDeps {
  store: SkillStore;
  home: SkillHome;
  rootOf(projectId: string): string;
  /** A skill's content changed (its audit is now pending): audit it. */
  changed(userId: string, skillId: string): void;
  /** Anything about the person's skills changed: their pages refetch. */
  notify?(userId: string): void;
  onError(error: unknown): void;
  debounceMs?: number;
}

export function renderSkillMd(fields: SkillFields, source?: string | null): string {
  const description = fields.description.replace(/\s+/g, " ").trim();
  return `---\nname: ${fields.name}\ndescription: ${description}\n${source ? `source: ${source}\n` : ""}---\n\n${fields.body.trim()}\n`;
}

/** The `source:` line of a SKILL.md's frontmatter. */
export function sourceOf(skillMd: string): string | null {
  const front = /^---\n([\s\S]*?)\n---/.exec(skillMd.replace(/\r\n/g, "\n"))?.[1];
  return front ? (/^source:[ \t]*(\S.*)$/m.exec(front)?.[1]?.trim() ?? null) : null;
}

function missing(error: unknown): boolean {
  const code = (error as { code?: string }).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** `lstat`, or null when there is nothing there. Any other failure is thrown. */
async function entry(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

class Rejected extends Error {}

function decode(bytes: Buffer): { content: string; binary: boolean } {
  if (!bytes.includes(0)) {
    try {
      return { content: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes), binary: false };
    } catch {
      // Not UTF-8: kept as bytes.
    }
  }
  return { content: bytes.toString("base64"), binary: true };
}

export type FolderRead = { skill: SkillFields; files: SkillFile[] } | { rejected: string };

/**
 * One skill's folder, or why it is not taken. Null when it holds no
 * `SKILL.md`. Symlinks reject the folder (they could reach outside it); dot
 * files and folders are not part of a skill.
 */
export async function readSkillFolder(dir: string, name: string): Promise<FolderRead | null> {
  const files: SkillFile[] = [];
  let total = 0;
  let found = 0;
  const walk = async (path: string, relative: string, depth: number): Promise<void> => {
    if (depth > 8) throw new Rejected("folders are nested too deeply");
    for (const item of await readdir(path, { withFileTypes: true })) {
      if (item.name.startsWith(".")) continue;
      const child = join(path, item.name);
      const rel = relative ? `${relative}/${item.name}` : item.name;
      const stats = await lstat(child);
      if (stats.isSymbolicLink()) throw new Rejected(`${rel} is a symlink`);
      if (stats.isDirectory()) {
        await walk(child, rel, depth + 1);
        continue;
      }
      if (!stats.isFile()) throw new Rejected(`${rel} is not a regular file`);
      if (++found > SKILL_FILES_MAX) throw new Rejected(`more than ${SKILL_FILES_MAX} files`);
      if (stats.size > SKILL_FILE_MAX) throw new Rejected(`${rel} is over ${SKILL_FILE_MAX / 1024} KB`);
      total += Number(stats.size);
      if (total > SKILL_TOTAL_MAX) throw new Rejected(`over ${SKILL_TOTAL_MAX / 1024 / 1024} MB in all`);
      files.push({ path: rel, ...decode(await readFile(child)) });
    }
  };
  try {
    const top = await entry(join(dir, SKILL_FILE_NAME));
    if (!top) return null;
    await walk(dir, "", 0);
    const raw = files.find((f) => f.path === SKILL_FILE_NAME);
    if (!raw || raw.binary) throw new Rejected("SKILL.md is not a text file");
    const parsed = parseSkillMd(raw.content);
    if (!parsed.description) throw new Rejected("SKILL.md has no description");
    if (parsed.description.length > SKILL_DESCRIPTION_MAX) throw new Rejected(`the description is over ${SKILL_DESCRIPTION_MAX} characters`);
    if (!parsed.body) throw new Rejected("SKILL.md has no instructions");
    if (parsed.body.length > SKILL_BODY_MAX) throw new Rejected(`the instructions are over ${SKILL_BODY_MAX / 1024} KB`);
    files.sort((a, b) => (a.path < b.path ? -1 : 1));
    return { skill: { name, description: parsed.description, body: parsed.body }, files };
  } catch (error) {
    if (error instanceof Rejected) return { rejected: error.message };
    throw error;
  }
}

/** Refuses to write through a link someone left in the project. */
async function notLinked(path: string): Promise<void> {
  if ((await entry(path))?.isSymbolicLink()) throw new SkillConflict(`${path.split("/").pop()} is a symlink in the Skills project; remove it first.`);
}

/** Writes a skill's folder: `SKILL.md`, and the other files when the folder is new. */
async function writeFolder(root: string, fields: SkillFields, files: readonly SkillFile[], source: string | null): Promise<string> {
  const dir = join(root, fields.name);
  await notLinked(dir);
  const fresh = !(await entry(dir));
  await mkdir(dir, { recursive: true });
  const skillMd = renderSkillMd(fields, source);
  const target = join(dir, SKILL_FILE_NAME);
  await rm(target, { force: true });
  await writeFile(target, skillMd, { flag: "wx" });
  if (fresh) {
    for (const file of extraFiles(files)) {
      const path = join(dir, file.path);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, Buffer.from(file.content, file.binary ? "base64" : "utf8"), { flag: "wx" });
    }
  }
  return skillMd;
}

const withSkillMd = (files: readonly SkillFile[], skillMd: string): SkillFile[] =>
  [...extraFiles(files), { path: SKILL_FILE_NAME, content: skillMd, binary: false }].sort((a, b) => (a.path < b.path ? -1 : 1));

export class SkillLibrary {
  readonly #locks = new Map<string, Promise<unknown>>();
  readonly #owners = new Map<string, string | null>();
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly deps: SkillLibraryDeps) {}

  /** One change to a person's skills at a time: a sync never reads half an edit. */
  #locked<T>(userId: string, work: () => Promise<T>): Promise<T> {
    const next = (this.#locks.get(userId) ?? Promise.resolve()).then(work, work);
    const tail = next.catch(() => {});
    this.#locks.set(userId, tail);
    void tail.then(() => {
      if (this.#locks.get(userId) === tail) this.#locks.delete(userId);
    });
    return next;
  }

  /** The project's folder, when it is there to read and write. */
  async #root(userId: string): Promise<string | null> {
    const project = await this.deps.home.find(userId);
    if (!project) return null;
    const root = this.deps.rootOf(project.projectId);
    return (await entry(root))?.isDirectory() ? root : null;
  }

  /** The skills project, created on first use with the person's skills written into it. */
  ensure(userId: string): Promise<SkillProject> {
    return this.#locked(userId, async () => {
      const project = await this.deps.home.ensure(userId);
      await this.#sync(userId);
      return project;
    });
  }

  /** Where the web sends the person to build skills. */
  async chat(userId: string): Promise<{ workspaceHash: string; projectHash: string; sessionHash: string }> {
    const project = await this.ensure(userId);
    const sessionHash = await this.#locked(userId, () => this.deps.home.session(userId, project));
    return { workspaceHash: project.workspaceHash, projectHash: project.projectHash, sessionHash };
  }

  /** Something changed in a project: if it is a skills project, sync it shortly. */
  schedule(projectId: string): void {
    if (this.#owners.get(projectId) === null) return;
    clearTimeout(this.#timers.get(projectId));
    const timer = setTimeout(() => {
      this.#timers.delete(projectId);
      void (async () => {
        let owner = this.#owners.get(projectId);
        if (owner === undefined) {
          owner = await this.deps.home.ownerOf(projectId);
          this.#owners.set(projectId, owner);
        }
        if (owner) await this.sync(owner);
      })().catch(this.deps.onError);
    }, this.deps.debounceMs ?? 1_000);
    timer.unref?.();
    this.#timers.set(projectId, timer);
  }

  sync(userId: string): Promise<void> {
    return this.#locked(userId, () => this.#sync(userId));
  }

  async #sync(userId: string): Promise<void> {
    const root = await this.#root(userId);
    if (!root) return;
    const { store } = this.deps;
    const ready = Boolean(await entry(join(root, READY_MARKER)));
    // Listed before anything is changed: a folder that cannot be read ends
    // the sync here, with every skill where it was.
    const listing = await readdir(root, { withFileTypes: true });
    const records = new Map((await store.list(userId)).map((record) => [record.name, record]));
    let count = records.size;
    let changed = false;

    for (const item of listing) {
      if (!item.isDirectory() || !SKILL_NAME_PATTERN.test(item.name)) continue;
      try {
        const read = await readSkillFolder(join(root, item.name), item.name);
        if (!read) continue;
        // Not taken: the last version that was is kept.
        if ("rejected" in read) {
          this.deps.onError(new Error(`skill ${item.name} was not synced: ${read.rejected}`));
          continue;
        }
        const hash = hashSkill(read.skill, read.files);
        const record = records.get(item.name);
        if (!record) {
          if (count >= MAX_SKILLS) continue;
          const made = await store.insert(userId, { ...read.skill, contentHash: hash, auditStatus: "pending", findings: [] }, read.files);
          count++;
          changed = true;
          this.deps.changed(userId, made.id);
          continue;
        }
        const before = await store.files(record.id);
        if (hashOf(record, before) !== hash) {
          await store.update(
            record.id,
            { ...read.skill, contentHash: hash, auditStatus: "pending", findings: [], updatedAt: new Date() },
            { files: read.files },
          );
          changed = true;
          this.deps.changed(userId, record.id);
        } else if (!record.contentHash || JSON.stringify(before) !== JSON.stringify(read.files)) {
          await store.update(record.id, { contentHash: hash }, { files: read.files });
        }
      } catch (error) {
        this.deps.onError(error);
      }
    }

    const present = new Set(listing.map((item) => item.name));
    for (const record of records.values()) {
      if (present.has(record.name)) continue;
      const files = await store.files(record.id);
      // Deleted by hand: only one that was in a folder, in a project that was written out.
      if (ready && files.some((f) => f.path === SKILL_FILE_NAME)) {
        await store.remove(userId, record.id);
        changed = true;
      } else if (SKILL_NAME_PATTERN.test(record.name)) {
        const skillMd = await writeFolder(root, record, files, null);
        await store.update(record.id, { contentHash: hashOf(record, files) }, { files: withSkillMd(files, skillMd) });
      }
    }
    if (!ready) {
      await mkdir(join(root, ".agent"), { recursive: true });
      await writeFile(join(root, READY_MARKER), "");
    }
    if (changed) this.deps.notify?.(userId);
  }

  /** A new skill from the dialog or an import: its folder too, when the project exists. */
  create(userId: string, fields: SkillFields & { trigger?: string | null; usageMode?: SkillRecord["usageMode"] }, source: string | null = null): Promise<SkillRecord> {
    return this.#locked(userId, async () => {
      const { store } = this.deps;
      const records = await store.list(userId);
      if (records.length >= MAX_SKILLS) throw new SkillConflict(`You can keep at most ${MAX_SKILLS} skills. Delete one first.`);
      this.#free(records, fields.name, fields.trigger ?? null, null);
      const root = await this.#root(userId);
      let files: SkillFile[] = [];
      if (root) {
        if (await entry(join(root, fields.name))) throw new SkillConflict(`The Skills project already has a folder called ${fields.name}.`);
        files = withSkillMd([], await writeFolder(root, fields, [], source));
      }
      const made = await store.insert(userId, { ...fields, contentHash: hashSkill(fields, files), auditStatus: "pending", findings: [] }, files);
      this.deps.changed(userId, made.id);
      return made;
    });
  }

  /** The dialog's save. Null: no such skill. */
  update(userId: string, id: string, fields: SkillFields & { trigger: string | null; usageMode: SkillRecord["usageMode"] }): Promise<SkillRecord | null> {
    return this.#locked(userId, async () => {
      const { store } = this.deps;
      const record = await store.byId(userId, id);
      if (!record) return null;
      this.#free(await store.list(userId), fields.name, fields.trigger, id);
      let files = await store.files(id);
      const hash = hashSkill(fields, files);
      const contentChanged = hash !== hashOf(record, files);
      const root = contentChanged ? await this.#root(userId) : null;
      if (root) {
        const from = join(root, record.name);
        const to = join(root, fields.name);
        const raw = files.find((f) => f.path === SKILL_FILE_NAME);
        if (fields.name !== record.name) {
          if (await entry(to)) throw new SkillConflict(`The Skills project already has a folder called ${fields.name}.`);
          await notLinked(from);
          if (await entry(from)) await rename(from, to);
        }
        files = withSkillMd(files, await writeFolder(root, fields, files, raw ? sourceOf(raw.content) : null));
      } else if (contentChanged) {
        // No folder to write: the stored SKILL.md would be stale.
        files = extraFiles(files);
      }
      await store.update(
        id,
        { ...fields, contentHash: hash, updatedAt: new Date(), ...(contentChanged ? { auditStatus: "pending" as const, findings: [] } : {}) },
        { files },
      );
      if (contentChanged) this.deps.changed(userId, id);
      return store.byId(userId, id);
    });
  }

  remove(userId: string, id: string): Promise<boolean> {
    return this.#locked(userId, async () => {
      const record = await this.deps.store.byId(userId, id);
      if (!record) return false;
      const root = await this.#root(userId);
      // Folder first: left behind, the next sync would bring the skill back.
      if (root && SKILL_NAME_PATTERN.test(record.name)) await rm(join(root, record.name), { recursive: true, force: true });
      return this.deps.store.remove(userId, id);
    });
  }

  #free(records: readonly SkillRecord[], name: string, trigger: string | null, except: string | null): void {
    const others = records.filter((r) => r.id !== except);
    if (others.some((r) => r.name === name)) throw new SkillConflict(`You already have a skill called ${name}.`);
    if (!trigger) return;
    const holder = others.find((r) => r.trigger === trigger);
    if (holder) throw new SkillConflict(`"${trigger}" is already the trigger word of ${holder.name}.`);
  }
}
