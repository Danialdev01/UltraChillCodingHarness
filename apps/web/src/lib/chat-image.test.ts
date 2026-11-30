import { describe, expect, it } from "vitest"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { chatImageSource } from "./chat-image"
import { ChatImage, ChatImageHostProvider, ChatVideo, ToolMedia } from "../components/chat-image"
import { Markdown } from "../components/markdown"

const target = { hash: "project123", session: "session456" }

describe("chat images", () => {
  it("loads workspace images through the authenticated route for the current session", () => {
    const image = chatImageSource(".ucch/generated-images/dog%20portrait.png", target)
    expect(image.path).toBe(".ucch/generated-images/dog portrait.png")
    const url = new URL(image.src, "https://app.test")
    expect(url.pathname).toBe("/api/projects/project123/file/raw")
    expect(url.searchParams.get("session")).toBe("session456")
    expect(url.searchParams.get("path")).toBe(image.path)
  })

  it("refuses traversal and malformed local image references", () => {
    for (const path of ["../private.png", "%2e%2e/private.png", "x/../private.png", "x\\..\\private.png", "%GG.png", "script.html"]) {
      expect(chatImageSource(path, target)).toEqual({ src: "", path: null })
    }
  })

  it("preserves external images and images outside chat", () => {
    expect(chatImageSource("https://images.test/dog.png", target)).toEqual({ src: "https://images.test/dog.png", path: null })
    expect(chatImageSource("dog.png")).toEqual({ src: "dog.png", path: null })
  })

  it("renders image bytes with Copy, Regenerate and Save actions in chat", () => {
    const html = renderToStaticMarkup(createElement(ChatImageHostProvider, { value: { target, send: async () => {} } }, createElement(ChatImage, { src: "dog.png", alt: "Dog" })))
    expect(html).toContain('data-testid="chat-image"')
    expect(html).toContain("session=session456")
    expect(html).toContain("Copy image")
    expect(html).toContain("Regenerate")
    expect(html).toContain("Save to workspace")
    expect(html).toContain('alt="Dog"')
  })

  it("plays a local recording through the same route, and links a remote one", () => {
    const html = renderToStaticMarkup(createElement(ChatImageHostProvider, { value: { target } }, createElement(ChatVideo, { src: ".agent/browser/videos/flow.webm", alt: "Checkout" })))
    expect(html).toContain('data-testid="chat-video"')
    expect(html).toMatch(/<video[^>]+src="[^"]*file\/raw[^"]*session=session456/)
    expect(html).toContain("Download")
    const remote = renderToStaticMarkup(createElement(ChatImageHostProvider, { value: { target } }, createElement(ChatVideo, { src: "https://v.test/x.mp4", alt: "x" })))
    expect(remote).not.toContain("<video")
    expect(remote).toContain('href="https://v.test/x.mp4"')
  })

  it("plays a recording a reply embeds as Markdown", () => {
    const html = renderToStaticMarkup(createElement(ChatImageHostProvider, { value: { target } }, createElement(Markdown, null, "Here: ![flow](.agent/browser/videos/flow.webm)")))
    expect(html).toContain('data-testid="chat-video"')
  })

  it("shows a browser call's screenshots and recordings under it, only in a project", () => {
    const media = [
      { path: ".agent/browser/shots/home.png", kind: "image" as const },
      { path: ".agent/browser/videos/flow.webm", kind: "video" as const },
    ]
    const html = renderToStaticMarkup(createElement(ChatImageHostProvider, { value: { target } }, createElement(ToolMedia, { media })))
    expect(html).toContain('data-testid="tool-media"')
    expect(html).toMatch(/<img[^>]+shots%2Fhome\.png/)
    expect(html).toContain("<video")
    expect(renderToStaticMarkup(createElement(ToolMedia, { media }))).toBe("")
  })
})
