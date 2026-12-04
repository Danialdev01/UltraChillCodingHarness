import { describe, expect, it } from "vitest";
import { DESIGN_PRESETS, designPath, emptyDesign, isDesignPath, parseDesign, serializeDesign } from "./design.js";

describe("design files", () => {
  it("round-trips a design through its text", () => {
    const doc = emptyDesign("Spring sale", DESIGN_PRESETS[0]);
    expect(parseDesign(serializeDesign(doc))).toEqual(doc);
  });

  it("names the file after the title", () => {
    expect(designPath("Spring sale!")).toBe("designs/spring-sale.design.json");
    expect(designPath("???")).toBe("designs/design.design.json");
    expect(isDesignPath("designs/a.design.json")).toBe(true);
    expect(isDesignPath("designs/a.json")).toBe(false);
  });

  it("keeps what it can read and drops the rest", () => {
    const doc = parseDesign(
      JSON.stringify({
        title: "",
        nodes: [
          { id: "a", type: "rect", x: 1, y: 2, w: 3, h: 4, fill: "#fff", radius: "big" },
          { id: "a", type: "text", text: "Hi", size: 20, font: "comic" },
          { type: "image" },
          { type: "triangle", x: 0 },
          "nonsense",
          { id: "l", type: "line", x: 0, y: 0, dx: 10 },
        ],
      }),
      "fallback",
    );
    expect(doc.title).toBe("fallback");
    expect(doc.nodes).toEqual([
      { id: "a", type: "rect", x: 1, y: 2, w: 3, h: 4, fill: "#fff" },
      { id: "a-2", type: "text", x: 0, y: 0, text: "Hi", size: 20 },
      { id: "l", type: "line", x: 0, y: 0, dx: 10, dy: 0 },
    ]);
  });

  it("throws only on text that is not JSON", () => {
    expect(() => parseDesign("{")).toThrow();
    expect(parseDesign("[]").nodes).toEqual([]);
  });
});
