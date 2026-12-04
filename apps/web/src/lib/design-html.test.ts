import { describe, expect, it } from "vitest"

import { DESIGN_HTML_CSP, isLocalRef, localRefs, prepareDesignHtml, resolveRelative } from "./design-html"

describe("a design's HTML part", () => {
  it("resolves references against the part's folder, never out of the tree", () => {
    expect(resolveRelative("designs/p/hero.html", "photo.png")).toBe("designs/p/photo.png")
    expect(resolveRelative("designs/p/hero.html", "../assets/a%20b.png?v=2")).toBe("designs/assets/a b.png")
    expect(resolveRelative("hero.html", "../../etc/passwd")).toBeNull()
  })

  it("tells local references from the rest", () => {
    expect(isLocalRef("img/a.png")).toBe(true)
    for (const ref of ["https://x/a.png", "//cdn/a.png", "data:image/png;base64,", "#top", "/abs.png", "mailto:a@b"]) {
      expect(isLocalRef(ref)).toBe(false)
    }
  })

  it("collects assets but not page links", () => {
    const html = `<img src="a.png"><a href="next.html">x</a><link href="s.css"><div style="background:url('b.jpg')"></div><img src="https://x/c.png">`
    expect(localRefs(html).sort()).toEqual(["a.png", "b.jpg", "s.css"])
  })

  it("inlines what it can fetch and puts the CSP first", async () => {
    const html = `<html><head><title>x</title></head><body><img src="a.png"><img src="missing.png"><div style="background:url(a.png)"></div></body></html>`
    const out = await prepareDesignHtml(html, "designs/p/hero.html", async (path) =>
      path === "designs/p/a.png" ? "data:image/png;base64,AAA" : null,
    )
    expect(out).toContain(`<head><meta http-equiv="Content-Security-Policy" content="${DESIGN_HTML_CSP}">`)
    expect(out).toContain(`<img src="data:image/png;base64,AAA">`)
    expect(out).toContain(`url(data:image/png;base64,AAA)`)
    expect(out).toContain(`<img src="missing.png">`)
    expect(DESIGN_HTML_CSP).toContain("connect-src 'none'")
  })

  it("wraps a fragment in a document", async () => {
    const out = await prepareDesignHtml("<h1>Hi</h1>", "designs/a.html", async () => null)
    expect(out.startsWith("<!doctype html><html><head><meta")).toBe(true)
    expect(out).toContain("<body><h1>Hi</h1></body>")
  })
})
