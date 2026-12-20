import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MOBILE_FONT_SIZE,
  MAX_MOBILE_FONT_SIZE,
  MIN_MOBILE_FONT_SIZE,
  MOBILE_FONT_SIZE,
  MOBILE_FONT_SIZE_SCRIPT,
  applyMobileFontSize,
} from "./mobile-font-size.js";

afterEach(() => vi.unstubAllGlobals());

function root() {
  const props = new Map<string, string>();
  return {
    props,
    element: {
      style: {
        setProperty: (k: string, v: string) => void props.set(k, v),
        removeProperty: (k: string) => void props.delete(k),
      },
    } as unknown as HTMLElement,
  };
}

describe("the phone font size", () => {
  it("is smaller than the browser's 16px by default, and clamps what it is given", () => {
    expect(DEFAULT_MOBILE_FONT_SIZE).toBeLessThan(16);
    expect(MOBILE_FONT_SIZE.parse(2)).toBe(MIN_MOBILE_FONT_SIZE);
    expect(MOBILE_FONT_SIZE.parse(90)).toBe(MAX_MOBILE_FONT_SIZE);
    expect(MOBILE_FONT_SIZE.parse("13")).toBe(13);
    expect(MOBILE_FONT_SIZE.parse("abc")).toBeNull();
  });

  it("is put on the page as a variable, and the default takes it off again", () => {
    const { props, element } = root();
    applyMobileFontSize(12, element);
    expect(props.get("--mobile-font-size")).toBe("12px");
    applyMobileFontSize(DEFAULT_MOBILE_FONT_SIZE, element);
    expect(props.has("--mobile-font-size")).toBe(false);
  });

  it("is painted before the first frame only from a valid stored whole number", () => {
    const paint = (stored: string | null) => {
      const { props, element } = root();
      vi.stubGlobal("localStorage", { getItem: () => stored });
      vi.stubGlobal("document", { documentElement: element });
      new Function(MOBILE_FONT_SIZE_SCRIPT)();
      return props.get("--mobile-font-size");
    };
    expect(paint("12")).toBe("12px");
    expect(paint(String(DEFAULT_MOBILE_FONT_SIZE))).toBeUndefined();
    expect(paint("40")).toBeUndefined();
    expect(paint("12.5")).toBeUndefined();
    expect(paint("red")).toBeUndefined();
    expect(paint(null)).toBeUndefined();
  });
});
