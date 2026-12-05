/**
 * The account's skills, over the API (Settings → Account → Skills).
 *
 * The server takes the person from the session, never from here; a skill
 * id that is someone else's is simply not found.
 */

/** One row of the list: never the instructions themselves. */
export interface SkillSummary {
  id: string
  name: string
  description: string
  enabled: boolean
  /** Characters of instructions. */
  size: number
  updatedAt: string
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

export async function fetchSkills(): Promise<{ skills: SkillSummary[]; limit: number }> {
  const response = await fetch("/api/account/skills", { credentials: "include" })
  if (!response.ok) await fail(response, "Could not load your skills.")
  return (await response.json()) as { skills: SkillSummary[]; limit: number }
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
