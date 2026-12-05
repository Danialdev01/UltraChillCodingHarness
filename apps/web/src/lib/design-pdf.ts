/**
 * A PDF of whole-page pictures: one page per JPEG, each page the picture's
 * own size. All a design export needs, so no PDF library is loaded for it --
 * a JPEG goes into a PDF as it is (`/DCTDecode`), with no re-encoding.
 */

export interface PdfPage {
  jpeg: Uint8Array
  /** The page's size in CSS pixels (96 to the inch). */
  width: number
  height: number
  /** The JPEG's own size, when it is drawn sharper than the page (a pixel ratio): the page's size otherwise. */
  pixels?: { width: number; height: number }
}

/** CSS pixels to PDF points. */
const PT_PER_PX = 72 / 96

export function jpegsToPdf(pages: readonly PdfPage[]): Blob {
  if (pages.length === 0) throw new Error("A PDF needs at least one page.")
  const encoder = new TextEncoder()
  const chunks: Uint8Array[] = []
  let length = 0
  const offsets: number[] = []
  const push = (part: string | Uint8Array) => {
    const bytes = typeof part === "string" ? encoder.encode(part) : part
    chunks.push(bytes)
    length += bytes.length
  }
  const object = (id: number, body: string, stream?: Uint8Array) => {
    offsets[id] = length
    push(`${id} 0 obj\n${body}\n`)
    if (stream) {
      push("stream\n")
      push(stream)
      push("\nendstream\n")
    }
    push("endobj\n")
  }

  // 1: catalog, 2: page tree, then per page: page, picture, drawing.
  const pageId = (i: number) => 3 + i * 3
  // The binary comment marks the file as binary for tools that guess.
  push("%PDF-1.4\n%âãÏÓ\n")
  object(1, "<< /Type /Catalog /Pages 2 0 R >>")
  object(2, `<< /Type /Pages /Kids [${pages.map((_, i) => `${pageId(i)} 0 R`).join(" ")}] /Count ${pages.length} >>`)
  pages.forEach((page, i) => {
    const id = pageId(i)
    const w = round(page.width * PT_PER_PX)
    const h = round(page.height * PT_PER_PX)
    const draw = encoder.encode(`q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q`)
    object(id, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Im0 ${id + 1} 0 R >> >> /Contents ${id + 2} 0 R >>`)
    object(
      id + 1,
      `<< /Type /XObject /Subtype /Image /Width ${Math.round(page.pixels?.width ?? page.width)} /Height ${Math.round(page.pixels?.height ?? page.height)} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.jpeg.length} >>`,
      page.jpeg,
    )
    object(id + 2, `<< /Length ${draw.length} >>`, draw)
  })

  const count = 3 + pages.length * 3
  const xref = length
  push(`xref\n0 ${count}\n0000000000 65535 f \n`)
  for (let id = 1; id < count; id++) push(`${String(offsets[id]).padStart(10, "0")} 00000 n \n`)
  push(`trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`)
  return new Blob(chunks as BlobPart[], { type: "application/pdf" })
}

function round(n: number): number {
  return Math.round(n * 100) / 100
}
