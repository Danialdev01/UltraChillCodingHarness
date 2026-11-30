import { describe, expect, it } from "vitest"
import {
  estimateProgress,
  generatedImagePath,
  generationKind,
  imageRequest,
  pendingDocument,
  renderedDocument,
} from "./generation"

describe("generationKind", () => {
  it("knows the image and document tools by every harness's name for them", () => {
    expect(generationKind("image_generate")).toBe("image")
    expect(generationKind("mcp__omp__image_generate")).toBe("image")
    expect(generationKind("mcp:omp.image_generate")).toBe("image")
    expect(generationKind("doc_render")).toBe("document")
    expect(generationKind("bash")).toBeNull()
    expect(generationKind("browser_screenshot")).toBeNull()
  })
})

describe("generatedImagePath", () => {
  it("reads the saved picture from the result", () => {
    const result = "Generated the picture and saved it to .ucch/generated-images/5555/a-cat-smiling-1a2b3c4d.png (image/png, 12 KB)."
    expect(generatedImagePath(result)).toBe(".ucch/generated-images/5555/a-cat-smiling-1a2b3c4d.png")
  })

  it("has none for an error, Codex's own note, or a path that climbs out", () => {
    expect(generatedImagePath(".ucch/generated-images/a.png", true)).toBeNull()
    expect(generatedImagePath("Image generated. It is shown with the reply.")).toBeNull()
    expect(generatedImagePath(".ucch/generated-images/../../etc/x.png")).toBeNull()
    expect(generatedImagePath(null)).toBeNull()
  })
})

describe("documents", () => {
  it("reads what doc_render wrote", () => {
    expect(renderedDocument("Rendered docs/report.pdf (12 pages), type report.\nWarnings:\n- x")).toEqual({ path: "docs/report.pdf", format: "pdf", pages: 12 })
    expect(renderedDocument("Rendered docs/notes.docx.")).toEqual({ path: "docs/notes.docx", format: "docx", pages: null })
    expect(renderedDocument("typst: error on line 3", true)).toBeNull()
  })

  it("names the file a running render will write", () => {
    expect(pendingDocument({ source: "docs/report.md", format: "pdf", out: null })).toEqual({ name: "report.pdf", format: "pdf" })
    expect(pendingDocument({ source: "docs/report.md", format: "docx", out: "out/Final.docx" })).toEqual({ name: "Final.docx", format: "docx" })
    expect(pendingDocument(null)).toBeNull()
  })
})

describe("imageRequest", () => {
  it("reads the prompt and shape, square when none or unknown", () => {
    expect(imageRequest({ prompt: "a cat", aspect_ratio: "16:9" })).toEqual({ prompt: "a cat", aspect: "16 / 9" })
    expect(imageRequest({ prompt: "a cat", aspect_ratio: "5:7" })).toEqual({ prompt: "a cat", aspect: "1 / 1" })
    expect(imageRequest(undefined)).toEqual({ prompt: "", aspect: "1 / 1" })
  })
})

describe("estimateProgress", () => {
  it("rises with time, never reaches 100% before the result, and respects the server's reading", () => {
    const at = (ms: number, reported?: number) => estimateProgress("image", ms, reported)
    expect(at(0)).toBe(0)
    expect(at(5_000)).toBeLessThan(at(10_000))
    expect(at(18_000)).toBeGreaterThan(0.55)
    expect(at(18_000)).toBeLessThan(0.65)
    expect(at(10 * 60_000)).toBeLessThanOrEqual(0.99)
    expect(at(1_000, 0.85)).toBe(0.85)
    expect(at(1_000, 1)).toBe(0.99)
  })
})
