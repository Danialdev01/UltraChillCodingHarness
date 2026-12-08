import { describe, expect, it } from "vitest"
import { thumbKindOf } from "./attachment-thumb"

describe("thumbKindOf", () => {
  it("gives images, PDFs and Word files a preview tile", () => {
    expect(thumbKindOf("shot.PNG")).toBe("image")
    expect(thumbKindOf("photo.jpeg")).toBe("image")
    expect(thumbKindOf("certificate.pdf")).toBe("pdf")
    expect(thumbKindOf("letter.docx")).toBe("word")
    expect(thumbKindOf("old.doc")).toBe("word")
  })

  it("leaves everything else to the plain chip", () => {
    expect(thumbKindOf("data.csv")).toBeNull()
    expect(thumbKindOf("notes.md")).toBeNull()
    expect(thumbKindOf("archive.zip")).toBeNull()
    expect(thumbKindOf("README")).toBeNull()
  })
})
