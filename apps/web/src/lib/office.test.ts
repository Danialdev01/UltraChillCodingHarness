import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"

import { bytesVersion, columnLetters, officeKindFor } from "./office"

describe("officeKindFor", () => {
  it("opens .docx in the Word editor and .xlsx in the Excel one", () => {
    expect(officeKindFor("docs/Report.DOCX")).toBe("word")
    expect(officeKindFor("data/book.xlsx")).toBe("excel")
  })

  it("leaves the legacy binary formats and everything else alone", () => {
    for (const name of ["old.doc", "old.xls", "notes.txt", "xlsx", ".docx"]) expect(officeKindFor(name), name).toBeNull()
  })
})

describe("bytesVersion", () => {
  it("matches the server's contentVersion", async () => {
    const bytes = new Uint8Array([0x50, 0x4b, 3, 4, 0, 255])
    const server = createHash("sha1").update(bytes).digest("hex").slice(0, 16)
    expect(await bytesVersion(bytes.buffer)).toBe(server)
  })
})

describe("columnLetters", () => {
  it("names columns the way a spreadsheet does", () => {
    expect([1, 26, 27, 52, 53, 702, 703].map(columnLetters)).toEqual(["A", "Z", "AA", "AZ", "BA", "ZZ", "AAA"])
  })
})
