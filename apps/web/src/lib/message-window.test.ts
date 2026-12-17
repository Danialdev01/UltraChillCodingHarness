import { expect, it } from "vitest"

import { FIRST_MESSAGES, growWindow, messageShift, windowStart } from "./message-window"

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

it("keeps a window pinned by older messages pinned, however few are below it", () => {
  // 6 drawn, 14 more arrived above: they wait for the window to grow.
  expect(windowStart(20, 14)).toBe(14)
})

const prompt = (n: number) => ({ role: "user", text: `p${n}`, startedAt: n })
const answer = (n: number) => ({ role: "assistant", text: "", turnId: `t${n}`, startedAt: n })

it("counts the messages that came in above, and those let go of", () => {
  const all = [prompt(1), answer(1), prompt(2), answer(2), prompt(3), answer(3)]
  expect(messageShift(all.slice(4), all)).toBe(4)
  expect(messageShift(all, all.slice(2))).toBe(-2)
  expect(messageShift(all.slice(0, 4), all)).toBe(0)
  // A turn that arrived in two parts: its answer was first, now its prompt is.
  expect(messageShift(all.slice(3), all.slice(2))).toBe(1)
})

it("does not move for a sent message replaced by the stored one", () => {
  expect(messageShift([], [prompt(1)])).toBe(0)
  expect(messageShift([prompt(1)], [{ ...prompt(1), startedAt: 5 }])).toBe(0)
})
