import { expect, it } from "vitest"

import { FIRST_MESSAGES, growWindow, windowStart } from "./message-window"

it("starts at the newest messages, and draws a short conversation whole", () => {
  expect(windowStart(5, null)).toBe(0)
  expect(windowStart(300, null)).toBe(300 - FIRST_MESSAGES)
})

it("grows back to the first message and stays there as more arrive", () => {
  let at: number | null = windowStart(45, null)
  while (at > 0) at = growWindow(at)
  expect(at).toBe(0)
  expect(windowStart(60, at)).toBe(0)
})

it("never drops a drawn message when new ones arrive mid-way", () => {
  const at = growWindow(windowStart(100, null))
  expect(windowStart(101, at)).toBe(at)
})

it("starts over from the end of a conversation that was cut short", () => {
  expect(windowStart(30, 200)).toBe(10)
})
