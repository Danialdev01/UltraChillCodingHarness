import { describe, expect, it, vi } from "vitest"

vi.mock("@replit/codemirror-vim", () => ({ Vim: {} }))

import { ClipboardMemory, copyThroughClipboard, pasteAction, type Clip, type ControllerLike } from "./vim-clipboard.js"

function setup(options: { readFails?: boolean; replaying?: boolean } = {}) {
  const system = { text: "" }
  const read = vi.fn(async () => {
    if (options.readFails) throw new Error("denied")
    return system.text
  })
  const memory = new ClipboardMemory(async (text) => {
    system.text = text
  }, read)

  const registers = new Map<string, Clip>()
  const pushText = vi.fn()
  const controller: ControllerLike = {
    pushText,
    getRegister: (name = '"') => ({
      setText: (text = "", linewise = false, blockwise = false) => void registers.set(name, { text, linewise, blockwise }),
      toString: () => registers.get(name)?.text ?? "",
    }),
  }
  copyThroughClipboard(controller, memory)

  const selection = { eq: (other: unknown) => other === selection }
  const view = { dom: { isConnected: true }, hasFocus: true, state: { doc: {}, selection, readOnly: false } }
  const cm = { cm6: view, curOp: {} as { isVimOp?: boolean }, operation: (run: () => void) => run() }
  const vim = { visualMode: false }
  const continuePaste = vi.fn()
  const action = pasteAction(controller, memory, () => options.replaying ?? false)
  const paste = (registerName?: string) => action.call({ continuePaste }, cm as never, { registerName }, vim as never)
  const pasted = () => continuePaste.mock.calls.map((call) => call[4] as Clip)
  const settle = () => new Promise((done) => setTimeout(done, 0))
  return { system, read, memory, registers, pushText, controller, view, vim, cm, continuePaste, paste, pasted, settle }
}

describe("copying", () => {
  it.each([[undefined], ['"'], ["+"], ["*"], ["0"]])("register %s reaches the clipboard", (name) => {
    const t = setup()
    t.controller.pushText(name, "yank", "line", true)
    expect(t.system.text).toBe("line\n")
  })

  it.each([["a"], ["A"], ["_"]])("register %s does not", (name) => {
    const t = setup()
    t.system.text = "kept"
    t.controller.pushText(name, "delete", "line", true)
    expect(t.system.text).toBe("kept")
    expect(t.pushText).toHaveBeenCalledWith(name, "delete", "line", true, undefined)
  })

  it("never lets vim call the clipboard itself for \"+", () => {
    const t = setup()
    t.controller.pushText("+", "yank", "x")
    expect(t.pushText).toHaveBeenCalledWith(null, "yank", "x", undefined, undefined)
  })

  it("keeps the clipboard when nothing was deleted", () => {
    const t = setup()
    t.system.text = "kept"
    t.controller.pushText(undefined, "delete", "")
    expect(t.system.text).toBe("kept")
  })
})

describe("pasting", () => {
  it("uses its own copy at once while nothing else can have copied", () => {
    const t = setup()
    t.controller.pushText(undefined, "yank", "a\nb", false, true)
    t.paste()
    expect(t.pasted()).toEqual([{ text: "a\nb", linewise: false, blockwise: true }])
    expect(t.read).not.toHaveBeenCalled()
  })

  it("asks the clipboard after leaving, and still knows its own lines", async () => {
    const t = setup()
    t.controller.pushText(undefined, "yank", "a", true)
    t.memory.invalidate()
    t.system.text = "a\r\n"
    t.paste()
    await t.settle()
    expect(t.pasted()).toEqual([{ text: "a\n", linewise: true, blockwise: false }])
    expect(t.cm.curOp.isVimOp).toBe(true)
  })

  it.each([
    ["word", false],
    ["whole line\n", true],
  ])("takes %j from elsewhere, linewise %s", async (text, linewise) => {
    const t = setup()
    t.controller.pushText(undefined, "yank", "old", true)
    t.memory.invalidate()
    t.system.text = text
    t.paste()
    await t.settle()
    expect(t.pasted()).toEqual([{ text, linewise, blockwise: false }])
  })

  it("falls back on its last copy when the browser refuses", async () => {
    const t = setup({ readFails: true })
    t.controller.pushText(undefined, "yank", "mine")
    t.memory.invalidate()
    t.paste()
    await t.settle()
    expect(t.pasted()[0]?.text).toBe("mine")
  })

  it("does not wait during `.` or a macro", () => {
    const t = setup({ replaying: true })
    t.controller.pushText(undefined, "yank", "mine")
    t.memory.invalidate()
    t.paste()
    expect(t.pasted()[0]?.text).toBe("mine")
  })

  it("leaves the pasted text in the register, not what it replaced", () => {
    const t = setup()
    t.controller.pushText(undefined, "yank", "new")
    t.continuePaste.mockImplementation(() => t.registers.set('"', { text: "replaced", linewise: false, blockwise: false }))
    t.paste()
    expect(t.registers.get('"')?.text).toBe("new")
  })

  it("reads a named register from vim", () => {
    const t = setup()
    t.registers.set("a", { text: "named", linewise: false, blockwise: false })
    t.paste("a")
    expect(t.continuePaste.mock.calls[0]![3]).toBe("named")
    expect(t.read).not.toHaveBeenCalled()
  })

  it.each<[string, (t: ReturnType<typeof setup>) => void]>([
    ["the text changed", (t) => (t.view.state = { ...t.view.state, doc: {} })],
    ["the cursor moved", (t) => (t.view.state = { ...t.view.state, selection: { eq: () => false } })],
    ["the mode changed", (t) => (t.vim.visualMode = true)],
    ["the editor closed", (t) => (t.view.dom.isConnected = false)],
    ["it became read-only", (t) => (t.view.state = { ...t.view.state, readOnly: true })],
  ])("drops a late answer when %s", async (_why, change) => {
    const t = setup()
    t.system.text = "late"
    t.paste()
    change(t)
    await t.settle()
    expect(t.continuePaste).not.toHaveBeenCalled()
  })
})
