import { describe, expect, it } from "vitest"

import { overlaps } from "./device-area"

const box = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom })

describe("overlaps", () => {
  it("tells something over the area from something beside it", () => {
    expect(overlaps(box(300, 50, 1000, 800), box(200, 700, 400, 900))).toBe(true)
    expect(overlaps(box(300, 50, 1000, 800), box(0, 50, 300, 800))).toBe(false)
  })
})
