import { describe, expect, it } from "vitest"

import { remarkPullRefs } from "./remark-pull-refs"

const run = (tree: object) => {
  remarkPullRefs()(tree as never)
  return tree
}

describe("remarkPullRefs", () => {
  it("turns #123 in text into a link and leaves links and code alone", () => {
    const tree = run({
      type: "root",
      children: [
        {
          type: "paragraph",
          children: [
            { type: "text", value: "See #12, not page#3." },
            { type: "inlineCode", value: "#9" },
            { type: "link", url: "https://x", children: [{ type: "text", value: "#7" }] },
          ],
        },
      ],
    }) as { children: { children: unknown[] }[] }
    expect(tree.children[0]!.children).toEqual([
      { type: "text", value: "See " },
      { type: "link", url: "ucch-pull:12", children: [{ type: "text", value: "#12" }] },
      { type: "text", value: ", not page#3." },
      { type: "inlineCode", value: "#9" },
      { type: "link", url: "https://x", children: [{ type: "text", value: "#7" }] },
    ])
  })
})
