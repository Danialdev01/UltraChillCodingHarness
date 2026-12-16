import { expect, it } from "vitest";
import { pairs, rankedMap, score } from "../scripts/repo-map-trial.js";

it("ranks by importing files, handles aliases and skips ambiguous exports", () => {
  const files = new Map([
    ["a.ts", "export type Zed = string;\nexport const Alpha = 1;\nexport const Both = 2;"],
    ["b.ts", "export const Both = 3;"],
    ["c.ts", 'import { type Zed as Z, Alpha, Alpha as A, Both } from "./a";'],
    ["d.ts", 'import type {\n Zed\n} from "./a";'],
  ]);
  expect(rankedMap(files)).toBe("a.ts Zed\na.ts Alpha\n");
  expect(rankedMap(files, 3)).toBe("a.ts Zed\n");
  expect(rankedMap(files, 2)).toBe("");
});

it("keeps the same pinned task and check in each arm", () => {
  const rows = pairs("map");
  expect(rows).toHaveLength(20);
  for (let i = 0; i < rows.length; i += 2) {
    expect(rows[i]).toMatchObject({ arm: "baseline", context: "" });
    expect(rows[i + 1]).toEqual({ ...rows[i], arm: "map", context: "map" });
  }
});

it("counts only paths absent from the prompt as new hints", () => {
  const result = score("apps/server/src/usage-report.ts");
  expect(result.tasksWithTarget).toBe(2);
  expect(result.tasksWithHints).toEqual(["fix-usage-report-wall-steps"]);
  expect(score("").tasksWithHints).toEqual([]);
});
