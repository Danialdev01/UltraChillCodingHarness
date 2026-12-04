/**
 * The composer's `#` picker: pull requests by number or title. What goes in
 * the draft is `#123` -- the server reads the numbers a message names and
 * hands the agent those pull requests (`pull-mentions.ts` on the server),
 * and the chat shows a card for each on hover.
 *
 * Pure, like `file-mention.ts`.
 */

import type { PullSummary } from "@/lib/pulls-api"

export interface PullMention {
  /** Index of the `#`. */
  start: number
  /** What has been typed after it, up to the caret. */
  query: string
}

/**
 * The `#word` the caret is at the end of. The `#` must open a word, so a
 * colour, an anchor or `C#` does not open the menu; a `# ` heading closes it
 * at the space.
 */
export function pullMentionAt(text: string, caret: number): PullMention | null {
  let i = caret - 1
  while (i >= 0 && !/\s/.test(text[i]!)) {
    if (text[i] === "#") {
      if (i > 0 && !/\s/.test(text[i - 1]!)) return null
      const query = text.slice(i + 1, caret)
      // `##` is a heading being typed, not a mention.
      if (query.includes("#")) return null
      return { start: i, query }
    }
    i--
  }
  return null
}

/** The pull requests `query` could mean: a number's prefix first, then title words; open ones first. */
export function rankPulls(pulls: readonly PullSummary[], query: string, limit = 20): PullSummary[] {
  const q = query.trim().toLowerCase()
  const scored = pulls.flatMap((pull) => {
    let score: number
    if (!q) score = 1
    else if (String(pull.number) === q) score = 100
    else if (String(pull.number).startsWith(q)) score = 50
    else if (pull.title.toLowerCase().includes(q) || pull.head.toLowerCase().includes(q)) score = 10
    else return []
    return [{ pull, score: score + (pull.state === "open" ? 0.5 : 0) }]
  })
  return scored
    .sort((a, b) => b.score - a.score || (b.pull.updatedAt ?? "").localeCompare(a.pull.updatedAt ?? ""))
    .slice(0, limit)
    .map((entry) => entry.pull)
}

/** The draft with the `#word` replaced by `#123 `, the caret after the space. */
export function insertPullMention(text: string, mention: PullMention, caret: number, number: number): { text: string; caret: number } {
  const token = `#${number}`
  const after = text.slice(caret)
  const spaced = after.startsWith(" ") ? after : ` ${after}`
  return { text: text.slice(0, mention.start) + token + spaced, caret: mention.start + token.length + 1 }
}

/** Splits text into plain runs and `#123` references, the way the server reads them. */
export function splitPullRefs(text: string): (string | { number: number; text: string })[] {
  const out: (string | { number: number; text: string })[] = []
  const pattern = /(?<![\w/&#])#(\d{1,7})(?![\w-])/g
  let last = 0
  for (const match of text.matchAll(pattern)) {
    const n = Number(match[1])
    if (n <= 0) continue
    if (match.index > last) out.push(text.slice(last, match.index))
    out.push({ number: n, text: match[0] })
    last = match.index + match[0].length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}
