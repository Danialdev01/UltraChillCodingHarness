import { Extension } from "@tiptap/core"
import { Plugin, PluginKey } from "@tiptap/pm/state"
import { Decoration, DecorationSet } from "@tiptap/pm/view"
import type { Node as PmNode } from "@tiptap/pm/model"
import { TAG_PATTERN } from "@ucch/protocol/plain"

/**
 * `#tags` in a page's text drawn as tags, as Obsidian does. A decoration,
 * not a mark: the text stays plain text in the document and in Markdown, and
 * the server finds the same tags by the same pattern (`noteOutline`).
 */
export const TagHighlight = Extension.create({
  name: "tagHighlight",

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("tagHighlight"),
        state: {
          init: (_, { doc }) => decorate(doc),
          apply: (tr, previous) => (tr.docChanged ? decorate(tr.doc) : previous),
        },
        props: {
          decorations(state) {
            return this.getState(state)
          },
        },
      }),
    ]
  },
})

function decorate(doc: PmNode): DecorationSet {
  const decorations: Decoration[] = []
  doc.descendants((node, pos, parent) => {
    if (parent?.type.spec.code) return false
    if (!node.isText || !node.text) return true
    if (node.marks.some((m) => m.type.name === "code" || m.type.name === "link")) return false
    for (const match of node.text.matchAll(TAG_PATTERN)) {
      const start = pos + (match.index ?? 0) + match[1]!.length
      const end = start + 1 + match[2]!.replace(/[/\-]+$/, "").length
      decorations.push(Decoration.inline(start, end, { class: "ucch-note-tag" }))
    }
    return false
  })
  return DecorationSet.create(doc, decorations)
}
