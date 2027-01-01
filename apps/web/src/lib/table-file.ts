import type { Cell } from "@ucch/protocol"

/** Rows already in the browser, to a file or to paper, without asking the server again. */

const text = (cell: Cell): string => (cell === null ? "" : typeof cell === "object" ? cell.$bytes : String(cell))

export function toCsv(columns: readonly string[], rows: readonly Cell[][]): string {
  const field = (value: string) => (/[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value)
  return [columns, ...rows.map((row) => row.map(text))].map((line) => line.map(field).join(",")).join("\r\n")
}

export function downloadText(name: string, body: string, type = "text/csv;charset=utf-8"): void {
  const url = URL.createObjectURL(new Blob([body], { type }))
  const link = document.createElement("a")
  link.href = url
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

export interface PrintSection {
  title: string
  note?: string
  columns: readonly string[]
  rows: readonly (string | Cell)[][]
}

/** Prints tables from a page of their own, so the app around them is not printed too. */
export function printTables(title: string, sections: readonly PrintSection[]): void {
  const frame = document.createElement("iframe")
  frame.style.cssText = "position:fixed;width:0;height:0;border:0"
  document.body.append(frame)
  const doc = frame.contentDocument!
  doc.title = title
  const style = doc.createElement("style")
  style.textContent =
    "body{font:11px system-ui,sans-serif;color:#000}h1{font-size:16px}h2{font-size:13px;margin:18px 0 4px}p{margin:0 0 6px;color:#444}table{border-collapse:collapse;width:100%}th,td{border:1px solid #bbb;padding:3px 6px;text-align:left;vertical-align:top;overflow-wrap:anywhere}th{background:#eee}tr{break-inside:avoid}"
  doc.head.append(style)
  const add = (parent: HTMLElement, tag: string, content?: string) => {
    const el = doc.createElement(tag)
    if (content !== undefined) el.textContent = content
    parent.append(el)
    return el
  }
  add(doc.body, "h1", title)
  for (const section of sections) {
    if (section.title) add(doc.body, "h2", section.title)
    if (section.note) add(doc.body, "p", section.note)
    const table = add(doc.body, "table")
    const head = add(add(table, "thead"), "tr")
    for (const column of section.columns) add(head, "th", column)
    const body = add(table, "tbody")
    for (const row of section.rows) {
      const line = add(body, "tr")
      for (const cell of row) add(line, "td", cell === null ? "NULL" : text(cell))
    }
  }
  const view = frame.contentWindow!
  view.addEventListener("afterprint", () => frame.remove())
  view.focus()
  view.print()
}
