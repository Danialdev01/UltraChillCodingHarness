/**
 * A remark plugin: each `#123` in prose becomes a link to `ucch-pull:123`,
 * which `Markdown` draws as a pull request reference. Code, and text that is
 * already a link, are left alone; the pattern is the server's own
 * (`pull-mentions.ts`), so what shows as a reference is what the agent was
 * handed.
 */

export const PULL_HREF = "ucch-pull:"

interface Node {
  type: string
  value?: string
  url?: string
  children?: Node[]
}

const PATTERN = /(?<![\w/&#])#(\d{1,7})(?![\w-])/g

function split(value: string): Node[] | null {
  PATTERN.lastIndex = 0
  if (!PATTERN.test(value)) return null
  PATTERN.lastIndex = 0
  const out: Node[] = []
  let last = 0
  for (const match of value.matchAll(PATTERN)) {
    if (Number(match[1]) <= 0) continue
    if (match.index > last) out.push({ type: "text", value: value.slice(last, match.index) })
    out.push({ type: "link", url: `${PULL_HREF}${Number(match[1])}`, children: [{ type: "text", value: match[0] }] })
    last = match.index + match[0].length
  }
  if (out.length === 0) return null
  if (last < value.length) out.push({ type: "text", value: value.slice(last) })
  return out
}

function walk(node: Node): void {
  if (!node.children || node.type === "link" || node.type === "linkReference") return
  const next: Node[] = []
  for (const child of node.children) {
    if (child.type === "text" && child.value) {
      const parts = split(child.value)
      if (parts) {
        next.push(...parts)
        continue
      }
    }
    walk(child)
    next.push(child)
  }
  node.children = next
}

export function remarkPullRefs() {
  return (tree: Node) => walk(tree)
}
