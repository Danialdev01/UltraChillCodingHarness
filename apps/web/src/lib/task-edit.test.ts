import { describe, expect, it } from "vitest"
import { getMissingForPlanned, taskReadiness } from "@ucch/protocol/plain"
import type { Task } from "@ucch/protocol"

import {
  cleanTitle,
  dueDateShortcuts,
  formatDueDate,
  isTypingTarget,
  normaliseLabels,
  parseReferenceUrl,
  patchTaskIn,
  plainLetter,
  replaceTaskIn,
  resolveTitleEdit,
  toggleLabel,
} from "./task-edit"

const place = { id: "w", hash: "aaaaaaaaaaaa", name: "Work" }

function ready(over: Partial<Parameters<typeof getMissingForPlanned>[0]> = {}) {
  return {
    workspace: place,
    project: place,
    description: "Do the thing",
    assignee: { kind: "user", userId: "u1" } as Task["assignee"],
    runSchedule: null,
    ...over,
  }
}

describe("getMissingForPlanned", () => {
  it("is empty for a task with all four", () => {
    expect(getMissingForPlanned(ready())).toEqual([])
  })

  it("lists every gap, in the order the checklist shows them", () => {
    expect(
      getMissingForPlanned(ready({ workspace: null, project: null, description: "", assignee: null })),
    ).toEqual(["workspace", "project", "plan", "assignee"])
  })

  it("counts a plan of only spaces and line breaks as missing", () => {
    expect(getMissingForPlanned(ready({ description: "  \n\t " }))).toEqual(["plan"])
  })

  it("counts an agent with no schedule as an unfinished assignee", () => {
    const agent = { kind: "agent", provider: "claude", model: null } as Task["assignee"]
    expect(getMissingForPlanned(ready({ assignee: agent }))).toEqual(["assignee"])
    expect(taskReadiness(ready({ assignee: agent }))).toEqual(["when to run"])
    expect(getMissingForPlanned(ready({ assignee: agent, runSchedule: { kind: "now" } }))).toEqual([])
  })

  it("agrees with the words the server and the list show", () => {
    expect(taskReadiness(ready({ project: null, assignee: null }))).toEqual(["project", "assignee"])
  })
})

describe("resolveTitleEdit", () => {
  it("saves a changed title, trimmed", () => {
    expect(resolveTitleEdit("  New name ", "Old")).toEqual({ kind: "save", title: "New name" })
  })

  it("does nothing when only the spaces changed", () => {
    expect(resolveTitleEdit("Old  ", "Old")).toEqual({ kind: "unchanged" })
  })

  it("refuses an empty title so the saved one comes back", () => {
    expect(resolveTitleEdit("   ", "Old")).toEqual({ kind: "empty" })
    expect(resolveTitleEdit("\n", "Old")).toEqual({ kind: "empty" })
  })

  it("keeps line breaks out of a pasted title", () => {
    expect(resolveTitleEdit("First line\nsecond line", "Old")).toEqual({ kind: "save", title: "First line second line" })
    expect(cleanTitle("a\r\n\r\nb")).toBe("a b")
  })
})

describe("cached lists", () => {
  const a = { id: "a", title: "A" } as Task
  const b = { id: "b", title: "B" } as Task

  it("puts a saved task in place of its old copy", () => {
    const list = [a, b]
    const next = replaceTaskIn(list, { ...b, title: "B2" })
    expect(next.map((t) => t.title)).toEqual(["A", "B2"])
    expect(list[1]!.title).toBe("B")
  })

  it("leaves lists without the task, and non-lists, untouched", () => {
    const list = [a]
    expect(replaceTaskIn(list, b)).toBe(list)
    const counts = { inbox: 3 }
    expect(replaceTaskIn(counts, b)).toBe(counts)
  })

  it("patches only the fields given, so a rollback can put them back", () => {
    const optimistic = patchTaskIn([a, b], "a", { title: "Renamed" })
    expect(optimistic[0]).toEqual({ id: "a", title: "Renamed" })
    const rolledBack = patchTaskIn(optimistic, "a", { title: "A" })
    expect(rolledBack[0]).toEqual(a)
  })
})

describe("shortcuts", () => {
  it("are plain letters only", () => {
    expect(plainLetter({ key: "S", metaKey: false, ctrlKey: false, altKey: false })).toBe("s")
    expect(plainLetter({ key: "s", metaKey: true, ctrlKey: false, altKey: false })).toBeNull()
    expect(plainLetter({ key: "Enter", metaKey: false, ctrlKey: false, altKey: false })).toBeNull()
  })

  it("never fire from a text field", () => {
    const fake = (selector: string | null) => ({ isContentEditable: false, closest: () => selector }) as unknown as EventTarget
    expect(isTypingTarget(fake("input"))).toBe(true)
    expect(isTypingTarget(fake(null))).toBe(false)
    expect(isTypingTarget(null)).toBe(false)
  })
})

describe("due dates", () => {
  // A Wednesday.
  const wed = new Date(2026, 11, 2)

  it("offers today, tomorrow and the coming Monday", () => {
    expect(dueDateShortcuts(wed).map((s) => s.day)).toEqual(["2026-12-02", "2026-12-03", "2026-12-07"])
  })

  it("skips to the Monday after when today is a Monday", () => {
    expect(dueDateShortcuts(new Date(2026, 11, 7))[2]!.day).toBe("2026-12-14")
  })

  it("reads as words near today", () => {
    expect(formatDueDate("2026-12-02", wed)).toBe("Today")
    expect(formatDueDate("2026-12-03", wed)).toBe("Tomorrow")
  })
})

describe("labels", () => {
  it("drop blanks and repeats in any case", () => {
    expect(normaliseLabels([" Bug", "bug", "", "UI"])).toEqual(["Bug", "UI"])
  })

  it("toggle on and off regardless of case", () => {
    expect(toggleLabel(["Bug"], "bug")).toEqual([])
    expect(toggleLabel(["Bug"], "UI")).toEqual(["Bug", "UI"])
  })
})

describe("reference links", () => {
  it("accepts a bare domain and refuses what is not a web address", () => {
    expect(parseReferenceUrl("example.com/x")).toBe("https://example.com/x")
    expect(parseReferenceUrl("https://github.com/a/b/pull/1")).toBe("https://github.com/a/b/pull/1")
    expect(parseReferenceUrl("not a url")).toBeNull()
    expect(parseReferenceUrl("javascript:alert(1)")).toBeNull()
  })
})
