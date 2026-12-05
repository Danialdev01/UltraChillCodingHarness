import { describe, expect, it } from "vitest"

import { tldrawWillHide } from "./tldraw-license"

const at = (url: string) => {
  const { protocol, hostname } = new URL(url)
  return { protocol, hostname }
}

describe("tldrawWillHide", () => {
  it("is true only for a keyless production build over https on another host", () => {
    expect(tldrawWillHide(undefined, at("https://code.example.com/p"), "production")).toBe(true)
    expect(tldrawWillHide("", at("https://code.example.com/p"), "production")).toBe(true)
  })

  it("is false with a key, in development, over http, or on this machine", () => {
    expect(tldrawWillHide("tldraw-key", at("https://code.example.com/p"), "production")).toBe(false)
    expect(tldrawWillHide(undefined, at("https://code.example.com/p"), "development")).toBe(false)
    expect(tldrawWillHide(undefined, at("http://code.example.com/p"), "production")).toBe(false)
    for (const local of ["https://localhost:3000", "https://127.0.0.1", "https://[::1]:3000", "https://app.localhost"]) {
      expect(tldrawWillHide(undefined, at(local), "production")).toBe(false)
    }
  })
})
