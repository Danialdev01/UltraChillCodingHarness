import { expect, it } from "vitest";
import { effortByIntent } from "./effort-routing.js";

const turn = { text: "Change the label to Save.", supported: ["low", "medium"], modelDefault: "high" } as const;

it("lowers effort for drafts, research and narrow edits", () => {
  expect(effortByIntent(turn)).toEqual({ effort: "low", reason: "small-edit" });
  expect(effortByIntent({ ...turn, planDraft: true })?.effort).toBe("medium");
  expect(effortByIntent({ ...turn, mode: "research" })?.effort).toBe("medium");
});

it.each(["why", "debug", "refactor", "investigate", "and test", "it. Do more", "it\nnext"])("rejects %s", suffix => {
  expect(effortByIntent({ ...turn, text: "Change the label " + suffix })).toBeNull();
});

it("respects explicit choices, supported levels and defaults", () => {
  expect(effortByIntent({ ...turn, explicit: "off" })).toBeNull();
  expect(effortByIntent({ ...turn, supported: ["medium"] })).toBeNull();
  expect(effortByIntent({ ...turn, modelDefault: "low" })).toBeNull();
  expect(effortByIntent({ ...turn, modelDefault: "low", planDraft: true })).toBeNull();
});
