import { describe, expect, it } from "vitest";

import { controlOf, keySequence } from "./terminal-keys";

describe("controlOf", () => {
  it("maps letters of either case, and the punctuation Ctrl knows", () => {
    expect(controlOf("c")).toBe("\x03");
    expect(controlOf("C")).toBe("\x03");
    expect(controlOf("[")).toBe("\x1b");
    expect(controlOf(" ")).toBe("\x00");
    expect(controlOf("?")).toBe("\x7f");
  });

  it("leaves everything else alone", () => {
    for (const input of ["1", "é", "\r", "\x1b", "word", "\x1b[A", ""]) expect(controlOf(input)).toBe(input);
  });
});

describe("keySequence", () => {
  const plain = { application: false, ctrl: false };

  it("sends the arrows in the mode the program asked for", () => {
    expect(keySequence("up", plain)).toBe("\x1b[A");
    expect(keySequence("left", { ...plain, application: true })).toBe("\x1bOD");
    expect(keySequence("right", { application: true, ctrl: true })).toBe("\x1b[1;5C");
  });

  it("sends Esc, Tab and Ctrl+C whatever the mode", () => {
    for (const mode of [plain, { application: true, ctrl: true }]) {
      expect(keySequence("escape", mode)).toBe("\x1b");
      expect(keySequence("tab", mode)).toBe("\t");
      expect(keySequence("interrupt", mode)).toBe("\x03");
    }
  });
});
