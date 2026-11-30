/**
 * Calls that make something the person asked for -- a picture
 * (`image_generate`) or a document (`doc_render`) -- drawn in the chat as a
 * card rather than folded into the turn's work: a placeholder with a
 * percentage while it runs, the picture or the file when it is done.
 *
 * Every harness names the tool its own way (`image_generate`,
 * `mcp__omp__image_generate`, `mcp:omp.image_generate`); the card is the same.
 */
import { GENERATED_IMAGES_DIR, IMAGE_ASPECT_RATIOS } from "@ucch/protocol/plain"

export type GenerationKind = "image" | "document"

/** The tool's own name, without the harness's MCP prefix. */
function baseName(name: string): string {
  return name.split(/__|[.:]/).at(-1) ?? name
}

export function generationKind(name: string): GenerationKind | null {
  const base = baseName(name)
  if (base === "image_generate") return "image"
  if (base === "doc_render") return "document"
  return null
}

const IMAGE_PATH = new RegExp(
  `${GENERATED_IMAGES_DIR.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}/[A-Za-z0-9._/-]+?\\.(?:png|jpe?g|webp|gif)\\b`,
)

/** The picture a finished `image_generate` saved, from its result text; null for none (Codex appends its own to the reply). */
export function generatedImagePath(result: string | null, isError = false): string | null {
  if (!result || isError) return null
  const match = IMAGE_PATH.exec(result)
  if (!match || match[0].split("/").includes("..")) return null
  return match[0]
}

export interface RenderedDocument {
  path: string
  format: string
  pages: number | null
}

/** What a finished `doc_render` wrote: "Rendered docs/report.pdf (12 pages), type report." */
export function renderedDocument(result: string | null, isError = false): RenderedDocument | null {
  if (!result || isError) return null
  const match = /^Rendered (\S.*?\.(pdf|docx|html))(?: \((\d+) pages?\))?(?:[,.]|$)/m.exec(result)
  if (!match || match[1]!.split("/").includes("..")) return null
  return { path: match[1]!, format: match[2]!, pages: match[3] ? Number(match[3]) : null }
}

/** The document a running `doc_render` will write, from its input: the name the card shows. */
export function pendingDocument(input: unknown): { name: string; format: string } | null {
  if (!input || typeof input !== "object") return null
  const { source, format, out } = input as { source?: unknown; format?: unknown; out?: unknown }
  if (typeof format !== "string") return null
  const path = typeof out === "string" && out ? out : typeof source === "string" ? source.replace(/\.[^./]+$/, `.${format}`) : null
  return { name: path?.split("/").at(-1) ?? `document.${format}`, format }
}

/** A picture's prompt and shape, from the call's input. */
export function imageRequest(input: unknown): { prompt: string; aspect: string } {
  const value = (input && typeof input === "object" ? input : {}) as { prompt?: unknown; aspect_ratio?: unknown }
  const prompt = typeof value.prompt === "string" ? value.prompt : ""
  const ratio = typeof value.aspect_ratio === "string" && (IMAGE_ASPECT_RATIOS as readonly string[]).includes(value.aspect_ratio) ? value.aspect_ratio : "1:1"
  return { prompt, aspect: ratio.replace(":", " / ") }
}

/** How long each usually takes, for the estimate: an image model's answer, a Typst or LibreOffice render. */
const EXPECTED_MS: Record<GenerationKind, number> = { image: 18_000, document: 25_000 }

/**
 * The percentage shown while a call runs. Neither an image model nor a
 * renderer says how far it has got, so the card eases towards 95% over the
 * usual time -- about 60% at the usual time, 90% at three times it --
 * never below what the server last reported, and never 100% before the
 * result arrives.
 */
export function estimateProgress(kind: GenerationKind, elapsedMs: number, reported = 0): number {
  const eased = 0.95 * (1 - Math.exp(-Math.max(0, elapsedMs) / EXPECTED_MS[kind]))
  return Math.min(0.99, Math.max(eased, reported))
}
