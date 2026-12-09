import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Task } from "@ucch/protocol";
import { addPendingTasks, appendToDraft, isTaskUpload, takePendingTasks, taskAttachments, taskMessage } from "./task-draft.js";
import { parseAttachments } from "./attachments.js";
import type { StagedUpload } from "./uploads-api.js";

const task = (id: string, title: string, references: Task["references"] = []) =>
  ({ id, title, description: "", research: null, references }) as unknown as Task;

const staged = (id: string, name: string): StagedUpload => ({
  id,
  name,
  size: 12,
  contentType: "text/plain",
  stagedAt: "2026-12-05T00:00:00.000Z",
});

describe("a task's files in the message box", () => {
  it("attaches each upload the store still has, once, as a chip the task owns", () => {
    const tasks = [
      task("a", "A", [
        { kind: "upload", uploadId: "u1", name: "spec.txt" },
        { kind: "url", url: "https://example.com" },
        { kind: "upload", uploadId: "gone", name: "old.txt" },
      ]),
      task("b", "B", [{ kind: "upload", uploadId: "u1", name: "spec.txt" }]),
    ];
    const chips = taskAttachments(tasks, [staged("u1", "spec.txt")]);
    expect(chips).toHaveLength(1);
    expect(chips[0]).toMatchObject({ name: "spec.txt", uploadId: "u1", status: "staged", type: "text/plain" });
    // Taking it off the box must not delete the task's file.
    expect(isTaskUpload(chips[0]!)).toBe(true);
    expect(isTaskUpload({ id: "1700000000-notes.txt" })).toBe(false);
  });

  it("goes after what is already typed, a blank line between", () => {
    expect(appendToDraft("", "plan")).toBe("plan");
    expect(appendToDraft("  ", "plan")).toBe("plan");
    expect(appendToDraft("look at this\n", "plan")).toBe("look at this\n\nplan");
  });
});

describe("tasks waiting for the message that starts them", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("starts the tasks whose plan is still in the sent message, and forgets them all", () => {
    addPendingTasks("t1", [task("a", "Fix login"), task("b", "Add search")]);
    // The second task was deleted from the box before sending.
    expect(takePendingTasks("t1", "# Fix login\n\nplus my own notes")).toEqual(["a"]);
    expect(takePendingTasks("t1", "# Fix login")).toEqual([]);
  });

  it("keeps each session's tasks apart, and a task added twice once", () => {
    addPendingTasks("t1", [task("a", "Fix login")]);
    addPendingTasks("t1", [task("a", "Fix login")]);
    addPendingTasks("t2", [task("b", "Add search")]);
    expect(takePendingTasks("t1", "Fix login, Add search")).toEqual(["a"]);
    expect(takePendingTasks("t2", "Add search")).toEqual(["b"]);
  });
});

describe("a queued task's message", () => {
  it("carries the task's files as a manifest, and its pictures for the model", () => {
    const t = {
      ...task("a", "Fix login", [
        { kind: "upload", uploadId: "u1", name: "spec.txt" },
        { kind: "upload", uploadId: "u2", name: "shot.png" },
      ]),
    } as Task;
    const picture = { ...staged("u2", "shot.png"), contentType: "image/png" };
    const { text, images } = taskMessage(t, [staged("u1", "spec.txt"), picture]);
    const parsed = parseAttachments(text);
    expect(parsed.text).toContain("# Task: Fix login");
    expect(parsed.attachments.map((a) => [a.name, a.uploadId])).toEqual([
      ["spec.txt", "u1"],
      ["shot.png", "u2"],
    ]);
    expect(images).toEqual([{ uploadId: "u2", name: "shot.png", type: "image/png" }]);
  });

  it("is the plain plan when the task has no files", () => {
    const { text, images } = taskMessage(task("a", "Fix login"), []);
    expect(text).toBe("# Task: Fix login");
    expect(images).toEqual([]);
  });
});
