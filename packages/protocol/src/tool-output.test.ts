import { describe, expect, it } from "vitest";
import {
  CAPTURE_HEAD_BYTES,
  CAPTURE_TAIL_BYTES,
  lineCount,
  newOutputHandle,
  OUTPUT_HANDLE_PATTERN,
  outputExcerpt,
  outputHandleIn,
  outputMarker,
  utf8Bytes,
} from "./tool-output.js";

const HANDLE = "out_abcdefgh23";

describe("tool output helpers", () => {
  it("makes handles the marker pattern recognises", () => {
    for (let i = 0; i < 50; i++) expect(newOutputHandle()).toMatch(new RegExp(`^${OUTPUT_HANDLE_PATTERN.source}$`));
    expect(outputHandleIn(`x\n${outputMarker(HANDLE, 10, 1)}\ny`)).toBe(HANDLE);
    expect(outputHandleIn("nothing here")).toBeNull();
  });

  it("counts lines without counting a trailing newline", () => {
    expect(lineCount("")).toBe(0);
    expect(lineCount("a")).toBe(1);
    expect(lineCount("a\n")).toBe(1);
    expect(lineCount("a\nb")).toBe(2);
  });

  it("leaves text that fits untouched", () => {
    const text = "x".repeat(CAPTURE_HEAD_BYTES + CAPTURE_TAIL_BYTES);
    expect(outputExcerpt(text, HANDLE)).toEqual({ content: text, hiddenBytes: 0, hiddenLines: 0 });
  });

  it("cuts head and tail at line boundaries and accounts for the middle", () => {
    const lines = Array.from({ length: 1000 }, (_, i) => `line ${String(i).padStart(4, "0")} ${"-".repeat(20)}`);
    const text = `${lines.join("\n")}\n`;
    const excerpt = outputExcerpt(text, HANDLE);
    const [head, rest] = excerpt.content.split(`\n\n${outputMarker(HANDLE, excerpt.hiddenBytes, excerpt.hiddenLines)}\n\n`);
    expect(rest).toBeDefined();
    // Every visible line is whole.
    for (const line of [...head!.split("\n"), ...rest!.trimEnd().split("\n")]) expect(lines).toContain(line);
    expect(utf8Bytes(head!)).toBeLessThanOrEqual(CAPTURE_HEAD_BYTES);
    expect(utf8Bytes(rest!)).toBeLessThanOrEqual(CAPTURE_TAIL_BYTES);
    // Head + hidden + tail is the whole.
    expect(utf8Bytes(head!) + 1 + excerpt.hiddenBytes + utf8Bytes(rest!)).toBe(utf8Bytes(text));
    expect(head!.split("\n").length + excerpt.hiddenLines + rest!.trimEnd().split("\n").length).toBe(1000);
  });

  it("cuts a single huge line at the budget", () => {
    const excerpt = outputExcerpt("y".repeat(50_000), HANDLE);
    expect(excerpt.hiddenBytes).toBe(50_000 - CAPTURE_HEAD_BYTES - CAPTURE_TAIL_BYTES);
    expect(excerpt.content).toContain(HANDLE);
  });
});
