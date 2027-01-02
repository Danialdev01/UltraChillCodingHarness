import { describe, expect, it } from "vitest"
import type { ProjectCard } from "@ucch/protocol/plain"
import { cardsByStage, filterCards, moveCard } from "./projects-api"

const card = (id: string, over: Partial<ProjectCard> = {}): ProjectCard => ({
  id, hash: id, name: id, stack: "node", location: "cloud", stage: "ongoing", position: 0, type: null,
  description: "", goal: "", link: null, tasks: { done: 0, total: 0 }, running: 0, waiting: 0, ...over,
})
const names = (cards: ProjectCard[], stage: ProjectCard["stage"]) => cardsByStage(cards).get(stage)!.map((c) => c.id)

describe("the Projects board", () => {
  it("has every stage in order, the empty ones too, with ties by name", () => {
    const stages = cardsByStage([card("b"), card("a"), card("c", { position: -1 })])
    expect([...stages.keys()]).toEqual(["plan", "ongoing", "production", "maintenance", "archive"])
    expect(names([card("b"), card("a"), card("c", { position: -1 })], "ongoing")).toEqual(["c", "a", "b"])
  })
  it("finds words anywhere on a card, in one type", () => {
    const cards = [card("Shop", { type: "Acme", goal: "Publish ten videos" }), card("Blog", { type: "Personal", description: "videos" })]
    expect(filterCards(cards, "VIDEOS", "").map((c) => c.id)).toEqual(["Shop", "Blog"])
    expect(filterCards(cards, "ten videos", "").map((c) => c.id)).toEqual(["Shop"])
    expect(filterCards(cards, "", "Personal").map((c) => c.id)).toEqual(["Blog"])
  })
  it("drops a card above another, at the foot, or on top of a new stage", () => {
    const cards = [card("a"), card("b"), card("c"), card("p", { stage: "plan" })]
    expect(names(moveCard(cards, "c", "ongoing", "a"), "ongoing")).toEqual(["c", "a", "b"])
    expect(names(moveCard(cards, "a", "ongoing", null), "ongoing")).toEqual(["b", "c", "a"])
    expect(names(moveCard(cards, "a", "plan", undefined), "plan")).toEqual(["a", "p"])
    expect(names(moveCard(cards, "a", "plan", undefined), "ongoing")).toEqual(["b", "c"])
  })
})
