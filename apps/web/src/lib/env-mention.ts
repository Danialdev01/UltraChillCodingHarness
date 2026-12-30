/**
 * Environment variables in the composer's `@` menu.
 *
 * `@` offers "Environment variables", which types `@{ENV-` and turns the
 * same menu into the list of names; picking one completes the reference,
 * `@{ENV-NAME}`. Names only: no value ever reaches the composer.
 *
 * Pure, like `file-mention.ts`.
 */

import { formatEnvRef, isEnvRefName } from "@ucch/protocol/plain"
import type { EnvVar } from "@/lib/env-api"
import type { Mention } from "@/lib/file-mention"

/** What is typed of a variable's name inside an open `@{ENV-…`, or null anywhere else. */
export function envQueryOf(mention: Mention): string | null {
  const match = /^\{(?:E(?:N(?:V(?:-(.*))?)?)?)?$/i.exec(mention.query)
  return match ? (match[1] ?? "") : null
}

/** Whether a plain `@word` could be asking for the variables entry itself. */
export function matchesEnvEntry(query: string): boolean {
  const q = query.toLowerCase()
  return "environment variables".startsWith(q) || "variables".startsWith(q) || "secrets".startsWith(q)
}

/** The variables a query finds, by name or tag: names that start with it first. */
export function matchEnvVars(vars: readonly EnvVar[], query: string): EnvVar[] {
  const q = query.toLowerCase()
  if (!q) return [...vars]
  const rank = (v: EnvVar) => {
    const name = v.name.toLowerCase()
    if (name.startsWith(q)) return 0
    if (name.includes(q)) return 1
    return v.tags.some((tag) => tag.toLowerCase().includes(q)) ? 2 : 3
  }
  return vars.filter((v) => rank(v) < 3).sort((a, b) => rank(a) - rank(b))
}

/** Why a variable cannot be picked, or null: its name cannot be written, or two share it. */
export function envVarProblem(variable: EnvVar, vars: readonly EnvVar[]): string | null {
  if (!isEnvRefName(variable.name)) return "Rename to use: letters, digits, _ . and - only"
  if (vars.filter((v) => v.name === variable.name).length > 1) return "Rename to use: two have this name"
  return null
}

/** The draft with the open list's `@{ENV-` in place of the `@word`. */
export function openEnvList(text: string, mention: Mention, caret: number): { text: string; caret: number } {
  const token = "@{ENV-"
  return { text: text.slice(0, mention.start) + token + text.slice(caret), caret: mention.start + token.length }
}

/** The draft with the mention replaced by a variable's reference. */
export function insertEnvMention(text: string, mention: Mention, caret: number, name: string): { text: string; caret: number } {
  const token = `${formatEnvRef(name)} `
  const after = text.slice(caret).replace(/^\}? ?/, "")
  return { text: text.slice(0, mention.start) + token + after, caret: mention.start + token.length }
}
