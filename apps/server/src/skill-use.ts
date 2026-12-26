import { lstat, mkdir, rm, writeFile } from "@ucch/workspace-fs/fs";
import { dirname, join } from "node:path";
import { SKILL_NAME_PATTERN, matchSkillTriggers } from "@ucch/protocol/plain";
import { extraFiles, hashSkill, isServed, servedSkills, type SkillFile, type SkillRecord, type SkillStore } from "./skills.js";

/**
 * A skill reaching a session: loaded by the model (`use_skill`, on every
 * harness, asking the person first in Permission mode) or asked for by the
 * person's own message (`/word`, or a trigger word), which counts as their
 * permission.
 */

export interface SkillReply {
  behavior: "allow" | "deny";
  scope?: "once" | "session" | "always" | undefined;
}

export interface SkillUseDeps {
  store: SkillStore;
  /** A thread, its parent, and the working tree it runs in. */
  thread(threadId: string): Promise<{ parentThreadId: string | null; tree: string } | null>;
  /** The permission card (`agent.permission_requested`, tool `use_skill`); a stopped turn is a deny. */
  ask(request: { threadId: string; turnId: string; skill: string; description: string; trigger: string | null }): Promise<SkillReply>;
  history(threadId: string): Promise<readonly { type: string; [key: string]: unknown }[]>;
  onError(error: unknown): void;
}

export interface MatchedSkills {
  skills: SkillRecord[];
  /** The message as a harness is given it: a leading `/word` is not the CLI's command. */
  text: string;
}

/** What marks a skill as attached in the log, so it is not attached twice. */
const mark = (name: string, hash: string) => `<skill name="${name}" hash="${hash.slice(0, 16)}">`;

/** Whether this attachment is still in the session's context. */
function attached(history: readonly { type: string; [key: string]: unknown }[], needle: string): boolean {
  for (let i = history.length - 1; i >= 0; i--) {
    const event = history[i]!;
    if (event.type === "context.injected") {
      if (event.source === "compaction") return false;
      if (typeof event.content === "string" && event.content.includes(needle)) return true;
    }
    if (
      event.type === "thread.context_cleared" || event.type === "thread.handed_off" ||
      event.type === "thread.harness_switched" || event.type === "checkpoint.reverted" ||
      (event.type === "thread.compaction_finished" && !event.error)
    ) {
      return false;
    }
  }
  return false;
}

const locks = new Map<string, Promise<unknown>>();

/**
 * A skill's files into `.agent/cache/skills/<name>/` of the session's own
 * tree, never through a link someone left there.
 */
export async function copySkillFiles(tree: string, name: string, files: readonly SkillFile[]): Promise<string | null> {
  const extras = extraFiles(files);
  if (!extras.length || !SKILL_NAME_PATTERN.test(name)) return null;
  const relative = `.agent/cache/skills/${name}`;
  const work = async () => {
    const plain = async (path: string) => {
      let at = tree;
      for (const part of path.split("/")) {
        at = join(at, part);
        const stats = await lstat(at).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (stats?.isSymbolicLink()) throw new Error(`${path} goes through a symlink`);
      }
    };
    await plain(relative);
    const dir = join(tree, relative);
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, ".gitignore"), "*\n", { flag: "wx" });
    for (const file of extras) {
      if (file.path.split("/").some((part) => part === "" || part.startsWith("."))) continue;
      await plain(`${relative}/${file.path}`);
      const target = join(dir, file.path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, Buffer.from(file.content, file.binary ? "base64" : "utf8"), { flag: "wx" });
    }
  };
  const key = join(tree, relative);
  const next = (locks.get(key) ?? Promise.resolve()).then(work, work);
  const tail = next.catch(() => {});
  locks.set(key, tail);
  try {
    await next;
  } finally {
    if (locks.get(key) === tail) locks.delete(key);
  }
  return relative;
}

interface TurnState {
  /** Skill ids and hashes the person allowed for this turn, by asking or by saying so. */
  allowed: Set<string>;
  denied: Set<string>;
  asking: Map<string, Promise<SkillReply>>;
}

export class SkillUse {
  readonly #turns = new Map<string, TurnState>();

  constructor(private readonly deps: SkillUseDeps) {}

  #turn(turnId: string): TurnState {
    let turn = this.#turns.get(turnId);
    if (!turn) this.#turns.set(turnId, (turn = { allowed: new Set(), denied: new Set(), asking: new Map() }));
    return turn;
  }

  endTurn(turnId: string): void {
    this.#turns.delete(turnId);
  }

  /** A served skill with the files that match its audit; null when it is not to be given out. */
  async #current(userId: string, name: string): Promise<{ skill: SkillRecord; files: SkillFile[]; hash: string } | null> {
    const skill = (await servedSkills(this.deps.store, userId)).find((s) => s.name === name);
    if (!skill) return null;
    const files = await this.deps.store.files(skill.id);
    const hash = hashSkill(skill, files);
    // Content that is not the audited one (it changed between the reads).
    return skill.contentHash && skill.contentHash !== hash ? null : { skill, files, hash };
  }

  async #deliver(userId: string, threadId: string, found: { skill: SkillRecord; files: SkillFile[] }, tree: string | null): Promise<string> {
    let where: string | null = null;
    let note = "";
    if (extraFiles(found.files).length) {
      try {
        where = tree ? await copySkillFiles(tree, found.skill.name, found.files) : null;
      } catch (error) {
        this.deps.onError(error);
      }
      note = where
        ? `\n\nThis skill's files are in \`${where}/\` (relative to the project root): ${extraFiles(found.files).map((f) => f.path).join(", ")}. Paths in the instructions above are relative to that folder.`
        : "\n\nThis skill has reference files, but they could not be copied into the project.";
    }
    await this.deps.store.recordUse(userId, found.skill.id, threadId).catch(this.deps.onError);
    return `${found.skill.body}${note}`;
  }

  /**
   * `use_skill`: the instructions, null when there is no such skill to give,
   * or why it may not be loaded.
   */
  async load(input: { userId: string; threadId: string; turnId: string | null; name: string }): Promise<string | null | { error: string }> {
    const { store } = this.deps;
    const found = await this.#current(input.userId, input.name);
    const thread = found ? await this.deps.thread(input.threadId) : null;
    if (!found || !thread) return null;
    const { skill, hash } = found;
    const mode = skill.usageMode ?? (await store.userMode(input.userId));
    const key = `${skill.id}\0${hash}`;
    const turn = input.turnId ? this.#turn(input.turnId) : null;
    if (mode === "permission" && !turn?.allowed.has(key)) {
      const threads = [input.threadId, ...(thread.parentThreadId ? [thread.parentThreadId] : [])];
      if (!(await store.granted(threads, skill.id, hash))) {
        if (thread.parentThreadId) {
          return { error: `The user has not allowed the skill ${skill.name} for this session, and a subagent cannot ask. Carry on without it.` };
        }
        const refusal = { error: `The user did not allow the skill ${skill.name}. Do not ask for it again this turn; carry on without it.` };
        if (!input.turnId || !turn || turn.denied.has(key)) return refusal;
        let asking = turn.asking.get(key);
        if (!asking) {
          asking = this.deps
            .ask({ threadId: input.threadId, turnId: input.turnId, skill: skill.name, description: skill.description, trigger: skill.trigger })
            .finally(() => turn.asking.delete(key));
          turn.asking.set(key, asking);
        }
        const reply = await asking;
        if (reply.behavior !== "allow") {
          turn.denied.add(key);
          return refusal;
        }
        turn.allowed.add(key);
        if (reply.scope === "session") await store.grant(input.threadId, skill.id, hash);
        if (reply.scope === "always") await store.update(skill.id, { usageMode: "auto" });
        // The card may have stood a while: only what was asked about is given.
        const now = await this.#current(input.userId, input.name);
        if (!now || now.hash !== hash) return { error: `The skill ${skill.name} changed or was turned off meanwhile.` };
      }
    }
    return this.#deliver(input.userId, input.threadId, found, thread.tree);
  }

  /** The served skills a person's message asks for, or null for none. */
  async match(userId: string, text: string): Promise<MatchedSkills | null> {
    const served = await servedSkills(this.deps.store, userId);
    if (!served.length) return null;
    const { command, mentioned } = matchSkillTriggers(text, served);
    const names = [...(command ? [command.name] : []), ...mentioned];
    if (!names.length) return null;
    return {
      skills: names.flatMap((name) => served.filter((s) => s.name === name)),
      text: command ? (command.rest ? `Use the skill "${command.name}": ${command.rest}` : `Use the skill "${command.name}".`) : text,
    };
  }

  /**
   * The matched skills' instructions for a turn's prompt, "" when the
   * session holds them already. `dedupe`: this harness keeps what it was
   * handed from one turn to the next.
   */
  async attach(input: { userId: string; threadId: string; turnId: string; matched: MatchedSkills; dedupe: boolean }): Promise<string> {
    const thread = await this.deps.thread(input.threadId);
    if (!thread) return "";
    const history = input.dedupe ? await this.deps.history(input.threadId) : [];
    const parts: string[] = [];
    for (const { name } of input.matched.skills) {
      const found = await this.#current(input.userId, name);
      if (!found || !isServed(found.skill)) continue;
      // Saying so is the permission, for this turn.
      this.#turn(input.turnId).allowed.add(`${found.skill.id}\0${found.hash}`);
      const needle = mark(found.skill.name, found.hash);
      if (input.dedupe && attached(history, needle)) continue;
      parts.push(
        `${needle}\nThe user asked for this skill. Follow these instructions for the message it came with; do not load it again with use_skill.\n\n${await this.#deliver(input.userId, input.threadId, found, thread.tree)}\n</skill>`,
      );
    }
    return parts.join("\n\n");
  }
}
