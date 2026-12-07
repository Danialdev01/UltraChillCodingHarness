import { describe, expect, it } from "vitest";
import { CLAUDE_DEFAULT_EFFORT, effectiveEffort } from "./effort.js";
import { buildRuntimeInfo } from "./harness-instructions.js";

describe("the effort a turn runs at", () => {
  it("runs Claude Code at UCCH's default when none is picked", () => {
    expect(CLAUDE_DEFAULT_EFFORT).toBe("medium");
    expect(effectiveEffort("claude", undefined)).toBe("medium");
    expect(effectiveEffort("claude", "off")).toBe("medium");
  });

  it("keeps a picked level, and leaves every other harness alone", () => {
    expect(effectiveEffort("claude", "high")).toBe("high");
    expect(effectiveEffort("claude", "low")).toBe("low");
    expect(effectiveEffort("codex", "off")).toBe("off");
    expect(effectiveEffort("omp", undefined)).toBeUndefined();
  });

  it("never tells a model its reasoning is off: `off` is the CLI's default", () => {
    const info = buildRuntimeInfo({ harness: "codex", effort: "off", workspace: "/w" });
    expect(info).toContain("with its default effort");
    expect(info).not.toContain("reasoning off");
    expect(buildRuntimeInfo({ harness: "claude", effort: "medium", workspace: "/w" })).toContain("with medium effort");
  });
});
