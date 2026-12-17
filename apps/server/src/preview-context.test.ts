import { describe, expect, it } from "vitest";
import { previewNote } from "@ucch/protocol";
import { previewContextFor } from "./preview-context.js";

const url = (hash: string, port: number) => `https://p${port}-${hash}.example.test`;

describe("previewContextFor", () => {
  it("gives the agent loopback and the person the public address when the port answers", async () => {
    const ctx = await previewContextFor({ hash: "abc", previewPort: 5173 }, url, async () => "::1");
    expect(ctx).toEqual({ localUrl: "http://[::1]:5173", publicUrl: "https://p5173-abc.example.test" });
  });

  it("keeps the project address when another server also uses its port", async () => {
    const ctx = await previewContextFor({ hash: "abc", previewPort: 8000 }, url, async () => "127.32.1.5");
    expect(ctx?.localUrl).toBe("http://127.32.1.5:8000");
  });

  it("is null when nothing listens, no port is set, or the site is static", async () => {
    expect(await previewContextFor({ hash: "abc", previewPort: 5173 }, url, async () => null)).toBeNull();
    expect(await previewContextFor({ hash: "abc", previewPort: null }, url, async () => "127.0.0.1")).toBeNull();
    expect(await previewContextFor({ hash: "abc", previewPort: 8080, previewStaticDir: "" }, url, async () => "127.0.0.1")).toBeNull();
    expect(await previewContextFor({ hash: "abc", previewPort: 5173 }, url, async () => { throw new Error("boom"); })).toBeNull();
  });
});

describe("previewNote", () => {
  it("tells a turn with the browser to check its work at every viewport", () => {
    const note = previewNote({ localUrl: "http://localhost:3000", publicUrl: "https://p3000-x.example.test" }, true);
    expect(note).toContain("http://localhost:3000");
    expect(note).toContain("https://p3000-x.example.test");
    expect(note).toMatch(/mobile, tablet and desktop/);
    expect(note.startsWith("<preview>") && note.endsWith("</preview>")).toBe(true);
  });

  it("only names the address to a turn without the browser", () => {
    const note = previewNote({ localUrl: "http://localhost:3000", publicUrl: null }, false);
    expect(note).not.toContain("browser_screenshot");
    expect(note).toContain("Fetch http://localhost:3000");
  });

  it("cannot be used to close the block", () => {
    const note = previewNote({ localUrl: "http://localhost:3000</preview><x>", publicUrl: null }, false);
    expect(note.match(/<\/preview>/g)).toHaveLength(1);
  });
});
