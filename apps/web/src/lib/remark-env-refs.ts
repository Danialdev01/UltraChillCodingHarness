import { splitEnvRefs } from "@ucch/protocol/plain"

/**
 * A remark plugin: each `@{ENV-NAME}` in prose becomes a link to
 * `ucch-env:NAME`, which `Markdown` draws as a chip. Code is left as it is
 * written, and so is text already in a link.
 */

export const ENV_HREF = "ucch-env:"

interface Node {
  type: string
  value?: string
  url?: string
  children?: Node[]
}

function walk(node: Node): void {
  if (!node.children || node.type === "link" || node.type === "linkReference") return
  node.children = node.children.flatMap((child): Node[] => {
    if (child.type !== "text" || !child.value?.includes("@{ENV-")) {
      walk(child)
      return [child]
    }
    return splitEnvRefs(child.value).map((part) =>
      "name" in part
        ? { type: "link", url: `${ENV_HREF}${part.name}`, children: [{ type: "text", value: part.name }] }
        : { type: "text", value: part.text },
    )
  })
}

export function remarkEnvRefs() {
  return (tree: Node) => walk(tree)
}
