"use client"

/**
 * Office and PDF files in Collabora Online, when the server has one
 * (Settings → Admin → Integrations, or `COLLABORA_URL`).
 *
 * The server is the WOPI host (`apps/server/src/wopi.ts`): it hands the
 * browser the editor's URL and an access token, the browser posts the token
 * to that URL in an iframe, and Collabora reads and saves the file through
 * the server.
 */

import { useQuery } from "@tanstack/react-query"
import { extensionOf } from "@ucch/protocol/plain"

import { projectApiUrl, type ProjectTarget } from "./project-target"
import { qk } from "./query-keys"
import { fetchServerIntegrations } from "./workspace-api"

/** What Collabora opens: the server's `COLLABORA_EXTENSIONS`. */
const COLLABORA_EXTENSIONS = new Set(["doc", "docx", "odt", "rtf", "xls", "xlsx", "ods", "ppt", "pptx", "odp", "pdf"])

export function isCollaboraFile(path: string): boolean {
  return COLLABORA_EXTENSIONS.has(extensionOf(path) ?? "")
}

/** The label the path bar shows for a Collabora document. */
export function collaboraLabel(path: string): string {
  switch (extensionOf(path)) {
    case "doc":
    case "docx":
    case "odt":
    case "rtf":
      return "Document"
    case "xls":
    case "xlsx":
    case "ods":
      return "Spreadsheet"
    case "ppt":
    case "pptx":
    case "odp":
      return "Presentation"
    default:
      return "PDF"
  }
}

/** Whether Office files open in Collabora; `loaded` tells "none" from "not known yet". */
export function useCollabora(): { enabled: boolean; loaded: boolean } {
  const query = useQuery({
    queryKey: qk.serverIntegrations,
    queryFn: fetchServerIntegrations,
    staleTime: 5 * 60_000,
  })
  return {
    enabled: Boolean(query.data?.collabora?.enabled),
    loaded: query.isSuccess || query.isError,
  }
}

export interface CollaboraEditor {
  /** Collabora's editor page, with this file's `WOPISrc`. */
  url: string
  accessToken: string
  /** When the token ends, ms since the epoch. */
  accessTokenTtl: number
}

export async function fetchCollaboraEditor(
  target: ProjectTarget,
  path: string,
  signal?: AbortSignal,
): Promise<CollaboraEditor> {
  const lang = typeof navigator === "undefined" ? "en" : navigator.language
  const response = await fetch(projectApiUrl(target, "collabora", { path, lang }), {
    credentials: "include",
    cache: "no-store",
    signal,
  })
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string }
    throw new Error(body.error ?? "Could not open the document in Collabora.")
  }
  return (await response.json()) as CollaboraEditor
}
