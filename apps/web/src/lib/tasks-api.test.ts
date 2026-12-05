import { describe, expect, it } from "vitest";
import type { Task } from "@ucch/protocol";
import { plannedTasks, taskPrompt, tasksPrompt, tasksSessionTitle } from "./tasks-api.js";

const task = (id: string, stage: Task["stage"], position: number) => ({ id, stage, position }) as Task;

describe("/list: the planned tasks", () => {
  it("keeps only the Planned column, in its order", () => {
    const tasks = [task("a", "planned", 3), task("b", "inbox", 0), task("c", "planned", 1), task("d", "in_progress", 2), task("e", "done", 0)];
    expect(plannedTasks(tasks).map((t) => t.id)).toEqual(["c", "a"]);
  });

  it("is empty when nothing is planned", () => {
    expect(plannedTasks([task("a", "done", 0)])).toEqual([]);
  });
});

describe("one session on several tasks", () => {
  const full = (id: string, title: string, description = "") =>
    ({ id, title, description, research: null, references: [] }) as unknown as Task;

  it("writes one task as taskPrompt does", () => {
    const one = full("a", "Fix it", "Details");
    expect(tasksPrompt([one])).toBe(taskPrompt(one));
  });

  it("numbers several tasks under one heading", () => {
    const prompt = tasksPrompt([full("a", "First", "Do A"), full("b", "Second")]);
    expect(prompt.startsWith("# Tasks (2)")).toBe(true);
    expect(prompt).toContain("## 1. First\n\nDo A");
    expect(prompt).toContain("## 2. Second");
  });

  it("names the session after the first task and counts the rest", () => {
    expect(tasksSessionTitle([full("a", "First")])).toBe("First");
    expect(tasksSessionTitle([full("a", "First"), full("b", "B"), full("c", "C")])).toBe("First (+2 more)");
  });
});
