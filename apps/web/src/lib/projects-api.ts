import type { Enquiry } from "@ucch/protocol"
import { PROJECT_STAGES, type OrchestratorRow, type ProjectCard, type ProjectStage } from "@ucch/protocol/plain"

/** The Projects page, the sidebar's Orchestrator tab, and the questions sessions wait on (plan20). */

async function read<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { credentials: "include", ...init })
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: string } | null
    throw new Error(body?.error ?? `The server answered ${response.status}.`)
  }
  return (response.status === 204 ? undefined : await response.json()) as T
}

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
})

export const fetchProjectBoard = (workspaceId: string) =>
  read<{ projects: ProjectCard[] }>(`/api/workspaces/${workspaceId}/project-board`).then((body) => body.projects)

export type ProjectCardPatch = Partial<Pick<ProjectCard, "stage" | "type" | "description" | "goal" | "link">> & {
  /** The card it goes above; null for the foot of its stage. */
  before?: string | null
}

export const updateProjectCard = (hash: string, patch: ProjectCardPatch) => read<void>(`/api/projects/${hash}/board`, json("PATCH", patch))

export const fetchOrchestrators = (workspaceId: string) =>
  read<{ orchestrators: OrchestratorRow[] }>(`/api/workspaces/${workspaceId}/orchestrators`).then((body) => body.orchestrators)

/** A project's Orchestrator, made the first time: its session's hash. */
export const openOrchestrator = (projectHash: string) => read<{ hash: string }>(`/api/projects/${projectHash}/orchestrator`, { method: "POST" })

export const fetchEnquiries = (projectHash: string | null) =>
  read<{ enquiries: Enquiry[] }>(projectHash ? `/api/projects/${projectHash}/enquiries` : "/api/enquiries").then((body) => body.enquiries)

/** The cards a search and a type keep. */
export function filterCards(cards: readonly ProjectCard[], query: string, type: string): ProjectCard[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  return cards.filter((card) => {
    if (type && card.type !== type) return false
    const text = [card.name, card.description, card.goal, card.type, card.link?.label].filter(Boolean).join("\n").toLowerCase()
    return words.every((word) => text.includes(word))
  })
}

export function cardsByStage(cards: readonly ProjectCard[]): Map<ProjectStage, ProjectCard[]> {
  const stages = new Map<ProjectStage, ProjectCard[]>(PROJECT_STAGES.map((stage) => [stage, []]))
  for (const card of cards) stages.get(card.stage)!.push(card)
  for (const list of stages.values()) list.sort((a, b) => a.position - b.position || a.name.localeCompare(b.name))
  return stages
}

/** The board as it will be once a card is dropped: shown at once, until the server's own arrives. */
export function moveCard(cards: readonly ProjectCard[], id: string, stage: ProjectStage, before: string | null | undefined): ProjectCard[] {
  const moving = cards.find((card) => card.id === id)
  if (!moving) return [...cards]
  const list = cardsByStage(cards).get(stage)!.filter((card) => card.id !== id)
  const at = before === undefined ? 0 : before === null ? list.length : list.findIndex((card) => card.id === before)
  list.splice(at === -1 ? list.length : at, 0, { ...moving, stage })
  const placed = new Map(list.map((card, position) => [card.id, { ...card, position }]))
  return cards.map((card) => placed.get(card.id) ?? card)
}
