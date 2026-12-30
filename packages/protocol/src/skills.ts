/**
 * Skills: instruction packs a person keeps in Settings → Skills and turns
 * on or off. Progressive disclosure keeps them cheap:
 *
 *  - every turn carries the catalog (`skillCatalog`): one line per enabled
 *    skill, its name and when to use it;
 *  - the body reaches the model only through `use_skill`, when the model
 *    decides a skill fits the task.
 *
 * Shared by the server (the catalog, the routes' checks), the agent and the
 * bridge (the tool's name and description) and the browser (the form's
 * limits). No zod here: the browser imports it through `plain`.
 */

/** The tool that loads one skill's instructions, on every harness. */
export const USE_SKILL_TOOL = "use_skill";

export const USE_SKILL_DESCRIPTION =
  "Load the full instructions of one of the user's skills listed in <skills>. " +
  "Call it before starting work a skill's description covers, then follow what it returns. " +
  "Load only skills the task needs; a skill already loaded in this conversation need not be loaded again.";

/** A skill's name: what the model passes to `use_skill`. */
export const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;
export const SKILL_NAME_MAX = 48;
/** The one line every turn carries: kept short on purpose. */
export const SKILL_DESCRIPTION_MAX = 300;
/** Characters of instructions. Loaded only on demand, but a tool result still costs context. */
export const SKILL_BODY_MAX = 64 * 1024;
/** Skills one person may keep. The catalog is per turn, so the count is a context cost. */
export const MAX_SKILLS = 50;

export interface SkillEntry {
  name: string;
  description: string;
  trigger?: string | null;
}

export type SkillUsageMode = "auto" | "permission";
/** Only `passed` and `approved` skills reach a session. */
export type SkillAuditStatus = "pending" | "passed" | "flagged" | "approved";

export interface SkillFinding {
  /** Which check: a rule's id, or `ai-review` / `ai-unavailable`. */
  rule: string;
  severity: "high" | "medium" | "low";
  /** Path inside the skill's folder. */
  file: string;
  line: number | null;
  message: string;
}

/** A skill folder's limits. */
export const SKILL_FILES_MAX = 100;
export const SKILL_FILE_MAX = 512 * 1024;
export const SKILL_TOTAL_MAX = 2 * 1024 * 1024;

/** The composer's built-in `/` commands, which a trigger word may not take. */
export const BUILTIN_SLASH_NAMES = [
  "model", "effort", "harness", "run", "plan", "research", "documentation", "design", "attach", "compact",
  "handoff", "fresh", "list", "queue", "settle", "btw", "export-chat", "continue", "reviewer", "council",
] as const;

export const SKILL_TRIGGER_PATTERN = /^[a-z0-9][a-z0-9-]{2,31}$/;
const COMMON_WORDS = new Set(
  "the and for are but not you all any can had her was one our out day get has him his how man new now old see two way who did its let put say she too use this that with from have will your what when make like just know take into them some could other than then look only come over also back after work first well even want because these give most add fix run code file test skill please help read write done".split(" "),
);

/** Why `word` cannot be a trigger word, or null when it can. */
export function triggerProblem(word: string): string | null {
  if (!SKILL_TRIGGER_PATTERN.test(word)) return "Use 3 to 32 lower-case letters, digits or hyphens, starting with a letter or digit.";
  if ((BUILTIN_SLASH_NAMES as readonly string[]).includes(word)) return `/${word} is already a command.`;
  if (COMMON_WORDS.has(word)) return `"${word}" is too common: messages would trigger it by accident.`;
  return null;
}

/** How a message opened from a task begins (`describeTask` on the server, `tasksPrompt` in the browser). */
const TASK_PROMPT = /^# Task(?:: |s \(\d+\)\n)/;

/**
 * The skills a person's message asks for: a leading `/word` (a trigger or a
 * name), and every trigger word written whole anywhere in it. A task's
 * prompt opens with its title, so there a `/word` counts wherever the plan
 * has it; one inside a path or in code quotes does not.
 */
export function matchSkillTriggers(
  text: string,
  skills: readonly { name: string; trigger?: string | null }[],
): { command: { name: string; rest: string } | null; mentioned: string[] } {
  let command: { name: string; rest: string } | null = null;
  const slash = /^\/([a-z0-9][a-z0-9-]*)(?=\s|$)/i.exec(text);
  if (slash && !(BUILTIN_SLASH_NAMES as readonly string[]).includes(slash[1]!.toLowerCase())) {
    const word = slash[1]!.toLowerCase();
    const skill = skills.find((s) => s.trigger === word) ?? skills.find((s) => s.name === word);
    if (skill) command = { name: skill.name, rest: text.slice(slash[0].length).trim() };
  }
  const words = new Set(text.toLowerCase().match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? []);
  const picked = new Set<string>();
  if (TASK_PROMPT.test(text)) {
    for (const match of text.matchAll(/(?<=^|[\s(])\/([a-z0-9][a-z0-9-]*)(?=[\s).,;:!?]|$)/gi)) {
      const word = match[1]!.toLowerCase();
      const skill = skills.find((s) => s.trigger === word) ?? skills.find((s) => s.name === word);
      if (skill && !(BUILTIN_SLASH_NAMES as readonly string[]).includes(word)) picked.add(skill.name);
    }
  }
  const mentioned = skills
    .filter((s) => (picked.has(s.name) || (s.trigger && words.has(s.trigger))) && s.name !== command?.name)
    .map((s) => s.name);
  return { command, mentioned };
}

/** One catalog line. Newlines folded, so one skill can never forge another's line. */
function catalogLine(skill: SkillEntry): string {
  const trigger = skill.trigger ? ` (trigger: ${skill.trigger})` : "";
  return `- ${skill.name}${trigger}: ${skill.description.replace(/\s+/g, " ").trim()}`;
}

/**
 * The catalog a turn carries, or null when nothing is enabled (the turn
 * then gets neither the catalog nor the tool). Ordered by name, so the same
 * skills always make the same bytes and the cached prefix holds.
 */
export function skillCatalog(skills: readonly SkillEntry[]): string | null {
  if (skills.length === 0) return null;
  const lines = [...skills].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map(catalogLine);
  return [
    "<skills>",
    `Skills the user enabled for you. When a task matches one's description, call ${USE_SKILL_TOOL} with its name before doing that work, then follow what it returns. Do not load a skill the task does not need. The user does not need to name a skill for you to use it.`,
    ...lines,
    "</skills>",
  ].join("\n");
}

/**
 * What a session that keeps its first catalog (Claude Code, Codex) is told
 * when the person changed their skills since: the lines added and removed,
 * or null when nothing changed.
 */
export function skillCatalogUpdate(before: string | null, after: string | null): string | null {
  if ((before ?? "") === (after ?? "")) return null;
  const lines = (text: string | null) => new Set((text ?? "").split("\n").filter((line) => line.startsWith("- ")));
  const was = lines(before);
  const now = lines(after);
  const added = [...now].filter((line) => !was.has(line));
  const removed = [...was].filter((line) => !now.has(line));
  if (!added.length && !removed.length) return null;
  return [
    "<skills_update>",
    `The user's skills changed since <skills>. Lines starting with - are no longer available; lines starting with + are now available through ${USE_SKILL_TOOL}.`,
    ...removed.map((line) => `- ${line.slice(2)}`),
    ...added.map((line) => `+ ${line.slice(2)}`),
    "</skills_update>",
  ].join("\n");
}

/** A name made from free text: lower-case, hyphens, at most `SKILL_NAME_MAX`. */
export function skillSlug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SKILL_NAME_MAX)
    .replace(/-+$/, "");
}

/**
 * A `SKILL.md` as Claude Code and Codex write them: YAML frontmatter with
 * `name` and `description`, then the instructions. Only those two keys are
 * read, as plain `key: value` lines (quotes stripped); anything else in the
 * frontmatter is ignored. A file with no frontmatter is all body.
 */
export function parseSkillMd(text: string): { name: string | null; description: string | null; body: string } {
  const normalized = text.replace(/^﻿/, "").replace(/\r\n/g, "\n");
  const match = /^---\n([\s\S]*?)\n---\n?/.exec(normalized);
  if (!match) return { name: null, description: null, body: normalized.trim() };
  const fields = new Map<string, string>();
  for (const line of match[1]!.split("\n")) {
    const field = /^([A-Za-z_-]+):\s*(.*)$/.exec(line);
    if (!field) continue;
    const value = field[2]!.trim().replace(/^(['"])([\s\S]*)\1$/, "$2").trim();
    fields.set(field[1]!.toLowerCase(), value);
  }
  return {
    name: fields.get("name") || null,
    description: fields.get("description") || null,
    body: normalized.slice(match[0].length).trim(),
  };
}
