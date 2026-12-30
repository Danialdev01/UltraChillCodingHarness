import { describe, expect, it } from "vitest"

import { SLASH_ITEMS, slashMenuItems } from "@/components/notes/extensions/slash-command"
import { fileItems, skillItems } from "./plan-mentions"

const skill = (word: string, description = "") => ({ word, name: word, description })

describe("slashMenuItems", () => {
  it("shows the first skills over the blocks, and is only the blocks without any", () => {
    const skills = skillItems(["a1", "b1", "c1", "d1", "e1", "f1", "g1", "h1x"].map((w) => skill(w)))
    const items = slashMenuItems("", SLASH_ITEMS, skills)
    expect(items.slice(0, 7).map((i) => i.title)).toEqual(["a1", "b1", "c1", "d1", "e1", "f1", "Text"])
    expect(items[0]!.group).toBe("Skills · type to find more")
    expect(slashMenuItems("", SLASH_ITEMS, [])).toEqual(SLASH_ITEMS)
  })
  it("finds a skill by name, and leaves Enter on a block it does not outrank", () => {
    const skills = skillItems([skill("code-review"), skill("release", "Makes a table of changes")])
    expect(slashMenuItems("code-r", SLASH_ITEMS, skills)[0]!.title).toBe("code-review")
    expect(slashMenuItems("table", SLASH_ITEMS, skills)[0]!.title).toBe("Table")
  })
})

describe("fileItems", () => {
  it("offers files and folders with where they are", () => {
    const entries = [
      { path: "src", name: "src", kind: "folder" as const },
      { path: "src/app.ts", name: "app.ts", kind: "file" as const },
    ]
    expect(fileItems(entries, "app").map((i) => [i.title, i.description])).toEqual([["app.ts", "src"]])
    expect(fileItems(entries, "")[0]).toMatchObject({ title: "src", description: "" })
  })
})
