import { describe, expect, it } from "vitest"

import { groupOptions } from "./group-options"

describe("groupOptions", () => {
  it("keeps ungrouped options first and groups in first-seen order", () => {
    const groups = groupOptions([
      { value: "", label: "No project" },
      { value: "a", label: "api", group: "Acme · current" },
      { value: "b", label: "api", group: "Beta" },
      { value: "c", label: "web", group: "Acme · current" },
    ])
    expect(groups.map((g) => [g.heading, g.options.map((o) => o.value)])).toEqual([
      [undefined, [""]],
      ["Acme · current", ["a", "c"]],
      ["Beta", ["b"]],
    ])
  })

  it("drops an empty leading group but always returns one group", () => {
    expect(groupOptions([{ value: "a", label: "a", group: "X" }]).map((g) => g.heading)).toEqual(["X"])
    expect(groupOptions([])).toEqual([{ options: [] }])
  })
})
