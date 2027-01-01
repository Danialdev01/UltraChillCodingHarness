import { describe, expect, it } from "vitest";
import {
  DRAWIO_ORIGIN,
  drawioEmbedUrl,
  drawioOrigin,
  drawioServer,
  drawioExportMessage,
  drawioLoadMermaidMessage,
  drawioLoadMessage,
  parseDrawioMessage,
} from "./drawio-protocol";

describe("parseDrawioMessage", () => {
  it("reads the events the block acts on", () => {
    expect(parseDrawioMessage('{"event":"init"}', DRAWIO_ORIGIN)).toEqual({ event: "init" });
    expect(parseDrawioMessage('{"event":"save","xml":"<x/>","exit":true}', DRAWIO_ORIGIN)).toEqual({
      event: "save",
      xml: "<x/>",
      exit: true,
    });
    expect(
      parseDrawioMessage('{"event":"export","format":"xmlsvg","data":"data:image/svg+xml;base64,AA"}', DRAWIO_ORIGIN),
    ).toEqual({ event: "export", format: "xmlsvg", data: "data:image/svg+xml;base64,AA", xml: "" });
    expect(parseDrawioMessage('{"event":"exit"}', DRAWIO_ORIGIN)).toEqual({ event: "exit" });
  });

  it("refuses the wrong origin, non-strings, bad JSON, and unknown events", () => {
    expect(parseDrawioMessage('{"event":"init"}', "https://evil.example")).toBeNull();
    expect(parseDrawioMessage({ event: "init" }, DRAWIO_ORIGIN)).toBeNull();
    expect(parseDrawioMessage("{nope", DRAWIO_ORIGIN)).toBeNull();
    expect(parseDrawioMessage('{"event":"configure"}', DRAWIO_ORIGIN)).toBeNull();
    expect(parseDrawioMessage('{"event":"save"}', DRAWIO_ORIGIN)).toBeNull();
  });
});

describe("outgoing messages", () => {
  it("load carries the xml and asks for autosave", () => {
    expect(JSON.parse(drawioLoadMessage("<x/>"))).toMatchObject({ action: "load", xml: "<x/>", autosave: 1 });
  });

  it("Mermaid is loaded through a descriptor, and the drawing or the error read back", () => {
    expect(JSON.parse(drawioLoadMermaidMessage("flowchart LR"))).toEqual({
      action: "load",
      descriptor: { format: "mermaid", data: "flowchart LR" },
      autosave: 1,
    });
    const reply = (rest: object) => JSON.stringify({ event: "load", message: { action: "load", descriptor: { format: "mermaid" } }, ...rest });
    expect(parseDrawioMessage(reply({ xml: "<x/>" }), DRAWIO_ORIGIN)).toEqual({ event: "load", mermaid: true, xml: "<x/>", error: null });
    expect(parseDrawioMessage(reply({ error: "bad" }), DRAWIO_ORIGIN)).toEqual({ event: "load", mermaid: true, xml: "", error: "bad" });
    // The answer to an ordinary load is not a drawing of anything new.
    expect(parseDrawioMessage('{"event":"load","xml":"<x/>","message":{"action":"load","xml":""}}', DRAWIO_ORIGIN)).toMatchObject({ mermaid: false });
  });

  it("export asks for svg with the source embedded", () => {
    expect(JSON.parse(drawioExportMessage("<x/>"))).toMatchObject({ action: "export", format: "xmlsvg" });
  });

  it("the embed url uses the json protocol and follows the theme", () => {
    expect(drawioEmbedUrl(true)).toContain("proto=json");
    expect(drawioEmbedUrl(true)).toContain("ui=dark");
    expect(drawioEmbedUrl(false)).toContain("ui=kennedy");
    expect(drawioEmbedUrl(false).startsWith(DRAWIO_ORIGIN)).toBe(true);
  });
});

describe("a configured draw.io server", () => {
  it("is used when it is an http(s) URL, without a trailing slash", () => {
    expect(drawioServer("https://drawio.example.com/")).toBe("https://drawio.example.com");
    expect(drawioServer("http://localhost:8080/drawio")).toBe("http://localhost:8080/drawio");
  });

  it("falls back to the public editor when unset or not a web URL", () => {
    expect(drawioServer(null)).toBe(DRAWIO_ORIGIN);
    expect(drawioServer("  ")).toBe(DRAWIO_ORIGIN);
    expect(drawioServer("javascript:alert(1)")).toBe(DRAWIO_ORIGIN);
    expect(drawioServer("not a url")).toBe(DRAWIO_ORIGIN);
  });

  it("embeds from that server and accepts messages only from its origin", () => {
    const server = "https://drawio.example.com/sub";
    const url = drawioEmbedUrl(false, server, "file");
    expect(url.startsWith(`${server}/?`)).toBe(true);
    expect(url).toContain("noExitBtn=1");
    expect(url).toContain("saveAndExit=0");
    const origin = drawioOrigin(server);
    expect(origin).toBe("https://drawio.example.com");
    expect(parseDrawioMessage('{"event":"init"}', origin, origin)).toEqual({ event: "init" });
    expect(parseDrawioMessage('{"event":"init"}', DRAWIO_ORIGIN, origin)).toBeNull();
  });
});
