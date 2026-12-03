"use client"

import * as React from "react"

import { fetchRunCheck, PROVIDERS_CHANGED } from "@/lib/providers-api"

/**
 * Why the composer cannot send in this session: it runs on its starter's own
 * subscription and they have no Claude Code, Codex or OpenRouter set up.
 * Asked again when a provider changes and when the tab comes back into view,
 * so signing in elsewhere opens the box without a reload. Null while unknown:
 * the box stays usable, and the server still refuses a send it cannot run.
 */
export function useRunCheck(threadId: string | null): string | null {
  // Kept with the session it is about, so another session never shows it and
  // a re-check of this one does not flicker the box back in meanwhile.
  const [result, setResult] = React.useState<{ threadId: string; refusal: string | null } | null>(null)
  const [generation, setGeneration] = React.useState(0)

  React.useEffect(() => {
    const bump = () => setGeneration((g) => g + 1)
    const onVisible = () => {
      if (document.visibilityState === "visible") bump()
    }
    window.addEventListener(PROVIDERS_CHANGED, bump)
    document.addEventListener("visibilitychange", onVisible)
    return () => {
      window.removeEventListener(PROVIDERS_CHANGED, bump)
      document.removeEventListener("visibilitychange", onVisible)
    }
  }, [])

  React.useEffect(() => {
    if (!threadId) return
    let live = true
    fetchRunCheck(threadId).then(
      (refusal) => live && setResult({ threadId, refusal }),
      () => {},
    )
    return () => {
      live = false
    }
  }, [threadId, generation])

  return result && result.threadId === threadId ? result.refusal : null
}
