"use client"

import * as React from "react"

import { TaskPlanEditorImpl } from "@/components/tasks/task-plan-editor-impl"

/** How long typing must pause before the file is written back. */
const SAVE_AFTER_MS = 800

/**
 * A file's YAML frontmatter and the Markdown after it. The frontmatter is
 * not the document's -- as Markdown it would read as a rule and a paragraph
 * -- so it is kept aside, unchanged, and put back on every save.
 */
export function splitFrontmatter(text: string): { frontmatter: string; body: string } {
  const match = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)
  return match ? { frontmatter: match[0], body: text.slice(match[0].length) } : { frontmatter: "", body: text }
}

/**
 * A Markdown file as a document, in the same editor as the documentation
 * pages: headings, lists and tables as they read, the `/` block menu and
 * the bubble menu to change them. Each pause in typing writes the file back
 * as Markdown; the pen in the path bar shows the source instead.
 *
 * Nothing is written until something is typed: opening a file the editor
 * would format differently does not rewrite it.
 */
export function MarkdownFile({ text, onSave }: { text: string; onSave: (markdown: string) => Promise<void> }) {
  const pending = React.useRef<string | null>(null)
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const onSaveRef = React.useRef(onSave)
  onSaveRef.current = onSave
  const { frontmatter, body } = splitFrontmatter(text)
  const frontmatterRef = React.useRef(frontmatter)
  frontmatterRef.current = frontmatter

  const flush = React.useCallback(() => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
    const markdown = pending.current
    pending.current = null
    if (markdown !== null) void onSaveRef.current(markdown)
  }, [])

  // Leaving the file -- another tab, the source view -- saves what is pending.
  React.useEffect(() => flush, [flush])

  return (
    <div className="font-sans min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-[var(--ucch-doc-width,48rem)] px-8 pt-8 pb-32 md:px-12">
        <TaskPlanEditorImpl
          value={body.trim()}
          placeholder="Write, or press / for blocks…"
          onChange={(markdown) => {
            // A file ends with a newline, as an editor would leave it.
            pending.current = `${frontmatterRef.current}${frontmatterRef.current ? "\n" : ""}${markdown}\n`
            if (timer.current) clearTimeout(timer.current)
            timer.current = setTimeout(flush, SAVE_AFTER_MS)
          }}
          onBlur={flush}
        />
      </div>
    </div>
  )
}
