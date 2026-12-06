import mammoth from "mammoth"
import { describe, expect, it } from "vitest"

import { buildDocx, imageSources } from "./docx-export"

/** Writes the document, then reads it back the way the editor opens one. */
async function roundTrip(doc: Parameters<typeof buildDocx>[0]): Promise<string> {
  const bytes = await buildDocx(doc)
  const { value } = await mammoth.convertToHtml({ buffer: Buffer.from(bytes) }, { styleMap: ["u => u"] })
  return value
}

const text = (t: string, ...marks: string[]) => ({ type: "text", text: t, marks: marks.map((type) => ({ type })) })

describe("buildDocx", () => {
  it("writes a zip a Word reader opens", async () => {
    const bytes = await buildDocx({ type: "doc", content: [] })
    expect([...bytes.slice(0, 2)]).toEqual([0x50, 0x4b])
  })

  it("keeps headings, paragraphs and emphasis", async () => {
    const html = await roundTrip({
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 2 }, content: [text("Plan")] },
        {
          type: "paragraph",
          content: [text("plain "), text("bold", "bold"), text(" "), text("slanted", "italic"), text(" "), text("under", "underline")],
        },
      ],
    })
    expect(html).toContain("<h2>Plan</h2>")
    expect(html).toContain("<strong>bold</strong>")
    expect(html).toContain("<em>slanted</em>")
    expect(html).toContain("<u>under</u>")
  })

  it("keeps lists, nested ones included", async () => {
    const item = (t: string, ...rest: object[]) => ({
      type: "listItem",
      content: [{ type: "paragraph", content: [text(t)] }, ...rest],
    })
    const html = await roundTrip({
      type: "doc",
      content: [
        { type: "bulletList", content: [item("one", { type: "bulletList", content: [item("inner")] }), item("two")] },
        { type: "orderedList", content: [item("first"), item("second")] },
      ],
    })
    expect(html).toMatch(/<ul><li>one<ul><li>inner<\/li><\/ul><\/li><li>two<\/li><\/ul>/)
    expect(html).toMatch(/<ol><li>first<\/li><li>second<\/li><\/ol>/)
  })

  it("keeps tables and web links, and drops links to anything else", async () => {
    const cell = (t: string, type = "tableCell") => ({ type, content: [{ type: "paragraph", content: [text(t)] }] })
    const html = await roundTrip({
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            { type: "tableRow", content: [cell("Name", "tableHeader"), cell("Qty", "tableHeader")] },
            { type: "tableRow", content: [cell("Apples"), cell("3")] },
          ],
        },
        {
          type: "paragraph",
          content: [
            { type: "text", text: "site", marks: [{ type: "link", attrs: { href: "https://example.com" } }] },
            { type: "text", text: " bad", marks: [{ type: "link", attrs: { href: "javascript:alert(1)" } }] },
          ],
        },
      ],
    })
    expect(html).toContain("<table>")
    expect(html).toContain("<th><p>Name</p></th>")
    expect(html).toContain("<td><p>Apples</p></td>")
    expect(html).toContain('<a href="https://example.com">site</a>')
    expect(html).not.toContain("javascript:")
  })

  it("lists the images a document needs loaded", () => {
    expect(
      imageSources({
        type: "doc",
        content: [
          { type: "image", attrs: { src: "data:a" } },
          { type: "paragraph", content: [{ type: "image", attrs: { src: "data:b" } }, { type: "image", attrs: { src: "data:a" } }] },
        ],
      }),
    ).toEqual(["data:a", "data:b"])
  })
})
