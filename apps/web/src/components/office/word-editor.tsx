"use client"

import * as React from "react"
import { DOMParser as EditorDOMParser } from "@tiptap/pm/model"
import { EditorContent, useEditor } from "@tiptap/react"
import StarterKit from "@tiptap/starter-kit"
import Image from "@tiptap/extension-image"
import { TableKit } from "@tiptap/extension-table"

import { Button } from "@/components/ui/button"
import { buildDocx, imageSources, type DocxImage } from "@/lib/docx-export"

import { OfficeLoading, type OfficeEditorProps } from "./office-file"

const extensions = [
  StarterKit.configure({ link: { openOnClick: false } }),
  Image.configure({ allowBase64: true }),
  TableKit,
]

export default function WordEditor({ bytes, onSave, saving }: OfficeEditorProps) {
  const [previewBytes, setPreviewBytes] = React.useState<ArrayBuffer | Uint8Array>(bytes)
  const [editing, setEditing] = React.useState(false)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [dirty, setDirty] = React.useState(false)
  const [imported, setImported] = React.useState(false)
  const editor = useEditor({ extensions, immediatelyRender: false, onUpdate: () => setDirty(true) })
  React.useEffect(() => editor?.setEditable(editing && !saving, false), [editor, editing, saving])

  const edit = async () => {
    if (!editor || loading) return
    if (imported) {
      setEditing(true)
      return
    }
    setLoading(true)
    setError(null)
    try {
      const { default: mammoth } = await import("mammoth")
      const { value } = await mammoth.convertToHtml({ arrayBuffer: bytes }, { externalFileAccess: false })
      const content = await sanitizeWordHtml(value)
      editor.commands.setContent(EditorDOMParser.fromSchema(editor.schema).parse(content).toJSON(), { emitUpdate: false })
      setImported(true)
      setEditing(true)
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error))
    } finally {
      setLoading(false)
    }
  }

  const save = async () => {
    if (!editor || !dirty || saving) return
    let exported: Uint8Array | undefined
    if (await onSave(async () => {
      const doc = editor.getJSON()
      const images = new Map(await Promise.all(imageSources(doc).map(async (src) => [src, await readImage(src)] as const)))
      exported = await buildDocx(doc, images)
      return exported
    }) && exported) {
      setPreviewBytes(exported)
      setDirty(false)
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" onKeyDown={(event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
        event.preventDefault()
        if (editing) void save()
      }
    }}>
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-b px-3 py-1">
        {editing ? (
          <>
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>Preview</Button>
            <Button size="sm" variant="ghost" disabled={saving} aria-label="Bold" onMouseDown={(event) => event.preventDefault()} onClick={() => editor?.chain().focus().toggleBold().run()}><b>B</b></Button>
            <Button size="sm" variant="ghost" disabled={saving} aria-label="Italic" onMouseDown={(event) => event.preventDefault()} onClick={() => editor?.chain().focus().toggleItalic().run()}><i>I</i></Button>
            <Button size="sm" variant="ghost" disabled={saving} onClick={() => editor?.chain().focus().toggleHeading({ level: 2 }).run()}>Heading</Button>
            <Button size="sm" variant="ghost" disabled={saving} onClick={() => editor?.chain().focus().toggleBulletList().run()}>Bullets</Button>
            <Button size="sm" variant="outline" className="ml-auto" disabled={!dirty || saving} onClick={() => void save()}>{saving ? "Saving…" : "Save"}</Button>
          </>
        ) : (
          <Button size="sm" variant="outline" disabled={!editor || loading} onClick={() => void edit()}>
            {loading ? "Preparing editor…" : dirty ? "Resume editing" : "Edit document"}
          </Button>
        )}
      </div>
      {error && <p role="alert" className="text-destructive px-4 py-2 text-sm">{error}</p>}
      {editing ? (
        <>
          <p className="text-muted-foreground border-b px-4 py-2 text-xs">
            Saving rebuilds the Word file with basic formatting. Advanced layout, headers, footers, comments and tracked changes can be lost.
          </p>
          <div className="min-h-0 flex-1 overflow-auto px-4 py-6">
            <EditorContent editor={editor} className="ucch-note-editor mx-auto max-w-3xl" />
          </div>
        </>
      ) : (
        <>
          {dirty && <p className="text-muted-foreground border-b px-4 py-2 text-xs">Showing the saved document. Your edits are still open.</p>}
          <WordPreview bytes={previewBytes} />
        </>
      )}
    </div>
  )
}

function WordPreview({ bytes }: { bytes: ArrayBuffer | Uint8Array }) {
  const [result, setResult] = React.useState<{ bytes: typeof bytes; html?: string; error?: string }>()
  React.useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const { renderAsync } = await import("docx-preview")
        const body = document.createElement("div")
        const styles = document.createElement("div")
        await renderAsync(bytes, body, styles, { useBase64URL: true, renderAltChunks: false, renderComments: false })
        // The preview has no navigation or network access.
        for (const link of body.querySelectorAll("a[href]")) link.removeAttribute("href")
        const policy = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:"
        const html = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}">${styles.innerHTML}${body.innerHTML}`
        if (!cancelled) setResult({ bytes, html })
      } catch (error) {
        if (!cancelled) setResult({ bytes, error: error instanceof Error ? error.message : String(error) })
      }
    })()
    return () => { cancelled = true }
  }, [bytes])

  if (result?.bytes !== bytes) return <OfficeLoading />
  if (result.error) return <p role="alert" className="p-4 text-sm">Could not preview this document. {result.error}</p>
  return <iframe title="Word document preview" sandbox="" srcDoc={result.html} className="min-h-0 w-full flex-1 border-0 bg-white" />
}

async function sanitizeWordHtml(html: string) {
  const elements = [
    "p", "br", "hr", "strong", "b", "em", "i", "s", "u", "strike", "code", "pre", "blockquote",
    "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "a", "img", "table", "thead", "tbody", "tr", "th", "td",
  ]
  const attributes = ["href", "src", "alt", "colspan", "rowspan", "start"]
  const content = document.createElement("div") as HTMLDivElement & {
    setHTML?: (value: string, options: { sanitizer: { elements: string[]; attributes: string[] } }) => void
  }
  if (content.setHTML) {
    content.setHTML(html, { sanitizer: { elements, attributes } })
  } else {
    const { default: purify } = await import("dompurify")
    content.replaceChildren(purify.sanitize(html, {
      ALLOWED_TAGS: elements,
      ALLOWED_ATTR: attributes,
      ALLOW_ARIA_ATTR: false,
      ALLOW_DATA_ATTR: false,
      KEEP_CONTENT: false,
      RETURN_DOM_FRAGMENT: true,
    }))
  }
  for (const image of content.querySelectorAll("img")) {
    if (!imageType(image.getAttribute("src") ?? "")) image.remove()
  }
  return content
}

function imageType(src: string): DocxImage["type"] | undefined {
  const mime = /^data:image\/(png|jpeg|gif|bmp);base64,/i.exec(src)?.[1]?.toLowerCase()
  return mime === "jpeg" ? "jpg" : mime as DocxImage["type"] | undefined
}

async function readImage(src: string): Promise<DocxImage> {
  const type = imageType(src)
  if (!type) throw new Error("Only embedded PNG, JPEG, GIF and BMP images can be saved in Word.")
  const blob = await (await fetch(src)).blob()
  const bitmap = await createImageBitmap(blob)
  try {
    return { data: new Uint8Array(await blob.arrayBuffer()), type, width: bitmap.width, height: bitmap.height }
  } finally {
    bitmap.close()
  }
}
