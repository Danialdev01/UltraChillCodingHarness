import { describe, expect, it } from "vitest";
import { BUILTIN_SLASH_NAMES } from "@ucch/protocol/plain";

import { runGoal, asideQuestion, isExportChat, matchCommands, matchOptions, matchSkillCommands, skillCommands, SLASH_COMMANDS, slashAt } from "./slash-commands.js";

describe("finding the command at the caret", () => {
  it("reads the name, then the argument after a space", () => {
    expect(slashAt("/", 1)).toEqual({ name: "", arg: null });
    expect(slashAt("/mo", 3)).toEqual({ name: "mo", arg: null });
    expect(slashAt("/model son", 10)).toEqual({ name: "model", arg: "son" });
    expect(slashAt("/model ", 7)).toEqual({ name: "model", arg: "" });
  });

  it("only opens at the start of the first line", () => {
    expect(slashAt("see /usr", 8)).toBeNull();
    expect(slashAt("/a\nb", 4)).toBeNull();
    expect(slashAt("/abc", 0)).toBeNull();
  });
});

describe("matching", () => {
  it("puts commands that start with the query first", () => {
    expect(matchCommands(SLASH_COMMANDS, "e").map((c) => c.name)).toEqual(["effort", "export-chat", "model", "harness", "research", "documentation", "design", "fresh", "queue", "settle", "continue", "reviewer"]);
    expect(matchCommands(SLASH_COMMANDS, "cl").map((c) => c.name)).toEqual([]);
    expect(matchCommands(SLASH_COMMANDS, "con")).toEqual([expect.objectContaining({ name: "continue", takesArg: "target" })]);
    expect(matchCommands(SLASH_COMMANDS, "zz")).toEqual([]);
  });

  it("lists /reviewer and /council, which take no argument: they insert the @ mention (plan4 §4.1)", () => {
    expect(matchCommands(SLASH_COMMANDS, "rev")).toEqual([expect.objectContaining({ name: "reviewer" })]);
    expect(matchCommands(SLASH_COMMANDS, "cou")).toEqual([expect.objectContaining({ name: "council" })]);
    expect(SLASH_COMMANDS.find((c) => c.name === "council")?.takesArg).toBeUndefined();
  });

  it("returns everything for an empty query", () => {
    expect(matchOptions(["a", "b"], " ", (s) => s)).toEqual(["a", "b"]);
  });
});

describe("/btw", () => {
  it("is listed, and takes its question as free text", () => {
    expect(matchCommands(SLASH_COMMANDS, "bt")).toEqual([expect.objectContaining({ name: "btw", takesArg: "question" })]);
  });

  it("reads the question out of the draft, and nothing else", () => {
    expect(asideQuestion("/btw which file was that?")).toBe("which file was that?");
    expect(asideQuestion("/btw  two\nlines ")).toBe("two\nlines");
    expect(asideQuestion("/btw")).toBeNull();
    expect(asideQuestion("/btw ")).toBeNull();
    expect(asideQuestion("/btwx hi")).toBeNull();
    expect(asideQuestion("ask /btw hi")).toBeNull();
  });
});

describe("/run", () => {
  it("is listed, and takes its goal as free text", () => {
    expect(matchCommands(SLASH_COMMANDS, "ru")).toEqual([expect.objectContaining({ name: "run", takesArg: "goal" })]);
  });

  it("reads the goal out of the draft, and nothing else", () => {
    expect(runGoal("/run ship the desktop app")).toBe("ship the desktop app");
    expect(runGoal("/run  two\nlines ")).toBe("two\nlines");
    expect(runGoal("/run")).toBeNull();
    expect(runGoal("/run ")).toBeNull();
    expect(runGoal("/running late")).toBeNull();
    expect(runGoal("please /run it")).toBeNull();
  });
});

describe("/export-chat", () => {
  it("is listed, takes nothing, and runs only as the whole draft", () => {
    expect(matchCommands(SLASH_COMMANDS, "exp")).toEqual([expect.objectContaining({ name: "export-chat" })]);
    expect(SLASH_COMMANDS.find((c) => c.name === "export-chat")?.takesArg).toBeUndefined();
    expect(isExportChat(" /export-chat ")).toBe(true);
    expect(isExportChat("/export-chat please")).toBe(false);
    expect(isExportChat("see /export-chat")).toBe(false);
  });
});

describe("/list", () => {
  it("is a command with no argument that runs on Enter", () => {
    expect(matchCommands(SLASH_COMMANDS, "li")).toEqual([expect.objectContaining({ name: "list" })]);
    expect(SLASH_COMMANDS.find((c) => c.name === "list")?.takesArg).toBeUndefined();
  });
});

describe("skill commands", () => {
  const skill = (name: string, extra: Partial<Parameters<typeof skillCommands>[0][number]> = {}) => ({
    name,
    description: `${name} skill`,
    trigger: null,
    enabled: true,
    auditStatus: "passed" as const,
    ...extra,
  });

  it("lists enabled, audited skills by trigger, else name", () => {
    const list = skillCommands([
      skill("video-brief", { trigger: "brief" }),
      skill("pr-writer", { auditStatus: "approved" }),
      skill("off", { enabled: false }),
      skill("new-one", { auditStatus: "pending" }),
      skill("risky", { auditStatus: "flagged" }),
    ]);
    expect(list.map((c) => [c.word, c.name])).toEqual([["brief", "video-brief"], ["pr-writer", "pr-writer"]]);
    expect(matchSkillCommands(list, "writ").map((c) => c.word)).toEqual(["pr-writer"]);
  });

  it("gives way to built-ins, and a trigger to nothing but them", () => {
    const list = skillCommands([skill("plan"), skill("deploy"), skill("ship-it", { trigger: "deploy" })]);
    expect(list.map((c) => [c.word, c.name])).toEqual([["deploy", "ship-it"]]);
  });

  it("reserves every built-in command's word", () => {
    expect([...BUILTIN_SLASH_NAMES].sort()).toEqual(SLASH_COMMANDS.map((c) => c.name).sort());
  });
});
