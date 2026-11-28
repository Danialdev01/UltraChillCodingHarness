"use client"

import * as React from "react"
import { mergeAttributes, Node, type Editor, type JSONContent, type Range } from "@tiptap/core"
import Suggestion, { type SuggestionKeyDownProps, type SuggestionProps } from "@tiptap/suggestion"
import { PluginKey } from "@tiptap/pm/state"
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from "@tiptap/react"
import { FilePlusIcon, FileTextIcon } from "lucide-react"

import { useNotes } from "@/components/notes/notes-context"
import type { SlashItem, SlashMenuState } from "@/components/notes/extensions/slash-command"
import { ancestorsOf, titleOrUntitled } from "@/lib/note-tree"
import type { NoteSummary } from "@/lib/notes-api"
import { cn } from "@/lib/utils"

/** What the `[[` menu needs from the page around the editor. */
export interface WikiLinkOptions {
  /** The pages to offer, read when the menu opens: the tree changes under a built editor. */
  pages(): readonly NoteSummary[]
  /** Called with the menu to show, or null to close it. Shared with the slash menu. */
  onState(state: SlashMenuState | null): void
  onKeyDown(event: KeyboardEvent): boolean
}

/** At most this many pages in the menu; typing narrows it. */
const MENU_MAX = 12

/**
 * A `[[wiki link]]` to another page, inline in the text, as in Obsidian.
 *
 * Holds the target's id once it is known, and always the title it was
 * written with: renaming the target relabels the link (the title shown comes
 * from the tree), and a link to a page that does not exist yet keeps its
 * title and is drawn dashed until a click creates that page. The server
 * reads these nodes for the graph and backlinks (`noteOutline`).
 */
export const WikiLink = Node.create<WikiLinkOptions>({
  name: "wikiLink",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,

  addOptions() {
    return { pages: () => [], onState: () => {}, onKeyDown: () => false }
  },

  addAttributes() {
    return {
      noteId: {
        default: null,
        parseHTML: (element) => element.getAttribute("data-note-id"),
        renderHTML: (attrs) => (attrs.noteId ? { "data-note-id": attrs.noteId } : {}),
      },
      title: {
        default: "",
        parseHTML: (element) => element.getAttribute("data-title") ?? element.textContent ?? "",
        renderHTML: (attrs) => ({ "data-title": attrs.title }),
      },
    }
  },

  parseHTML() {
    return [{ tag: "span[data-type='wiki-link']" }]
  },

  renderHTML({ node, HTMLAttributes }) {
    return ["span", mergeAttributes(HTMLAttributes, { "data-type": "wiki-link" }), `[[${node.attrs.title}]]`]
  },

  renderText({ node }) {
    return String(node.attrs.title ?? "")
  },

  // Obsidian's own syntax, so an exported page reads the same there and an
  // agent writing Markdown writes links the same way (note-markdown.ts).
  renderMarkdown: (node: JSONContent) => {
    const title = String((node.attrs ?? {}).title ?? "").replace(/[\[\]|]/g, "")
    return title ? `[[${title}]]` : ""
  },

  addNodeView() {
    return ReactNodeViewRenderer(WikiLinkView, { as: "span" })
  },

  addProseMirrorPlugins() {
    const options = this.options
    return [
      Suggestion<SlashItem, SlashItem>({
        editor: this.editor,
        char: "[[",
        allowSpaces: true,
        startOfLine: false,
        // Its own key: the slash menu's plugin has the default one.
        pluginKey: new PluginKey("wikiLinkSuggestion"),
        items: ({ query }) => linkItems(options.pages(), query),
        command: ({ editor, range, props }) =>
          props.run(editor, range, { pickImage: () => {}, createPage: async () => "" }),
        allow: ({ state, range }) => state.doc.resolve(range.from).parent.type.spec.code !== true,
        render: () => {
          const publish = (props: SuggestionProps<SlashItem, SlashItem>) =>
            options.onState({
              items: props.items,
              command: props.command,
              clientRect: props.clientRect,
              empty: "Type a page title",
            })
          return {
            onStart: publish,
            onUpdate: publish,
            onExit: () => options.onState(null),
            onKeyDown: ({ event }: SuggestionKeyDownProps) => options.onKeyDown(event),
          }
        },
      }),
    ]
  },
})

/**
 * The `[[` menu: pages whose title matches what was typed, best first, and a
 * last entry that links the typed title as it is -- to a page that does not
 * exist yet, which is how a link-first note gets written.
 */
export function linkItems(pages: readonly NoteSummary[], query: string): SlashItem[] {
  const q = query.replace(/\]+$/, "").trim()
  const lower = q.toLowerCase()
  const scored = pages
    .filter((p) => p.parentId !== null)
    .map((page) => {
      const title = page.title.toLowerCase()
      const score = !lower ? 1 : title === lower ? 4 : title.startsWith(lower) ? 3 : title.includes(lower) ? 2 : 0
      return { page, score }
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.page.title.localeCompare(b.page.title))
    .slice(0, MENU_MAX)
  const items: SlashItem[] = scored.map(({ page }) => ({
    id: page.id,
    title: titleOrUntitled(page.title),
    description: pathOf(pages, page) || "Top level",
    icon: FileTextIcon,
    keywords: [],
    run: (editor, range) => insertLink(editor, range, { noteId: page.id, title: page.title }),
  }))
  if (q && !scored.some((s) => s.score === 4)) {
    items.push({
      id: `new:${q}`,
      title: q,
      description: "Link a page that does not exist yet",
      icon: FilePlusIcon,
      keywords: [],
      run: (editor, range) => insertLink(editor, range, { noteId: null, title: q }),
    })
  }
  return items
}

function insertLink(editor: Editor, range: Range, attrs: { noteId: string | null; title: string }) {
  // The suggestion's range stops at the caret; an auto-closed `]]` after it goes too.
  const after = editor.state.doc.textBetween(range.to, Math.min(range.to + 2, editor.state.doc.content.size), "")
  const to = after.startsWith("]]") ? range.to + 2 : range.to
  editor
    .chain()
    .focus()
    .deleteRange({ from: range.from, to })
    .insertContent([
      { type: "wikiLink", attrs },
      { type: "text", text: " " },
    ])
    .run()
}

function pathOf(pages: readonly NoteSummary[], page: NoteSummary): string {
  return ancestorsOf(pages, page.id)
    .filter((a) => a.parentId !== null && a.id !== page.id)
    .map((a) => titleOrUntitled(a.title))
    .join(" / ")
}

function WikiLinkView({ node, updateAttributes, editor }: NodeViewProps) {
  const { notes, open, createPage, rootId } = useNotes()
  const noteId = node.attrs.noteId as string | null
  const written = String(node.attrs.title ?? "")
  const byId = noteId ? notes.find((n) => n.id === noteId) : undefined
  // Written before the page existed, or on another tab: found by title.
  const byTitle = !byId && written ? notes.find((n) => n.title.toLowerCase() === written.toLowerCase()) : undefined
  const page = byId ?? byTitle
  const [busy, setBusy] = React.useState(false)

  const follow = async (event: React.MouseEvent) => {
    event.preventDefault()
    if (page) {
      if (!byId && editor.isEditable) updateAttributes({ noteId: page.id })
      open(page.id)
      return
    }
    if (!rootId || !editor.isEditable || busy) return
    setBusy(true)
    try {
      const created = await createPage(rootId, written || "Untitled")
      updateAttributes({ noteId: created.id })
      open(created.id)
    } finally {
      setBusy(false)
    }
  }

  return (
    <NodeViewWrapper as="span" className="ucch-wiki-link">
      <a
        href="#"
        role="link"
        onClick={follow}
        contentEditable={false}
        title={page ? undefined : `“${written}” does not exist yet. Click to create it.`}
        className={cn(
          "hover:bg-muted cursor-pointer rounded-sm px-0.5 underline underline-offset-4",
          // A link to a page not written yet: dashed, as Obsidian draws it.
          page ? "text-primary decoration-primary/40" : "text-muted-foreground decoration-dashed",
        )}
      >
        {page ? titleOrUntitled(page.title) : written || "Untitled"}
      </a>
    </NodeViewWrapper>
  )
}
