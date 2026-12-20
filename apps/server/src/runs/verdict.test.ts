import { describe, expect, it } from "vitest";
import { checkVerdict, type EvidenceResolver } from "./verdict.js";

/** `run_feature_verdict` as the harness takes it (plan15 L5b). */

const since = new Date("2026-12-20T10:00:00Z");

function resolver(outputs: Record<string, number | null>, files: Record<string, Date> = {}): EvidenceResolver {
  return {
    since,
    output: async (id) => (id in outputs ? { exitCode: outputs[id]!, title: `cmd ${id}` } : null),
    file: async (path) => (path in files ? { modifiedAt: files[path]! } : null),
  };
}

const ok = "out_abcdefghij";
const failed = "out_bcdefghijk";
const unknownExit = "out_cdefghijkl";
const shot = ".agent/session/shots/pair-2.png";
const evidence = resolver({ [ok]: 0, [failed]: 1, [unknownExit]: null }, { [shot]: new Date("2026-12-20T10:05:00Z"), ".agent/session/shots/old.png": new Date("2026-12-19T10:00:00Z") });
const expected = { featureIds: ["f-012"] };

describe("checkVerdict", () => {
  it("passes a verdict whose every criterion meets its threshold and cites evidence that resolves", async () => {
    const checked = await checkVerdict({
      featureId: "f-012",
      verdict: "pass",
      criteria: [
        { name: "functionality", score: 5, threshold: 4, evidence: [ok, shot] },
        { name: "no regressions", score: 4, threshold: 4, evidence: [ok] },
      ],
    }, expected, evidence);
    expect(checked).toMatchObject({ ok: true, verdict: { verdict: "pass", below: [], downgraded: false } });
  });

  it("fails a pass with a criterion below its threshold, and says which", async () => {
    const checked = await checkVerdict({
      featureId: "f-012",
      verdict: "pass",
      criteria: [
        { name: "functionality", score: 2, threshold: 4, evidence: [ok] },
        { name: "no regressions", score: 5, threshold: 4, evidence: [ok] },
      ],
    }, expected, evidence);
    expect(checked.ok && checked.verdict).toMatchObject({ verdict: "fail", downgraded: true, below: ["functionality 2/4"] });
    expect(checked.ok && checked.verdict.repro).toContain("Below threshold: functionality 2/4");
  });

  it("raises a threshold below the minimum, so a pass cannot ask for nothing", async () => {
    const checked = await checkVerdict({ featureId: "f-012", verdict: "pass", criteria: [{ name: "functionality", score: 1, threshold: 0, evidence: [ok] }] }, expected, evidence);
    expect(checked.ok && checked.verdict).toMatchObject({ verdict: "fail", below: ["functionality 1/3"] });
  });

  it("refuses a pass whose evidence does not resolve: unknown, failed, without an exit code, old, or not a capture", async () => {
    const cases: [string[], RegExp][] = [
      [["out_zzzzzzzzzz"], /not an output of this evaluation/],
      [[failed], /exited 1/],
      [[unknownExit], /no recorded exit code/],
      [[".agent/session/shots/old.png"], /before this evaluation began/],
      [[".agent/session/shots/missing.png"], /does not exist/],
      [["src/app.ts"], /neither an out_… id nor a screenshot/],
      [[".agent/session/attachments/x.png"], /neither/],
      [["../.agent/session/shots/pair-2.png"], /neither/],
      [[], /cites no evidence/],
    ];
    for (const [ids, error] of cases) {
      const checked = await checkVerdict({ featureId: "f-012", verdict: "pass", criteria: [{ name: "functionality", score: 5, threshold: 4, evidence: ids }] }, expected, evidence);
      expect(checked.ok, ids.join()).toBe(false);
      expect(!checked.ok && checked.error).toMatch(error);
    }
  });

  it("takes a fail without resolving its evidence, but not without a repro", async () => {
    const criteria = [{ name: "functionality", score: 1, threshold: 4, evidence: ["out_zzzzzzzzzz"] }];
    expect(await checkVerdict({ featureId: "f-012", verdict: "fail", criteria, repro: "The list is empty until reload." }, expected, evidence)).toMatchObject({
      ok: true,
      verdict: { verdict: "fail", downgraded: false },
    });
    expect(await checkVerdict({ featureId: "f-012", verdict: "fail", criteria }, expected, evidence)).toMatchObject({ ok: false, error: expect.stringContaining("repro") });
  });

  it("refuses a verdict on a feature this evaluation is not about, or one that does not fit", async () => {
    expect(await checkVerdict({ featureId: "f-001", verdict: "pass", criteria: [{ name: "x", score: 5, threshold: 4, evidence: [ok] }] }, expected, evidence)).toMatchObject({ ok: false, error: expect.stringContaining("not f-001") });
    expect(await checkVerdict({ featureId: "f-012", verdict: "maybe", criteria: [] }, expected, evidence)).toMatchObject({ ok: false });
    expect(await checkVerdict({ featureId: "f-012", verdict: "pass", criteria: [{ name: "x", score: 9, threshold: 4, evidence: [ok] }] }, expected, evidence)).toMatchObject({ ok: false });
  });
});
