import { describe, expect, it } from "vitest"
import { parseSkillMd } from "@ucch/protocol/plain"

import { splitScoutAnswer } from "./skills-api"

const block = (name: string, description = "Use when reviewing migrations.") =>
  ["```skill", "---", `name: ${name}`, `description: ${description}`, "---", "# Title", "", "Check the down step.", "```"].join("\n")

describe("splitScoutAnswer", () => {
  it("cuts an answer into prose and proposals, in order", () => {
    const parts = splitScoutAnswer(`Two ideas.\n\n${block("migration-review")}\n\nAnd:\n\n${block("pr-writer", "Use when writing a PR.")}\n\nThat's all.`, parseSkillMd)
    expect(parts.map((p) => p.kind)).toEqual(["text", "skill", "text", "skill", "text"])
    const first = parts[1]
    expect(first?.kind === "skill" && first.proposal).toMatchObject({
      name: "migration-review",
      description: "Use when reviewing migrations.",
      body: "# Title\n\nCheck the down step.",
    })
    expect(first?.kind === "skill" && first.proposal.skillMd).toMatch(/^---\nname: migration-review/)
  })

  it("leaves a block without a name, or one cut short, as prose", () => {
    expect(splitScoutAnswer("```skill\n# no frontmatter\n```", parseSkillMd)).toEqual([{ kind: "text", text: "```skill\n# no frontmatter\n```" }])
    const cut = "Here:\n```skill\n---\nname: half\n"
    expect(splitScoutAnswer(cut, parseSkillMd)).toEqual([{ kind: "text", text: cut.trim() }])
  })
})
