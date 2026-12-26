/**
 * The account's skills, over the API (Settings → Skills).
 *
 * The server takes the person from the session, never from here; a skill
 * id that is someone else's is simply not found.
 */
import type { SkillAuditStatus, SkillFinding, SkillUsageMode } from "@ucch/protocol/plain"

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
  trigger: string | null
  /** Null follows the account's default. */
  usageMode: SkillUsageMode | null
  auditStatus: SkillAuditStatus
  findings: SkillFinding[]
  contentHash: string
  fileCount: number
}

/** One file in a skill's folder. */
export interface SkillFile {
  path: string
  size: number
  binary: boolean
}

export interface Skill {
  id: string
  name: string
  description: string
  body: string
  enabled: boolean
  updatedAt: string
  trigger: string | null
  usageMode: SkillUsageMode | null
  auditStatus: SkillAuditStatus
  findings: SkillFinding[]
  contentHash: string
  files: SkillFile[]
}

export interface SkillFields {
  name: string
  description: string
  body: string
  trigger: string | null
  usageMode: SkillUsageMode | null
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
  /** The account's default: use skills unasked, or ask first. */
  usageMode: SkillUsageMode
}

/** Whether any skill is still being audited, so the list is worth asking again. */
export function auditPending(skills: readonly Pick<SkillSummary, "auditStatus">[] | undefined): boolean {
  return Boolean(skills?.some((skill) => skill.auditStatus === "pending"))
}

/** How often to ask while one is. */
export const AUDIT_POLL_MS = 3000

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
    body: JSON.stringify({ ...fields, trigger: fields.trigger ?? undefined, usageMode: fields.usageMode ?? undefined }),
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

async function post(path: string, body: unknown, fallback: string): Promise<Response> {
  const response = await fetch(path, {
    method: "POST",
    credentials: "include",
    headers: JSON_HEADERS,
    body: JSON.stringify(body),
  })
  if (!response.ok) await fail(response, fallback)
  return response
}

/** Approve a flagged skill as it was read: the server refuses (409) if it changed since. */
export async function approveSkill(id: string, contentHash: string): Promise<void> {
  await post(`/api/account/skills/${encodeURIComponent(id)}/approve`, { contentHash }, "Could not approve the skill.")
}

export async function auditSkill(id: string): Promise<void> {
  await post(`/api/account/skills/${encodeURIComponent(id)}/audit`, {}, "Could not start the audit.")
}

export async function auditAllSkills(): Promise<{ queued: number }> {
  const response = await post("/api/account/skills/audit-all", {}, "Could not start the audit.")
  return (await response.json()) as { queued: number }
}

export async function setSkillUsageMode(mode: SkillUsageMode): Promise<{ usageMode: SkillUsageMode }> {
  const response = await fetch("/api/account/skill-usage", {
    method: "PUT",
    credentials: "include",
    headers: JSON_HEADERS,
    body: JSON.stringify({ mode }),
  })
  if (!response.ok) await fail(response, "Could not save how skills are used.")
  return (await response.json()) as { usageMode: SkillUsageMode }
}

/** The one chat where skills are built, made on the first ask. */
export interface SkillsChat {
  workspaceHash: string
  projectHash: string
  sessionHash: string
}

export async function openSkillsChat(): Promise<SkillsChat> {
  const response = await post("/api/account/skills/chat", {}, "Could not open the skills chat.")
  return (await response.json()) as SkillsChat
}
