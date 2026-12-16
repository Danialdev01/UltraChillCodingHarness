/**
 * The account's skills, over the API (Settings → Skills).
 *
 * The server takes the person from the session, never from here; a skill
 * id that is someone else's is simply not found.
 */

/** How often sessions have loaded a skill's instructions. */
export interface SkillUsage {
  total: number
  /** Loads in the last thirty days. */
  recent: number
  lastUsedAt: string | null
  /** One count per day, oldest first, ending today (UTC). */
  daily: number[]
}

/** One row of the list: never the instructions themselves. */
export interface SkillSummary {
  id: string
  name: string
  description: string
  enabled: boolean
  /** Characters of instructions. */
  size: number
  createdAt: string
  updatedAt: string
  usage: SkillUsage
}

export interface Skill {
  id: string
  name: string
  description: string
  body: string
  enabled: boolean
  updatedAt: string
}

export interface SkillFields {
  name: string
  description: string
  body: string
}

async function fail(response: Response, fallback: string): Promise<never> {
  const body = (await response.json().catch(() => ({}))) as { error?: string }
  throw new Error(body.error ?? fallback)
}

const JSON_HEADERS = { "content-type": "application/json" }

export type SkillsData = {
  skills: SkillSummary[]
  limit: number
  starters: { name: string; description: string; skillMd: string }[]
}

export async function fetchSkills(): Promise<SkillsData> {
  const response = await fetch("/api/account/skills", { credentials: "include" })
  if (!response.ok) await fail(response, "Could not load your skills.")
  return (await response.json()) as SkillsData
}

export async function fetchSkill(id: string): Promise<Skill> {
  const response = await fetch(`/api/account/skills/${encodeURIComponent(id)}`, { credentials: "include" })
  if (!response.ok) await fail(response, "Could not load that skill.")
  return (await response.json()) as Skill
}

export async function createSkill(fields: SkillFields): Promise<{ id: string; name: string }> {
  const response = await fetch("/api/account/skills", {
    method: "POST",
    credentials: "include",
    headers: JSON_HEADERS,
    body: JSON.stringify(fields),
  })
  if (!response.ok) await fail(response, "Could not add the skill.")
  return (await response.json()) as { id: string; name: string }
}

/** A `SKILL.md` as Claude Code and Codex write them; the server reads its frontmatter. */
export async function importSkill(skillMd: string, fileName: string): Promise<{ id: string; name: string }> {
  const response = await fetch("/api/account/skills", {
    method: "POST",
    credentials: "include",
    headers: JSON_HEADERS,
    body: JSON.stringify({ skillMd, fileName }),
  })
  if (!response.ok) await fail(response, "Could not import that file.")
  return (await response.json()) as { id: string; name: string }
}

export async function updateSkill(id: string, fields: SkillFields): Promise<void> {
  const response = await fetch(`/api/account/skills/${encodeURIComponent(id)}`, {
    method: "PUT",
    credentials: "include",
    headers: JSON_HEADERS,
    body: JSON.stringify(fields),
  })
  if (!response.ok) await fail(response, "Could not save the skill.")
}

export async function setSkillEnabled(id: string, enabled: boolean): Promise<void> {
  const response = await fetch(`/api/account/skills/${encodeURIComponent(id)}/enabled`, {
    method: "PATCH",
    credentials: "include",
    headers: JSON_HEADERS,
    body: JSON.stringify({ enabled }),
  })
  if (!response.ok) await fail(response, enabled ? "Could not turn the skill on." : "Could not turn the skill off.")
}

export async function deleteSkill(id: string): Promise<void> {
  const response = await fetch(`/api/account/skills/${encodeURIComponent(id)}`, {
    method: "DELETE",
    credentials: "include",
  })
  if (!response.ok) await fail(response, "Could not delete the skill.")
}

/** One turn of the scout's conversation (`/api/account/skills/research`). */
export interface ScoutMessage {
  role: "user" | "assistant"
  text: string
}

export interface ScoutAnswer {
  text: string
  /** Which harness answered: the person's summary agent. */
  harness: "claude" | "codex" | "native"
  /** Whether it could search the web. */
  web: boolean
}

export async function askScout(messages: ScoutMessage[], signal?: AbortSignal): Promise<ScoutAnswer> {
  const response = await fetch("/api/account/skills/research", {
    method: "POST",
    credentials: "include",
    headers: JSON_HEADERS,
    body: JSON.stringify({ messages }),
    ...(signal ? { signal } : {}),
  })
  if (!response.ok) await fail(response, "The scout could not answer.")
  return (await response.json()) as ScoutAnswer
}

/** A proposal the scout wrote: a `skill` fenced block holding a SKILL.md. */
export interface SkillProposal {
  name: string
  description: string
  body: string
  /** The block as written, for importing. */
  skillMd: string
}

export type ScoutPart = { kind: "text"; text: string } | { kind: "skill"; proposal: SkillProposal }

/**
 * An answer cut into prose and proposals, in order. A block that does not
 * read as a SKILL.md (no name, no description) stays as code in the prose.
 * A block still unterminated -- an answer cut short -- is left as prose too.
 */
export function splitScoutAnswer(text: string, parse: (md: string) => { name: string | null; description: string | null; body: string }): ScoutPart[] {
  const parts: ScoutPart[] = []
  const fence = /```skill[^\n]*\n([\s\S]*?)\n```/g
  let last = 0
  for (const match of text.matchAll(fence)) {
    const md = match[1] ?? ""
    const parsed = parse(md)
    if (!parsed.name || !parsed.description) continue
    const before = text.slice(last, match.index).trim()
    if (before) parts.push({ kind: "text", text: before })
    parts.push({ kind: "skill", proposal: { name: parsed.name, description: parsed.description, body: parsed.body, skillMd: md } })
    last = match.index + match[0].length
  }
  const rest = text.slice(last).trim()
  if (rest) parts.push({ kind: "text", text: rest })
  return parts
}
