/**
 * A file from the workspace's Resources, open in the file view.
 *
 * The editor's tabs, buffers and saves are all keyed by one path string, so a
 * resource file gets one too: `resource://{workspace}/{store}/{key}`. No
 * project path can collide with it -- `resource:` followed by an empty folder
 * name is not a path a workspace can hold -- and the tab label, the file-type
 * icon and the preview kind still read the name off its last segment.
 */

const PREFIX = "resource://"

export interface ResourceTab {
  workspaceId: string
  storeId: string
  key: string
}

export function resourceTabPath({ workspaceId, storeId, key }: ResourceTab): string {
  return `${PREFIX}${encodeURIComponent(workspaceId)}/${encodeURIComponent(storeId)}/${key}`
}

export function isResourceTab(path: string): boolean {
  return path.startsWith(PREFIX)
}

export function parseResourceTab(path: string): ResourceTab | null {
  if (!isResourceTab(path)) return null
  const [workspace, store, ...key] = path.slice(PREFIX.length).split("/")
  if (!workspace || !store || key.length === 0 || key.join("/") === "") return null
  return { workspaceId: decodeURIComponent(workspace), storeId: decodeURIComponent(store), key: key.join("/") }
}

/** What the path bar shows for a tab: a resource reads as where it lives, not as its tab key. */
export function displayPath(path: string): string {
  const resource = parseResourceTab(path)
  return resource ? `Resources / ${resource.key}` : path
}
