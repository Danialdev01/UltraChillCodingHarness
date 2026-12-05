import { DESIGN_DIR, isDesignPath } from "@ucch/protocol/plain"

import type { FileNode } from "./files-api"

/** Every design file in the tree: `designs/` and one folder down. */
export function designFiles(tree: readonly FileNode[]): string[] {
  const root = tree.find((node) => node.name === DESIGN_DIR && node.children)
  if (!root) return []
  const found: string[] = []
  for (const node of root.children ?? []) {
    if (!node.children && isDesignPath(node.name)) found.push(`${DESIGN_DIR}/${node.name}`)
    for (const child of node.children ?? []) {
      if (!child.children && isDesignPath(child.name)) found.push(`${DESIGN_DIR}/${node.name}/${child.name}`)
    }
  }
  return found.sort()
}
