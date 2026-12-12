import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { SKILL_BODY_MAX, SKILL_DESCRIPTION_MAX, type SkillEntry } from "@ucch/protocol/plain";

/**
 * The Skills page's scout: a chat that researches skills worth having and
 * drafts them, each as a fenced `skill` block the page turns into a card
 * with an Add button (which imports it as a SKILL.md, like a file would).
 *
 * Each message is one `askOnce` on the person's summary agent (Settings →
 * Preferences), the conversation so far carried in the prompt: nothing is
 * kept server-side. Claude Code and Codex may search the web; the native
 * loop answers from what its model knows. The CLI runs in an empty
 * directory made for the one answer, so it has nothing of anyone's to read.
 */

export const ResearchRequest = z.object({
  messages: z
    .array(z.object({ role: z.enum(["user", "assistant"]), text: z.string().trim().min(1).max(16_000) }))
    .min(1)
    .max(24)
    .refine((m) => m.at(-1)?.role === "user", "The last message must be yours."),
});

export type ResearchMessage = z.infer<typeof ResearchRequest>["messages"][number];

/** How long one answer may take: a web search or two, then writing. */
export const RESEARCH_TIMEOUT_MS = 4 * 60_000;

export function researchPrompt(messages: readonly ResearchMessage[], existing: readonly SkillEntry[], web: boolean): string {
  const have = existing.length
    ? existing.map((s) => `- ${s.name}: ${s.description}`).join("\n")
    : "(none yet)";
  const transcript = messages
    .map((m) => `<${m.role === "user" ? "person" : "you"}>\n${m.text}\n</${m.role === "user" ? "person" : "you"}>`)
    .join("\n\n");
  return [
    "You are the Skill scout in a coding harness. A skill is a reusable instruction pack an AI coding agent loads on its own when a task matches its description: Markdown instructions with a short name and a one-line description of when to use it (the SKILL.md format Claude Code and Codex use).",
    "",
    "Help the person find, compare and draft skills worth having for how they work.",
    web
      ? "Research on the web when it helps: published SKILL.md files, agent-skill collections, official docs and best practices. Name your sources with links."
      : "You cannot browse the web here: answer from what you know, and say so when something may be out of date.",
    "",
    "When you propose a skill they could add, write it as a fenced block with the language `skill`, holding a complete SKILL.md:",
    "```skill",
    "---",
    "name: kebab-case-name",
    "description: When the agent should use this skill, in one sentence.",
    "---",
    "# Title",
    "",
    "The instructions, in Markdown: steps, checks, examples.",
    "```",
    `Rules for a block: the name is lower-case letters, digits and hyphens, at most 48 characters; the description at most ${SKILL_DESCRIPTION_MAX} characters, saying when to use it; the instructions concrete and under ${Math.floor(SKILL_BODY_MAX / 1024)} KB. Propose at most three per answer, and never one they already have. Outside blocks, be brief: a sentence or two on why each is worth having.`,
    "",
    "The skills they already have:",
    have,
    "",
    "The conversation so far:",
    transcript,
    "",
    "Answer the person's last message.",
  ].join("\n");
}

/** Runs `ask` in an empty directory made for it, removed afterwards whatever happens. */
export async function inScratchDir<T>(ask: (cwd: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "ucch-skill-scout-"));
  try {
    return await ask(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
