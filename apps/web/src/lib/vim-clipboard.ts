import type { EditorView } from "@codemirror/view"
import { Vim, type CodeMirrorV, type vimState } from "@replit/codemirror-vim"

import { copyText } from "@/lib/clipboard"

/**
 * Vim's yank, delete and paste through the system clipboard, as vim itself
 * does with `clipboard=unnamedplus`.
 *
 * The vim layer keeps its registers to itself. Two of its parts are replaced
 * here: `pushText`, which every yank, delete and change goes through, and the
 * `paste` action behind `p`, `P`, `]p`, `[p` and `:put`. Named registers
 * (`"ayy`, `"ap`) and the black hole (`"_dd`) stay as they were.
 */

/** Text on the clipboard, and how vim took it: the clipboard itself holds only the text. */
export interface Clip {
  text: string
  linewise: boolean
  blockwise: boolean
}

interface RegisterLike {
  setText(text?: string, linewise?: boolean, blockwise?: boolean): void
}

type PushText = (
  name: string | null | undefined,
  operator: string,
  text: string,
  linewise?: boolean,
  blockwise?: boolean,
) => void

export interface ControllerLike {
  pushText: PushText
  getRegister(name?: string): RegisterLike
}

/** Registers that mean the clipboard. `0` is where `:yank` puts its lines. */
const CLIPBOARD_REGISTERS = new Set(['"', "+", "*", "0"])

function usesClipboard(name: string | null | undefined): boolean {
  return !name || CLIPBOARD_REGISTERS.has(name)
}

/** What was last copied or pasted, and whether the clipboard can have changed since. */
export class ClipboardMemory {
  clip: Clip | null = null
  #current = false
  #copying = false
  #written: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly write: (text: string) => Promise<unknown>,
    private readonly read: () => Promise<string>,
  ) {}

  /** The text to paste without asking the clipboard, if nothing else can have been copied. */
  get current(): Clip | null {
    return this.#current ? this.clip : null
  }

  copy(clip: Clip): void {
    // Vim reports a delete that removed nothing; the clipboard is kept.
    if (!clip.text) return
    this.clip = clip
    // On plain HTTP the copy briefly takes the focus, which is not leaving the editor.
    this.#copying = true
    this.#written = this.write(clip.text).catch(() => false)
    this.#copying = false
    this.#current = true
  }

  /** Something else may have been copied: the next paste asks the clipboard. */
  invalidate(): void {
    if (!this.#copying) this.#current = false
  }

  /** The clipboard's text, or what vim last had when the browser will not say. */
  async fetch(): Promise<Clip | null> {
    await this.#written
    let text: string
    try {
      text = (await this.read()).replace(/\r\n?/g, "\n")
    } catch {
      return this.clip
    }
    if (!text) return null
    // As in vim, text from elsewhere that ends its line is whole lines.
    if (text !== this.clip?.text) this.clip = { text, linewise: text.endsWith("\n"), blockwise: false }
    return this.clip
  }

  /** The clipboard was just read, by an editor that still has the focus. */
  confirm(): void {
    this.#current = true
  }
}

/** Sends what vim puts in its default register to the clipboard as well. */
export function copyThroughClipboard(controller: ControllerLike, memory: ClipboardMemory): void {
  const pushText = controller.pushText.bind(controller)
  controller.pushText = (name, operator, text, linewise, blockwise) => {
    // Vim's own `"+` calls `navigator.clipboard`, which plain HTTP does not have.
    pushText(name === "+" ? null : name, operator, text, linewise, blockwise)
    if (!usesClipboard(name)) return
    const clip = { text: linewise && !text.endsWith("\n") ? `${text}\n` : text, linewise: !!linewise, blockwise: !!blockwise }
    // For `Ctrl-R +` in insert mode.
    if (clip.text) controller.getRegister("+").setText(clip.text, clip.linewise, clip.blockwise)
    memory.copy(clip)
  }
}

interface PasteArgs {
  registerName?: string | null
}

/** The vim layer's actions, which it calls as methods of one object. */
interface PasteActions {
  continuePaste(cm: CodeMirrorV, args: PasteArgs, vim: vimState, text: string, register: object): void
}

export type PasteAction = (this: PasteActions, cm: CodeMirrorV, args: PasteArgs, vim: vimState) => void

/** Where the editor is, to tell whether a late answer still belongs there. */
function placeOf(cm: CodeMirrorV, vim: vimState): () => boolean {
  const view = cm.cm6 as EditorView
  const { doc, selection } = view.state
  const mode = () => [vim.insertMode, vim.visualMode, vim.visualLine, vim.visualBlock].map(Boolean).join()
  const before = mode()
  return () =>
    view.dom.isConnected &&
    !view.state.readOnly &&
    view.state.doc === doc &&
    view.state.selection.eq(selection) &&
    mode() === before
}

export function pasteAction(controller: ControllerLike, memory: ClipboardMemory, replaying: () => boolean): PasteAction {
  return function (cm, args, vim) {
    const put = (clip: Clip) => {
      this.continuePaste(cm, args, vim, clip.text, clip)
      // Pasting over a selection leaves the replaced text in the register;
      // here the pasted text stays, to be pasted again.
      for (const name of ['"', "+"]) controller.getRegister(name).setText(clip.text, clip.linewise, clip.blockwise)
    }

    if (!usesClipboard(args.registerName) || args.registerName === "0") {
      const register = controller.getRegister(args.registerName!)
      this.continuePaste(cm, args, vim, register.toString(), register)
      return
    }
    // `.` and macros go on to their next step at once, so they cannot wait.
    const known = memory.current ?? (replaying() ? memory.clip : null)
    if (known) {
      put(known)
      return
    }
    const unchanged = placeOf(cm, vim)
    void memory.fetch().then((clip) => {
      if (!clip || !unchanged()) return
      if ((cm.cm6 as EditorView).hasFocus) memory.confirm()
      cm.operation(() => {
        // Else the vim layer takes the moving selection for the mouse's.
        if (cm.curOp) cm.curOp.isVimOp = true
        put(clip)
      })
    })
  }
}

/** Whether the focus or a press stayed in an editor, where only vim or a native copy can change the clipboard. */
function inEditor(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(".cm-editor") !== null
}

/** Call once: the registers and actions are shared by every editor on the page. */
export function installVimClipboard(): void {
  const memory = new ClipboardMemory(copyText, async () => navigator.clipboard.readText())
  const controller = Vim.getRegisterController() as unknown as ControllerLike
  copyThroughClipboard(controller, memory)
  Vim.defineAction(
    "paste",
    pasteAction(controller, memory, () => Vim.getVimGlobalState_().macroModeState.isPlaying) as never,
  )

  const changed = () => memory.invalidate()
  window.addEventListener("blur", changed)
  document.addEventListener("copy", changed, true)
  document.addEventListener("cut", changed, true)
  document.addEventListener("focusout", (event) => !inEditor(event.relatedTarget) && changed(), true)
  document.addEventListener("pointerdown", (event) => !inEditor(event.target) && changed(), true)
}
