import { afterEach, describe, expect, it, vi } from "vitest"
import {
  EDITOR_LINE_HEIGHT_EVENT,
  EDITOR_LINE_HEIGHT_STORAGE_KEY,
  editorLineHeightPx,
  parseEditorLineHeight,
  readEditorLineHeight,
  watchEditorLineHeight,
  writeEditorLineHeight,
} from "./editor-line-height"

function store() {
  const data = new Map<string, string>()
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  })
  return data
}

/** No DOM in these tests: see editor-keybindings.test.ts. */
function dom() {
  const doc = new EventTarget()
  const win = new EventTarget()
  vi.stubGlobal("document", doc)
  vi.stubGlobal("addEventListener", win.addEventListener.bind(win))
  vi.stubGlobal("removeEventListener", win.removeEventListener.bind(win))
  return { doc, win }
}

afterEach(() => vi.unstubAllGlobals())

describe("parsing a line height", () => {
  it("accepts a multiple to one decimal place, clamped to the readable range", () => {
    expect(parseEditorLineHeight(1.5)).toBe(1.5)
    expect(parseEditorLineHeight("1.84")).toBe(1.8)
    expect(parseEditorLineHeight(0.2)).toBe(1)
    expect(parseEditorLineHeight(9)).toBe(3)
  })

  it("reads nothing, or what is not a number, as automatic", () => {
    expect(parseEditorLineHeight(null)).toBeNull()
    expect(parseEditorLineHeight("")).toBeNull()
    expect(parseEditorLineHeight("tall")).toBeNull()
  })
})

describe("keeping it", () => {
  it("is automatic until chosen, and forgets the choice on going back", () => {
    const data = store()
    dom()
    expect(readEditorLineHeight()).toBeNull()
    expect(writeEditorLineHeight(1.6)).toBe(1.6)
    expect(data.get(EDITOR_LINE_HEIGHT_STORAGE_KEY)).toBe("1.6")
    expect(readEditorLineHeight()).toBe(1.6)
    writeEditorLineHeight(null)
    expect(data.has(EDITOR_LINE_HEIGHT_STORAGE_KEY)).toBe(false)
  })

  it("announces a change in this tab and hears one from another", () => {
    store()
    const { doc, win } = dom()
    const heard: (number | null)[] = []
    const stop = watchEditorLineHeight((h) => heard.push(h))
    doc.dispatchEvent(new CustomEvent(EDITOR_LINE_HEIGHT_EVENT, { detail: 2 }))
    win.dispatchEvent(Object.assign(new Event("storage"), { key: EDITOR_LINE_HEIGHT_STORAGE_KEY, newValue: null }))
    stop()
    doc.dispatchEvent(new CustomEvent(EDITOR_LINE_HEIGHT_EVENT, { detail: 1.2 }))
    expect(heard).toEqual([2, null])
  })
})

describe("in pixels", () => {
  it("keeps the shipped look when automatic", () => {
    expect(editorLineHeightPx(12, null)).toBeCloseTo(22.8)
  })

  it("multiplies the font size when chosen", () => {
    expect(editorLineHeightPx(14, 1.5)).toBe(21)
  })
})
