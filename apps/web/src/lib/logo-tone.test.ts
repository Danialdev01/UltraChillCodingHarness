import { describe, expect, it } from "vitest"

import { toneOfPixels } from "./logo-tone.js"

const px = (...pixels: [number, number, number, number][]) => pixels.flat()

describe("toneOfPixels", () => {
  it("calls black ink dark and white ink light", () => {
    expect(toneOfPixels(px([0, 0, 0, 255], [20, 20, 20, 255]))).toBe("dark")
    expect(toneOfPixels(px([255, 255, 255, 255], [230, 230, 230, 255]))).toBe("light")
  })

  it("ignores the transparent background around the mark", () => {
    // A white mark on a transparent field that is black underneath.
    expect(toneOfPixels(px([0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [255, 255, 255, 255]))).toBe("light")
  })

  it("weighs colours by how light they look", () => {
    expect(toneOfPixels(px([0, 0, 255, 255]))).toBe("dark") // blue
    expect(toneOfPixels(px([255, 255, 0, 255]))).toBe("light") // yellow
  })

  it("has no say on an empty or fully transparent image", () => {
    expect(toneOfPixels([])).toBeNull()
    expect(toneOfPixels(px([255, 255, 255, 0]))).toBeNull()
  })
})
