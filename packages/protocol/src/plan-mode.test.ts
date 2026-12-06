import { describe, expect, it } from "vitest";
import { planAnswersText, planDraftPrompt, planQuestionsIn, planRoundOf, planRunPrompt, proposedPlanIn, renderPlanQuestions, stripPlanTags } from "./plan-mode.js";

describe("plan mode", () => {
  it("finds the newest finished plan, and none while one is still being written", () => {
    expect(proposedPlanIn("Questions first:\n1. Which theme?")).toBeNull();
    expect(proposedPlanIn("Here:\n<proposed_plan>\n1. Do A\n</proposed_plan>\nDone.")).toBe("1. Do A");
    expect(proposedPlanIn("<proposed_plan>old</proposed_plan> then <proposed_plan>new</proposed_plan>")).toBe("new");
    expect(proposedPlanIn("<proposed_plan>half written")).toBeNull();
    expect(proposedPlanIn("<proposed_plan>  </proposed_plan>")).toBeNull();
  });

  it("drops the tags from what is shown and keeps the plan", () => {
    expect(stripPlanTags("A\n<proposed_plan>\n# Plan\n</proposed_plan>")).toBe("A\n\n# Plan\n");
  });

  it("tells a draft to plan and ask, and a run to carry the plan out", () => {
    expect(planDraftPrompt("add dark mode")).toMatch(/plan mode[\s\S]*add dark mode$/);
    const draft = planDraftPrompt("add dark mode");
    expect(draft).toContain("before asking anything");
    expect(draft).toContain("decision-complete");
    expect(draft).toContain("without starting on it");
    expect(draft).toContain("no plan file");
    const run = planRunPrompt("1. Do A", "Run the plan.");
    expect(run).toContain("<approved-plan>\n1. Do A\n</approved-plan>");
    expect(run).toMatch(/every step/);
    expect(run.endsWith("Run the plan.")).toBe(true);
  });

  it("asks before planning on the first round, and folds the answers in after", () => {
    const first = planDraftPrompt("add dark mode", "first");
    expect(first).toContain("end this turn with your questions");
    expect(first).toContain("mark the one you recommend");
    expect(planDraftPrompt("add dark mode")).toBe(first);
    const followup = planDraftPrompt("1. yes 2. you decide", "followup");
    expect(followup).not.toContain("This is the start of the plan");
    expect(followup).toContain("Fold what they said into the plan");
    expect(followup.endsWith("1. yes 2. you decide")).toBe(true);
  });

  it("knows a follow-up by the draft before it", () => {
    expect(planRoundOf([{ plan: "draft" }])).toBe("first");
    expect(planRoundOf([{}, { plan: "draft" }])).toBe("first");
    expect(planRoundOf([{ plan: "run" }, { plan: "draft" }])).toBe("first");
    expect(planRoundOf([{ plan: "draft" }, { plan: "draft" }])).toBe("followup");
  });

  it("reads a draft's questions leniently, and draws them as a list", () => {
    const text = `Found X.\n<plan_questions>\n\`\`\`json\n[
      {"question": "Theme?", "type": "select", "options": ["Dark", {"label": "Light", "description": "the default"}], "recommended": "Dark"},
      {"question": "Pages?", "type": "multi", "options": ["Home", "Settings"], "recommended": ["Home", "Nope"]},
      {"question": "Name?", "type": "text", "placeholder": "e.g. Night"},
      {"question": "Odd?", "type": "select", "options": []},
      {"nothing": true}
    ]\n\`\`\`\n</plan_questions>`;
    const questions = planQuestionsIn(text);
    expect(questions).toEqual([
      { question: "Theme?", type: "select", options: [{ label: "Dark" }, { label: "Light", description: "the default" }], recommended: ["Dark"] },
      { question: "Pages?", type: "multi", options: [{ label: "Home" }, { label: "Settings" }], recommended: ["Home"] },
      { question: "Name?", type: "text", options: [], recommended: [], placeholder: "e.g. Night" },
      { question: "Odd?", type: "text", options: [], recommended: [] },
    ]);
    expect(planQuestionsIn("<plan_questions>[{\"question\"")).toBeNull();
    expect(planQuestionsIn("<plan_questions>not json</plan_questions>")).toBeNull();
    const shown = renderPlanQuestions(text);
    expect(shown).toContain("Found X.");
    expect(shown).toContain("1. **Theme?**");
    expect(shown).toContain("   - Dark _(recommended)_");
    expect(shown).not.toContain("plan_questions");
    expect(renderPlanQuestions("Hi <plan_questions>[{\"q")).toBe("Hi ");
    expect(planDraftPrompt("x")).toContain("<plan_questions>");
  });

  it("writes the form's answers as the reply", () => {
    const questions = planQuestionsIn('<plan_questions>[{"question":"A?","options":["x","y"]},{"question":"B?"}]</plan_questions>')!;
    expect(planAnswersText(questions, [{ picked: ["x"], text: "and z" }, undefined])).toBe("1. A?\n   x; and z\n2. B?\n   Your recommendation.");
  });
});
