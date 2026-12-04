import { describe, expect, it } from "vitest";
import { parseRange } from "./http-range.js";

describe("parseRange (plan10 F3)", () => {
  const cases: [string | undefined, number, ReturnType<typeof parseRange>][] = [
    [undefined, 10, null],
    ["bytes=0-4", 10, { start: 0, end: 4 }],
    ["bytes=5-", 10, { start: 5, end: 9 }],
    ["bytes=-3", 10, { start: 7, end: 9 }],
    ["bytes=-30", 10, { start: 0, end: 9 }],
    ["bytes=8-100", 10, { start: 8, end: 9 }],
    ["bytes=10-", 10, "unsatisfiable"],
    ["bytes=5-2", 10, "unsatisfiable"],
    ["bytes=-0", 10, "unsatisfiable"],
    ["bytes=0-", 0, "unsatisfiable"],
    // Several ranges or another unit: the whole file.
    ["bytes=0-1,4-5", 10, null],
    ["items=0-1", 10, null],
    ["bytes=-", 10, null],
  ];
  for (const [header, size, expected] of cases) {
    it(`${header ?? "(none)"} of ${size}`, () => expect(parseRange(header, size)).toEqual(expected));
  }
});
