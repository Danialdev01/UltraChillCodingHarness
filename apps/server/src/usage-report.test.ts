import { describe, expect, it } from "vitest";

import { safeTimeZone, wallSteps } from "./usage-report.js";

describe("safeTimeZone", () => {
  it("keeps a zone Intl knows and falls back to UTC otherwise", () => {
    expect(safeTimeZone("Asia/Kuala_Lumpur")).toBe("Asia/Kuala_Lumpur");
    expect(safeTimeZone("Mars/Olympus")).toBe("UTC");
    expect(safeTimeZone("'; drop table turns; --")).toBe("UTC");
    expect(safeTimeZone(undefined)).toBe("UTC");
  });
});

describe("wallSteps", () => {
  it("steps days from the first bucket to the last, both included", () => {
    expect(wallSteps("2026-11-27T00:00:00", "2026-11-29T00:00:00", "day")).toEqual([
      "2026-11-27T00:00:00",
      "2026-11-28T00:00:00",
      "2026-11-29T00:00:00",
    ]);
  });

  it("steps hours within today", () => {
    const hours = wallSteps("2026-11-29T00:00:00", "2026-11-29T09:00:00", "hour");
    expect(hours).toHaveLength(10);
    expect(hours.at(-1)).toBe("2026-11-29T09:00:00");
  });

  it("crosses a month end", () => {
    expect(wallSteps("2026-10-31T00:00:00", "2026-11-01T00:00:00", "day")).toEqual(["2026-10-31T00:00:00", "2026-11-01T00:00:00"]);
  });
});
