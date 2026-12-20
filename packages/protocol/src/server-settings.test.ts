import { describe, expect, it } from "vitest";
import { continueMessage, describeCall, progressFileFor, progressOf } from "./harness-instructions.js";
import { readServerIntegrations, readServerResources, ServerIntegrationSettingsPatch, ServerResourceSettingsPatch } from "./server-settings.js";

describe("readServerResources", () => {
  it("reads nothing as the defaults: off, 85 % each", () => {
    expect(readServerResources(undefined)).toEqual({
      enabled: false,
      cpuAdmission: true,
      cpuLimitPercent: 85,
      memoryLimitPercent: 85,
      memoryHardLimitPercent: 95,
      memoryPressurePercent: 20,
      resumeMarginPercent: 10,
      sustainSeconds: 30,
      dockerMemoryMb: 2048,
      dockerCpus: 2,
    });
  });

  it("keeps the hard memory limit at or above the memory limit", () => {
    expect(readServerResources({ memoryLimitPercent: 98, memoryHardLimitPercent: 90 }).memoryHardLimitPercent).toBe(98);
    expect(readServerResources({ memoryLimitPercent: 70, memoryHardLimitPercent: 90 }).memoryHardLimitPercent).toBe(90);
  });

  it("keeps each valid field and drops each invalid one to its default", () => {
    expect(readServerResources({ enabled: true, cpuLimitPercent: 70, memoryLimitPercent: 5, sustainSeconds: "x" })).toMatchObject({
      enabled: true,
      cpuLimitPercent: 70,
      memoryLimitPercent: 85,
      sustainSeconds: 30,
    });
  });

  it("refuses an out-of-range patch", () => {
    expect(ServerResourceSettingsPatch.safeParse({ cpuLimitPercent: 101 }).success).toBe(false);
    expect(ServerResourceSettingsPatch.safeParse({ memoryLimitPercent: 50 }).success).toBe(true);
  });
});

describe("the progress file", () => {
  it("is per thread, under .agent/progress", () => {
    expect(progressFileFor("abcdef12-0000-4000-8000-000000000000")).toBe(".agent/progress/abcdef12.md");
  });

  it("counts ticked and open steps, and names the first open one", () => {
    const text = "# Spec\nGoal\n\n# Todo\n- [x] Schema\n- [X] Routes\n- [ ] Sidebar badge\n  * [ ] Tests\nnot a step [ ]\n";
    expect(progressOf(text)).toEqual({ done: 2, total: 4, next: "Sidebar badge" });
    expect(progressOf("no list")).toEqual({ done: 0, total: 0, next: null });
  });

  it("tells a continued turn to read it", () => {
    expect(continueMessage("restart")).toMatch(/restarted[\s\S]*first unticked step/);
    expect(continueMessage("memory")).toMatch(/memory limit/);
    expect(continueMessage("memory")).not.toMatch(/rejected/);
  });
  it("names the call a limit cut off, so the model does not run it again blindly", () => {
    const message = continueMessage("memory", { tool: "Bash", input: { command: "pnpm -v", description: "x" } });
    expect(message).toContain("Bash `pnpm -v` call was still running");
    expect(message).toMatch(/did not reject it[\s\S]*first unticked step/);
    expect(continueMessage("restart", { tool: "Bash", input: { command: "pnpm -v" } })).not.toContain("pnpm");
    expect(describeCall({ tool: "Read", input: { file_path: "a.ts" } })).toBe("Read `a.ts`");
    expect(describeCall({ tool: "Bash", input: { command: "x".repeat(300) } }).length).toBeLessThan(220);
    expect(describeCall({ tool: "TaskStop" })).toBe("TaskStop");
  });
});

describe("server integrations", () => {
  it("defaults to no draw.io server", () => {
    expect(readServerIntegrations(undefined)).toEqual({ drawioUrl: "", collaboraUrl: "" });
    expect(readServerIntegrations({ drawioUrl: 42 })).toEqual({ drawioUrl: "", collaboraUrl: "" });
  });

  it("keeps an http(s) URL, trimmed and without a trailing slash", () => {
    expect(ServerIntegrationSettingsPatch.parse({ drawioUrl: " https://drawio.example.com/ " })).toEqual({
      drawioUrl: "https://drawio.example.com",
    });
    expect(ServerIntegrationSettingsPatch.parse({ drawioUrl: "" })).toEqual({ drawioUrl: "" });
  });

  it("refuses anything that is not a plain web URL", () => {
    for (const drawioUrl of ["javascript:alert(1)", "ftp://x", "nope", "https://user:pw@x.example"]) {
      expect(ServerIntegrationSettingsPatch.safeParse({ drawioUrl }).success, drawioUrl).toBe(false);
    }
  });
});
