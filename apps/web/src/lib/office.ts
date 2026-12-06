/**
 * Word and Excel documents in the file editor.
 *
 * Both are zips of XML, so neither goes through the text editor's path: the
 * bytes are fetched whole (the tree's Download URL, which serves any file as
 * an attachment) and saved whole (`PUT file/bytes`). The version that guards
 * a save is computed here the way the server computes `contentVersion` --
 * the first 16 hex digits of the bytes' SHA-1 -- so a document the agent
 * rewrote since it was opened is refused rather than overwritten.
 */

import { extensionOf } from "@ucch/protocol/plain"

import { downloadUrl } from "./files-api"
import { projectApiUrl, type ProjectTarget } from "./project-target"

export type OfficeKind = "word" | "excel"

/**
 * Which Office editor opens this file, or null. Only the current XML formats:
 * the legacy binary `.doc` and `.xls` are another format entirely.
 */
export function officeKindFor(path: string): OfficeKind | null {
  switch (extensionOf(path)) {
    case "docx":
      return "word"
    case "xlsx":
      return "excel"
    default:
      return null
  }
}

export function isOfficeFile(path: string): boolean {
  return officeKindFor(path) !== null
}

/** The server's `contentVersion` of these bytes, or null where the browser cannot hash (an insecure origin). */
export async function bytesVersion(bytes: ArrayBuffer): Promise<string | null> {
  if (typeof crypto === "undefined" || !crypto.subtle) return null
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", bytes))
  let hex = ""
  for (const byte of digest) hex += byte.toString(16).padStart(2, "0")
  return hex.slice(0, 16)
}

/** A document's bytes and the version naming them. */
export async function fetchOfficeFile(
  target: ProjectTarget,
  path: string,
  signal?: AbortSignal,
): Promise<{ bytes: ArrayBuffer; version: string | null }> {
  const response = await fetch(downloadUrl(target, path), { credentials: "include", cache: "no-store", signal })
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string }
    throw new Error(body.error ?? "Could not open the file.")
  }
  const bytes = await response.arrayBuffer()
  return { bytes, version: await bytesVersion(bytes) }
}

/** A save refused because the document changed, or was deleted, since it was opened. */
export class OfficeConflictError extends Error {
  constructor(
    message: string,
    readonly deleted: boolean,
  ) {
    super(message)
    this.name = "OfficeConflictError"
  }
}

/** Saves a document's bytes, over `ifVersion` when there is one. Resolves with the new version. */
export async function saveOfficeFile(
  target: ProjectTarget,
  path: string,
  bytes: ArrayBuffer | Uint8Array,
  ifVersion: string | null,
): Promise<string | null> {
  const response = await fetch(
    projectApiUrl(target, "file/bytes", { path, ...(ifVersion ? { ifVersion } : {}) }),
    {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      credentials: "include",
      body: bytes as BodyInit,
    },
  )
  if (response.status === 409) {
    const body = (await response.json().catch(() => ({}))) as { error?: string; deleted?: boolean }
    throw new OfficeConflictError(body.error ?? "This file was changed elsewhere.", Boolean(body.deleted))
  }
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string }
    throw new Error(body.error ?? "Could not save the file.")
  }
  return ((await response.json()) as { version?: string }).version ?? null
}

/** "A", "B", ... "Z", "AA": a spreadsheet column's letters from its 1-based number. */
export function columnLetters(column: number): string {
  let out = ""
  let n = column
  while (n > 0) {
    const rem = (n - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}
