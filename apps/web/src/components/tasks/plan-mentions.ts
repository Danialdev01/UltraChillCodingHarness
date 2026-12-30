import { Extension, type Editor, type Range } from "@tiptap/core"
import Suggestion, { type SuggestionKeyDownProps, type SuggestionProps } from "@tiptap/suggestion"
import { PluginKey } from "@tiptap/pm/state"
import { FileIcon, FolderIcon, SparklesIcon } from "lucide-react"

import type { SlashItem, SlashMenuState } from "@/components/notes/extensions/slash-command"
import { rankEntries } from "@/lib/file-mention"
import type { TreeEntry } from "@/lib/file-tree"
import type { SkillCommand } from "@/lib/slash-commands"

/**
 * What a task's plan can point at, as in the chat box: `/skill` and
 * `@path`. Both are kept as plain text, which is what the agent reads and
 * the server finds the skills in (`matchSkillTriggers`).
 */

/** Files in the `@` menu; typing narrows it. */
const MENU_MAX = 20

/** `text` and a space in place of what was typed, never made a link: `.md` is also a country's domain. */
function insertText(editor: Editor, range: Range, text: string) {
  const { doc } = editor.state
  const spaced = doc.textBetween(range.to, Math.min(range.to + 1, doc.content.size), "") === " "
  editor
    .chain()
    .focus()
    .setMeta("preventAutolink", true)
    .insertContentAt(range, [{ type: "text", text: spaced ? text : `${text} ` }])
    .run()
}

/** The person's skills as items of the `/` menu. */
export function skillItems(commands: readonly SkillCommand[]): SlashItem[] {
  return commands.map((skill) => ({
    id: `skill:${skill.name}`,
    title: skill.word,
    description: skill.description,
    icon: SparklesIcon,
    keywords: ["skill", skill.name],
    group: "Skills",
    run: (editor, range) => insertText(editor, range, `/${skill.word}`),
  }))
}

/** The files and folders `query` could mean, as items of the `@` menu. */
export function fileItems(entries: readonly TreeEntry[], query: string): SlashItem[] {
  return rankEntries(entries, query, MENU_MAX).map((entry) => ({
    id: `file:${entry.path}`,
    title: entry.name,
    description: entry.path.slice(0, -entry.name.length - 1),
    icon: entry.kind === "folder" ? FolderIcon : FileIcon,
    keywords: [],
    run: (editor, range) => insertText(editor, range, `@${entry.path}${entry.kind === "folder" ? "/" : ""}`),
  }))
}

export interface FileMentionOptions {
  /** The project's files, and what the menu says with none to show; read as the menu is filtered. */
  files(): { entries: readonly TreeEntry[]; empty: string }
  /** Shared with the slash menu. */
  onState(state: SlashMenuState | null): void
  onKeyDown(event: KeyboardEvent): boolean
}

/** `@` after a space or at the start of a block lists the project's files. */
export const FileMention = Extension.create<FileMentionOptions>({
  name: "fileMention",

  addOptions() {
    return { files: () => ({ entries: [], empty: "" }), onState: () => {}, onKeyDown: () => false }
  },

  addProseMirrorPlugins() {
    const options = this.options
    return [
      Suggestion<SlashItem, SlashItem>({
        editor: this.editor,
        char: "@",
        // Its own key: the slash menu's plugin has the default one.
        pluginKey: new PluginKey("fileMentionSuggestion"),
        items: ({ query }) => fileItems(options.files().entries, query),
        command: ({ editor, range, props }) => props.run(editor, range, { pickImage: () => {}, createPage: async () => "" }),
        allow: ({ state, range }) => state.doc.resolve(range.from).parent.type.spec.code !== true,
        render: () => {
          const publish = (props: SuggestionProps<SlashItem, SlashItem>) =>
            options.onState({
              items: props.items,
              command: props.command,
              clientRect: props.clientRect,
              empty: options.files().empty,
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
