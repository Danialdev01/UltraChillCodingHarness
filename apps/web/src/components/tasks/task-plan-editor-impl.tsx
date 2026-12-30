"use client"

import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { EditorContent, useEditor, type Editor } from "@tiptap/react"

import { BlockHandles, type BlockHover } from "@/components/notes/extensions/block-handle"
import { NoteBubbleMenu } from "@/components/notes/extensions/bubble-menu"
import { buildExtensions } from "@/components/notes/extensions"
import { SlashMenu, type SlashMenuState } from "@/components/notes/extensions/slash-command"
import { flattenEntries, type TreeEntry } from "@/lib/file-tree"
import { projectQueries } from "@/lib/queries/project-data"
import { qk } from "@/lib/query-keys"
import { fetchSkills } from "@/lib/skills-api"
import { skillCommands } from "@/lib/slash-commands"
import { FileMention, skillItems } from "./plan-mentions"

/** What the panel can ask of the plan editor. */
export interface TaskPlanEditorHandle {
  focus(): void
}

export interface TaskPlanEditorProps {
  /** The plan, as Markdown. */
  value: string
  /** Called with the plan as Markdown after each change. */
  onChange(markdown: string): void
  /** Leaving the editor: a pending save goes out now. */
  onBlur?(): void
  placeholder?: string
  readOnly?: boolean
  /** Arrow up at the very start goes back to the title. */
  onExitTop?(): void
  /** The drag handles beside each block; off where there is no room for them. */
  blockHandles?: boolean
  /** The person's skills in the `/` menu: `/word` in a task's plan loads that skill when the task runs. */
  skills?: boolean
  /** `@` tags this project's files and folders; null while no project is chosen, left out for no `@` menu. */
  filesOf?: string | null
}

/**
 * Blocks a task's plan cannot hold: pages and pictures live in the notes
 * workspace, and a board or a diagram editor wants a page of its own.
 */
const NOT_IN_A_TASK = ["page", "image", "whiteboard", "drawio", "columns2", "columns3"]

/**
 * A task's plan, written in the same editor as the documentation pages:
 * the `/` block menu, the bubble menu, block handles, Markdown paste. It
 * is kept as Markdown, which is what the agent reads. A task's own plan also
 * offers skills under `/` and the project's files under `@`.
 */
export const TaskPlanEditorImpl = React.forwardRef<TaskPlanEditorHandle, TaskPlanEditorProps>(function TaskPlanEditorImpl(
  { value, onChange, onBlur, placeholder, readOnly, onExitTop, blockHandles = true, skills = false, filesOf },
  ref,
) {
  const [slash, setSlash] = React.useState<SlashMenuState | null>(null)
  const [hover, setHover] = React.useState<BlockHover | null>(null)
  const slashKeydown = React.useRef<(event: KeyboardEvent) => boolean>(() => false)
  const slashOpen = React.useRef(false)
  slashOpen.current = slash !== null
  const onChangeRef = React.useRef(onChange)
  onChangeRef.current = onChange
  const onBlurRef = React.useRef(onBlur)
  onBlurRef.current = onBlur
  const onExitTopRef = React.useRef(onExitTop)
  onExitTopRef.current = onExitTop
  /** The Markdown this editor last sent or was given: an echo of it is not a change. */
  const known = React.useRef(value)

  const skillsQuery = useQuery({ queryKey: qk.skills.all, queryFn: fetchSkills, enabled: skills && !readOnly })
  const extra = React.useMemo(() => (skills ? skillItems(skillCommands(skillsQuery.data?.skills ?? [])) : []), [skills, skillsQuery.data])
  const extraRef = React.useRef(extra)
  extraRef.current = extra

  const tree = projectQueries.filesTree(filesOf ?? "")
  const treeQuery = useQuery({ queryKey: tree.queryKey, queryFn: tree.queryFn, enabled: !!filesOf && !readOnly })
  const entries = React.useMemo<readonly TreeEntry[]>(() => (filesOf && treeQuery.data ? flattenEntries(treeQuery.data.tree) : []), [filesOf, treeQuery.data])
  const files = React.useRef({ entries, empty: "" })
  files.current = {
    entries,
    empty: !filesOf
      ? "Choose a project to tag its files"
      : treeQuery.isPending
        ? "Loading the project’s files…"
        : treeQuery.isError
          ? "Could not load the project’s files"
          : "No matching file or folder",
  }
  const tagsFiles = filesOf !== undefined

  // Built once: a new list on every render would reconfigure the view per keystroke.
  const extensions = React.useMemo(
    () => [
      ...buildExtensions(
        {
          context: { pickImage: () => {}, createPage: async () => "" },
          onState: setSlash,
          onKeyDown: (event) => slashKeydown.current(event),
          exclude: NOT_IN_A_TASK,
          extra: () => extraRef.current,
        },
        { onHover: setHover },
        undefined,
        undefined,
        placeholder,
      ),
      ...(tagsFiles
        ? [
            FileMention.configure({
              files: () => files.current,
              onState: setSlash,
              onKeyDown: (event) => slashKeydown.current(event),
            }),
          ]
        : []),
    ],
    [placeholder, tagsFiles],
  )

  const editor = useEditor(
    {
      immediatelyRender: false,
      extensions,
      content: value,
      contentType: "markdown",
      editable: !readOnly,
      editorProps: {
        attributes: { class: "ucch-note-editor", spellcheck: "true", "aria-label": "Plan", role: "textbox", "aria-multiline": "true" },
        handleKeyDown: (view, event) => {
          // ⌘/Ctrl+Enter is the page's (create, or mark as planned), not a line break here.
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) return true
          // Esc leaves the plan (the panel stays open; a second Esc closes it).
          if (event.key === "Escape" && !slashOpen.current) {
            ;(view.dom as HTMLElement).blur()
            return true
          }
          if (event.key === "ArrowUp" && view.state.selection.from <= 1 && onExitTopRef.current) {
            event.preventDefault()
            onExitTopRef.current()
            return true
          }
          return false
        },
      },
      onUpdate: ({ editor: e }) => {
        // Empty paragraphs at either end are not part of the plan.
        const markdown = (e as Editor).getMarkdown().trim()
        known.current = markdown
        onChangeRef.current(markdown)
      },
      onBlur: () => onBlurRef.current?.(),
    },
    [extensions],
  )

  // A plan changed elsewhere (another tab, the AI's draft) while this one is not being typed in.
  React.useEffect(() => {
    if (!editor || editor.isDestroyed || value === known.current || editor.isFocused) return
    known.current = value
    editor.commands.setContent(value, { contentType: "markdown", emitUpdate: false })
  }, [editor, value])

  React.useEffect(() => {
    editor?.setEditable(!readOnly)
  }, [editor, readOnly])

  // At once, not on the next frame as Tiptap's `focus` does: keys typed right
  // after Enter in the title must land here, not on the panel's shortcuts.
  React.useImperativeHandle(
    ref,
    () => ({
      focus: () => {
        if (!editor || editor.isDestroyed) return
        editor.commands.setTextSelection(editor.state.doc.content.size)
        editor.view.focus()
      },
    }),
    [editor],
  )

  return (
    <div className="relative">
      {editor && <NoteBubbleMenu editor={editor} />}
      <EditorContent editor={editor} />
      {editor && !readOnly && blockHandles && <BlockHandles editor={editor} hover={hover} hidden={slash !== null} />}
      <SlashMenu state={slash} keydown={slashKeydown} />
    </div>
  )
})
