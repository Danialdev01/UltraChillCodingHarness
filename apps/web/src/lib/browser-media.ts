/**
 * The pictures and recordings a browser tool saved, from its result text.
 *
 * Every browser tool that writes one names it relative to the session's
 * checkout, under `.agent/session/` (`packages/browser/src/ops.ts`): the
 * screenshot's "Saved …", the contact sheet, the diff image, the recording.
 * The chat shows them under the call, so the person sees what the agent saw
 * without opening the file browser.
 */

/** The most a single call shows: a motion capture names many frames. */
const MAX_MEDIA = 4

// `.agent/browser/` is where they went before `.agent/session/`; older chats still name it.
const MEDIA_PATH = /\.agent\/(?:session|browser)\/[A-Za-z0-9._\/-]+?\.(?:png|jpe?g|webp|gif|webm|mp4)\b/g

/** Whether a tool is one of the browser's, by any harness's name for it (`browser_screenshot`, `mcp__omp__browser_screenshot`). */
export function isBrowserTool(name: string): boolean {
  return /(?:^|__)(?:browser_[a-z]+|video_read)$/.test(name)
}

export interface BrowserMedia {
  path: string
  kind: "image" | "video"
}

export function browserMediaOf(name: string, result: string | null, isError = false): BrowserMedia[] {
  if (!result || isError || !isBrowserTool(name)) return []
  const seen = new Set<string>()
  for (const match of result.matchAll(MEDIA_PATH)) {
    if (match[0].split("/").includes("..")) continue
    seen.add(match[0])
    if (seen.size >= MAX_MEDIA) break
  }
  return [...seen].map((path) => ({ path, kind: /\.(?:webm|mp4)$/i.test(path) ? "video" : "image" }))
}

/** Whether a Markdown media reference is a video the chat plays rather than shows. */
export function isVideoPath(src: string): boolean {
  return /\.(?:webm|mp4)(?:$|[?#])/i.test(src)
}
