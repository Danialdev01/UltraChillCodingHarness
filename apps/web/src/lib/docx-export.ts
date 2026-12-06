/**
 * A Word document written from the file editor's rich-text document.
 *
 * The editor holds a Tiptap document (headings, paragraphs, emphasis, links,
 * lists, tables, images, quotes, code), and this writes it out as a .docx
 * with the `docx` library. It is a rebuild, not a patch: what the editor has
 * no notion of -- page setup, headers and footers, comments, tracked
 * changes, custom styles -- is not in the file it writes. The editor says
 * so before anything is saved.
 */

import {
  AlignmentType,
  BorderStyle,
  Document,
  ExternalHyperlink,
  HeadingLevel,
  ImageRun,
  LevelFormat,
  Packer,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
  type ParagraphChild,
} from "docx"
import type { JSONContent } from "@tiptap/core"

/** An image's bytes and size, looked up by its `src`. */
export interface DocxImage {
  data: Uint8Array
  type: "png" | "jpg" | "gif" | "bmp"
  width: number
  height: number
}

/** The widest an image is laid out, in pixels: about the text width of a page. */
const MAX_IMAGE_WIDTH = 600

const HEADINGS = [
  HeadingLevel.HEADING_1,
  HeadingLevel.HEADING_2,
  HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4,
  HeadingLevel.HEADING_5,
  HeadingLevel.HEADING_6,
] as const

const ORDERED = "ucch-ordered"

/** Every `src` of an image in the document, for the caller to load before `buildDocx`. */
export function imageSources(doc: JSONContent): string[] {
  const out = new Set<string>()
  const walk = (node: JSONContent) => {
    if (node.type === "image" && typeof node.attrs?.src === "string") out.add(node.attrs.src)
    node.content?.forEach(walk)
  }
  walk(doc)
  return [...out]
}

interface Context {
  images: ReadonlyMap<string, DocxImage>
  /** Each ordered list restarts its numbering: one numbering instance per list. */
  nextList: number
}

/** The document as a .docx's bytes. */
export async function buildDocx(
  doc: JSONContent,
  images: ReadonlyMap<string, DocxImage> = new Map(),
): Promise<Uint8Array> {
  const context: Context = { images, nextList: 0 }
  const children = blocks(doc.content ?? [], context, 0)
  const document = new Document({
    numbering: {
      config: [
        {
          reference: ORDERED,
          levels: Array.from({ length: 9 }, (_, level) => ({
            level,
            format: [LevelFormat.DECIMAL, LevelFormat.LOWER_LETTER, LevelFormat.LOWER_ROMAN][level % 3]!,
            text: `%${level + 1}.`,
            alignment: AlignmentType.START,
            style: { paragraph: { indent: { left: 720 * (level + 1), hanging: 360 } } },
          })),
        },
      ],
    },
    sections: [{ children: children.length > 0 ? children : [new Paragraph({})] }],
  })
  const buffer = await Packer.toArrayBuffer(document)
  return new Uint8Array(buffer)
}

type Block = Paragraph | Table

interface ListPlacement {
  kind: "bullet" | "ordered"
  level: number
  instance: number
}

function blocks(nodes: readonly JSONContent[], context: Context, quote: number, list?: ListPlacement): Block[] {
  const out: Block[] = []
  for (const node of nodes) out.push(...block(node, context, quote, list))
  return out
}

function block(node: JSONContent, context: Context, quote: number, list?: ListPlacement): Block[] {
  const indent = quote > 0 ? { left: 720 * quote } : undefined
  const quoteBorder =
    quote > 0 ? { left: { style: BorderStyle.SINGLE, size: 12, color: "BBBBBB", space: 8 } } : undefined
  const listProps = list
    ? list.kind === "bullet"
      ? { bullet: { level: list.level } }
      : { numbering: { reference: ORDERED, level: list.level, instance: list.instance } }
    : {}

  switch (node.type) {
    case "paragraph":
      return [new Paragraph({ children: inline(node.content ?? [], context), indent, border: quoteBorder, ...listProps })]
    case "heading": {
      const level = Math.min(6, Math.max(1, Number(node.attrs?.level ?? 1)))
      return [new Paragraph({ heading: HEADINGS[level - 1], children: inline(node.content ?? [], context), indent })]
    }
    case "blockquote":
      return blocks(node.content ?? [], context, quote + 1, list)
    case "codeBlock": {
      const lines = textOf(node).split("\n")
      return [
        new Paragraph({
          indent,
          shading: { type: ShadingType.CLEAR, fill: "F2F2F2", color: "auto" },
          children: lines.map(
            (line, i) => new TextRun({ text: line, font: "Consolas", size: 20, break: i > 0 ? 1 : undefined }),
          ),
        }),
      ]
    }
    case "horizontalRule":
      return [
        new Paragraph({
          border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: "999999", space: 1 } },
          children: [],
        }),
      ]
    case "bulletList":
    case "orderedList": {
      const kind = node.type === "bulletList" ? "bullet" : "ordered"
      const level = list ? Math.min(8, list.level + 1) : 0
      // A nested ordered list keeps its parent's instance, so its levels count on together.
      const instance = kind === "ordered" ? (list?.kind === "ordered" ? list.instance : ++context.nextList) : 0
      const out: Block[] = []
      for (const item of node.content ?? []) {
        let first = true
        for (const child of item.content ?? []) {
          if (child.type === "bulletList" || child.type === "orderedList") {
            out.push(...block(child, context, quote, { kind, level, instance }))
          } else if (first) {
            out.push(...block(child, context, quote, { kind, level, instance }))
            first = false
          } else {
            // A second paragraph in one item: indented with it, without a marker of its own.
            out.push(
              child.type === "paragraph"
                ? new Paragraph({ children: inline(child.content ?? [], context), indent: { left: 720 * (level + 1 + quote) } })
                : block(child, context, quote)[0] ?? new Paragraph({}),
            )
          }
        }
      }
      return out
    }
    case "taskList":
      return (node.content ?? []).flatMap((item) => {
        const done = Boolean(item.attrs?.checked)
        const [first, ...rest] = item.content ?? []
        const head = first
          ? new Paragraph({
              indent,
              children: [new TextRun({ text: done ? "☒ " : "☐ " }), ...inline(first.content ?? [], context)],
            })
          : null
        return [...(head ? [head] : []), ...blocks(rest, context, quote)]
      })
    case "table":
      return [table(node, context)]
    case "image": {
      const run = imageRun(node, context)
      return run ? [new Paragraph({ children: [run], indent })] : []
    }
    default:
      // Something the writer does not know: its text, rather than nothing.
      if (node.content) return blocks(node.content, context, quote, list)
      return []
  }
}

function table(node: JSONContent, context: Context): Table {
  const rows = (node.content ?? []).map((row) => {
    const cells = (row.content ?? []).map((cell) => {
      const header = cell.type === "tableHeader"
      const content = blocks(cell.content ?? [], context, 0)
      return new TableCell({
        columnSpan: Number(cell.attrs?.colspan ?? 1) || 1,
        rowSpan: Number(cell.attrs?.rowspan ?? 1) || 1,
        shading: header ? { type: ShadingType.CLEAR, fill: "F2F2F2", color: "auto" } : undefined,
        children: content.length > 0 ? content : [new Paragraph({})],
      })
    })
    return new TableRow({
      children: cells,
      // Left out rather than false: a written `false` reads as a header row in some readers.
      tableHeader: (row.content ?? []).every((cell) => cell.type === "tableHeader") || undefined,
    })
  })
  return new Table({ rows, width: { size: 100, type: WidthType.PERCENTAGE } })
}

function imageRun(node: JSONContent, context: Context): ImageRun | null {
  const src = node.attrs?.src
  const image = typeof src === "string" ? context.images.get(src) : undefined
  if (!image) return null
  const scale = image.width > MAX_IMAGE_WIDTH ? MAX_IMAGE_WIDTH / image.width : 1
  return new ImageRun({
    type: image.type,
    data: image.data,
    transformation: { width: Math.round(image.width * scale), height: Math.round(image.height * scale) },
    altText: node.attrs?.alt ? { name: String(node.attrs.alt), description: String(node.attrs.alt), title: String(node.attrs.alt) } : undefined,
  })
}

/** A block's text runs: text under its marks, links, line breaks, inline images. */
function inline(nodes: readonly JSONContent[], context: Context): ParagraphChild[] {
  const out: ParagraphChild[] = []
  for (const node of nodes) {
    if (node.type === "hardBreak") {
      out.push(new TextRun({ text: "", break: 1 }))
      continue
    }
    if (node.type === "image") {
      const run = imageRun(node, context)
      if (run) out.push(run)
      continue
    }
    if (node.type !== "text" || !node.text) continue
    const marks = new Map((node.marks ?? []).map((mark) => [mark.type, mark]))
    const href = marks.get("link")?.attrs?.href
    const link = typeof href === "string" && safeLink(href) ? href : null
    const run = new TextRun({
      text: node.text,
      bold: marks.has("bold") || undefined,
      italics: marks.has("italic") || undefined,
      // A link is coloured, not underlined: an underline would come back as
      // an underline mark of its own the next time the document is opened.
      underline: marks.has("underline") ? {} : undefined,
      strike: marks.has("strike") || undefined,
      font: marks.has("code") ? "Consolas" : undefined,
      color: link ? "0563C1" : undefined,
      highlight: marks.has("highlight") ? "yellow" : undefined,
    })
    out.push(link ? new ExternalHyperlink({ link, children: [run] }) : run)
  }
  return out
}

/** Links worth keeping in a document someone will click through: the web and mail. */
function safeLink(href: string): boolean {
  return /^(https?:|mailto:)/i.test(href)
}

function textOf(node: JSONContent): string {
  if (node.text) return node.text
  return (node.content ?? []).map(textOf).join("")
}
