/**
 * What the Design view needs to get a design out as a file: its HTML parts
 * and images as inline data, the parts drawn by the server's browser, and
 * the file handed to the person.
 */

import { prepareDesignHtml } from "./design-html"
import { fetchFileVersion, rawFileUrl } from "./files-api"
import { projectApiUrl, type ProjectTarget } from "./project-target"

export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
}

/** A worktree path as the API wants it: no leading `./` or `/`. */
export const worktreePath = (src: string) => src.replace(/^\.?\//, "")

/** An HTML part's document, with its local assets inlined, ready for a sandboxed frame or a snapshot. */
export async function loadDesignHtml(target: ProjectTarget, src: string): Promise<string> {
  const path = worktreePath(src)
  const { content } = await fetchFileVersion(target, path)
  return prepareDesignHtml(content, path, async (asset) => {
    const response = await fetch(rawFileUrl(target, asset), { credentials: "include" })
    return response.ok ? blobToDataUrl(await response.blob()) : null
  })
}

/** An image of the design, a worktree path or a URL, as a data URL an export can embed. */
export async function imageDataUrl(target: ProjectTarget, src: string): Promise<string> {
  if (/^data:/i.test(src)) return src
  const url = /^https?:/i.test(src) ? src : rawFileUrl(target, worktreePath(src))
  const response = await fetch(url, /^https?:/i.test(src) ? {} : { credentials: "include" })
  if (!response.ok) throw new Error(`Could not load ${src}`)
  return blobToDataUrl(await response.blob())
}

/** An HTML part drawn at `width`×`height` by the server's browser, as a PNG data URL. */
export async function snapshotDesignHtml(target: ProjectTarget, src: string, width: number, height: number, pixelRatio: number): Promise<string> {
  const html = await loadDesignHtml(target, src)
  const response = await fetch(projectApiUrl(target, "design/snapshot"), {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ html, width, height, pixelRatio }),
  })
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string }
    throw new Error(body.error ?? `Could not draw ${src} (${response.status}).`)
  }
  return blobToDataUrl(await response.blob())
}

/** Hands `blob` to the person as a download named `name`. */
export function downloadBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob)
  try {
    const link = document.createElement("a")
    link.href = url
    link.download = name
    document.body.append(link)
    link.click()
    link.remove()
  } finally {
    // After the click has handed the file to the browser.
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
  }
}

/** "Spring sale!" → "spring-sale"; something, always. */
export function exportFileName(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
  return slug || "design"
}
