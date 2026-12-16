import { describe, expect, it, vi } from "vitest"

import { KEPT_PANELS, panelKeyOf, PanelStore, unsavedPaths } from "./panel-state"
import type { Project } from "./session"

const project = (id: string) => ({ id }) as Project

describe("PanelStore", () => {
  it("gives each session its own panel, kept as it was left", () => {
    const store = new PanelStore(() => {})
    store.open("a", project("p"))
    store.setters("a").setMode("file")
    store.setters("a").setTabs(["a.ts"])
    store.open("b", project("p"))
    expect(store.get("b")).toMatchObject({ mode: "chat", tabs: [], sidebar: null })
    store.open("a", project("p"))
    expect(store.get("a")).toMatchObject({ mode: "file", tabs: ["a.ts"] })
  })

  it("puts a file that arrives late in the session that asked for it", () => {
    const store = new PanelStore(() => {})
    store.open("a", project("p"))
    const { setBuffers } = store.setters("a")
    store.open("b", project("p"))
    setBuffers((current) => ({ ...current, "x.ts": "from a" }))
    expect(store.get("a").buffers).toEqual({ "x.ts": "from a" })
    expect(store.get("b").buffers).toEqual({})
  })

  it("lets old panels go but never unsaved edits, and drops writes to one that is gone", () => {
    const store = new PanelStore(() => {})
    store.open("edited", project("p"))
    store.setters("edited").setBuffers({ "x.ts": "mine" })
    store.setters("edited").setSaved({ "x.ts": "disk" })
    store.open("clean", project("p"))
    const late = store.setters("clean")
    for (let i = 0; i <= KEPT_PANELS; i++) store.open(`s${i}`, project("p"))
    expect(store.has("edited")).toBe(true)
    expect(store.has("clean")).toBe(false)
    late.setMode("git")
    expect(store.has("clean")).toBe(false)
  })

  it("reports only real changes", () => {
    const changed = vi.fn()
    const store = new PanelStore(changed)
    store.open("a", project("p"))
    changed.mockClear()
    store.setters("a").setMode("chat")
    store.setters(null).setMode("git")
    expect(changed).not.toHaveBeenCalled()
    expect(store.setters("a")).toBe(store.setters("a"))
  })
})

it("counts an edit to a live file as saved", () => {
  expect(unsavedPaths({ buffers: { a: "1", b: "2" }, saved: {}, live: new Set(["a"]) })).toEqual(["b"])
})

it("keys a panel by its page's session before its tree", () => {
  expect(panelKeyOf({ id: "p", sessionHash: null })).toBe("p:")
  expect(panelKeyOf({ id: "p", sessionHash: "t", panelKey: "p/x" })).toBe("p/x")
})
