import type { FileNode } from "@/lib/files-api"

/**
 * Every file in the tree as a path from the project root, folders left out.
 *
 * For a picker over the whole project: `SPC .` wants the files, not the
 * rows, so folders and whether they are open do not come into it.
 */
export function flattenTree(tree: readonly FileNode[]): string[] {
  const out: string[] = []
  const walk = (nodes: readonly FileNode[], parent: string) => {
    for (const node of nodes) {
      const full = parent ? `${parent}/${node.name}` : node.name
      if (node.children) walk(node.children, full)
      else out.push(full)
    }
  }
  walk(tree, "")
  return out
}

/** One row of the tree as a path from the project root, folders included. */
export interface TreeEntry {
  path: string
  name: string
  kind: "file" | "folder"
}

/**
 * Every file and folder in the tree, depth-first.
 *
 * For the composer's `@` picker, where a folder is as good a thing to point
 * the agent at as a file.
 */
export function flattenEntries(tree: readonly FileNode[]): TreeEntry[] {
  const out: TreeEntry[] = []
  const walk = (nodes: readonly FileNode[], parent: string) => {
    for (const node of nodes) {
      const path = parent ? `${parent}/${node.name}` : node.name
      out.push({ path, name: node.name, kind: node.children ? "folder" : "file" })
      if (node.children) walk(node.children, path)
    }
  }
  walk(tree, "")
  return out
}

/** One row the file tree shows: a file, or a folder and whether it is open. */
export interface VisibleRow {
  path: string
  name: string
  /** How many folders deep: 0 at the root. */
  depth: number
  folder: boolean
  open: boolean
}

/**
 * The rows on screen, top to bottom: every top-level node, and the contents
 * of each open folder under it. A shut folder is one row, whatever it holds.
 *
 * The tree draws from this flat list rather than recursing over the nested
 * data, so it can mount only the rows in view: a project of tens of
 * thousands of files then costs a screenful of rows, not tens of thousands.
 */
export function visibleTreeRows(tree: readonly FileNode[], expanded: ReadonlySet<string>): VisibleRow[] {
  const out: VisibleRow[] = []
  const walk = (nodes: readonly FileNode[], parent: string, depth: number) => {
    for (const node of nodes) {
      const path = parent ? `${parent}/${node.name}` : node.name
      const folder = node.children !== undefined
      const open = folder && expanded.has(path)
      out.push({ path, name: node.name, depth, folder, open })
      if (open) walk(node.children!, path, depth + 1)
    }
  }
  walk(tree, "", 0)
  return out
}
