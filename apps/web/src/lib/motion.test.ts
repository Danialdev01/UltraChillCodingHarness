import { afterEach, describe, expect, it, vi } from "vitest"

import { glideFrom, MOTION, pageInFrom, playPageIn } from "./motion"

function element(columns: unknown[] = []) {
  const animations: { cancel: ReturnType<typeof vi.fn> }[] = []
  const animate = vi.fn(() => {
    const animation = { cancel: vi.fn() }
    animations.push(animation)
    return animation
  })
  return { animate, animations, querySelectorAll: () => columns, getClientRects: () => [1] }
}
const allow = (matches: boolean) => vi.stubGlobal("window", { matchMedia: () => ({ matches }) })

afterEach(() => vi.unstubAllGlobals())

describe("pageInFrom", () => {
  it("starts from nothing for another section, and keeps a section's own navigation on screen", () => {
    expect(pageInFrom("/aaa", "/aaa/terminal")).toBe(0)
    expect(pageInFrom("/setting/usage", "/setting/account")).toBe(0.7)
    expect(pageInFrom("/aaa", "/bbb")).toBe(0)
  })
})

describe("playPageIn", () => {
  it("cancels the animation a newer page replaces", () => {
    allow(true)
    const page = element()
    playPageIn(page as unknown as HTMLElement, 0)
    playPageIn(page as unknown as HTMLElement, 0)
    expect(page.animations[0]!.cancel).toHaveBeenCalledOnce()
    expect(page.animations[1]!.cancel).not.toHaveBeenCalled()
  })

  it("leaves a kept session's hidden column alone", () => {
    allow(true)
    const hidden = { ...element(), getClientRects: () => [] }
    const shown = element()
    playPageIn(element([hidden, shown]) as unknown as HTMLElement, 0)
    expect(hidden.animate).not.toHaveBeenCalled()
    expect(shown.animate).toHaveBeenCalledOnce()
  })

  it("does nothing under reduced motion", () => {
    allow(false)
    const page = element()
    playPageIn(page as unknown as HTMLElement, 0)
    glideFrom(page as unknown as HTMLElement, 100, MOTION.panelIn)
    expect(page.animate).not.toHaveBeenCalled()
  })
})
