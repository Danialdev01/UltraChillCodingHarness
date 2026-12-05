import { describe, expect, it } from "vitest"

import { jpegsToPdf } from "./design-pdf"

const fakeJpeg = (n: number) => new Uint8Array([0xff, 0xd8, n, 0xff, 0xd9])

async function text(blob: Blob): Promise<string> {
  return new TextDecoder("latin1").decode(new Uint8Array(await blob.arrayBuffer()))
}

describe("jpegsToPdf", () => {
  it("writes one page per picture, sized from its pixels", async () => {
    const pdf = jpegsToPdf([
      { jpeg: fakeJpeg(1), width: 1080, height: 1350, pixels: { width: 2160, height: 2700 } },
      { jpeg: fakeJpeg(2), width: 96, height: 48 },
    ])
    expect(pdf.type).toBe("application/pdf")
    const body = await text(pdf)
    expect(body.startsWith("%PDF-1.4\n")).toBe(true)
    expect(body).toContain("/Count 2")
    expect(body).toContain("/MediaBox [0 0 810 1012.5]")
    expect(body).toContain("/MediaBox [0 0 72 36]")
    expect(body).toContain("/Width 2160 /Height 2700")
    expect(body).toContain("/Width 96 /Height 48")
    expect(body.trimEnd().endsWith("%%EOF")).toBe(true)
  })

  it("points every xref entry at its object", async () => {
    const body = await text(jpegsToPdf([{ jpeg: fakeJpeg(1), width: 10, height: 10 }]))
    const startxref = Number(/startxref\n(\d+)/.exec(body)![1])
    expect(body.slice(startxref, startxref + 4)).toBe("xref")
    const entries = body.slice(startxref).split("\n").slice(3)
    const used = entries.filter((line) => / n $/.test(line))
    expect(used).toHaveLength(5)
    used.forEach((line, i) => {
      const offset = Number(line.slice(0, 10))
      expect(body.slice(offset, offset + `${i + 1} 0 obj`.length)).toBe(`${i + 1} 0 obj`)
    })
  })

  it("refuses an empty document", () => {
    expect(() => jpegsToPdf([])).toThrow()
  })
})
