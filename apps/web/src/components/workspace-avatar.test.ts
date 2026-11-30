import { describe, expect, it } from "vitest";
import { initials, workspaceToneIndex } from "./workspace-avatar";

describe("workspace avatar", () => {
  it("takes the first letters of two words, or two letters of one", () => {
    expect(initials("Strato Solutions")).toBe("SS");
    expect(initials("Planning")).toBe("PL");
    expect(initials("  ")).toBe("?");
  });

  it("gives a workspace the same one of eight colours every time", () => {
    const id = "ccd7719e-960b-44db-998a-b38e8f392dd1";
    expect(workspaceToneIndex(id)).toBe(workspaceToneIndex(id));
    for (const other of ["a", "b", "workspace-3", id]) {
      const index = workspaceToneIndex(other);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(index).toBeLessThan(8);
    }
  });
});
