import { describe, expect, it } from "vitest";
import {
  formatElapsed,
  formatTokens,
  openingWord,
  thoughtTail,
  WORKING_WORDS,
  workingWord,
} from "./turn-status.js";

describe("the working word", () => {
  it("is the same word for the same turn and step", () => {
    // Picked inside a render, a random word would change on every keypress
    // elsewhere on the page, which reads as a glitch rather than progress.
    expect(workingWord("turn-a", 3)).toBe(workingWord("turn-a", 3));
  });

  it("moves on at the next step", () => {
    const turn = "turn-a";
    const seen = new Set([0, 1, 2, 3].map((step) => workingWord(turn, step)));
    expect(seen.size).toBe(4);
  });

  it("does not open two turns in a row on the same word", () => {
    expect(workingWord("11111111-1111-1111-1111-111111111111", 0)).not.toBe(
      workingWord("22222222-2222-2222-2222-222222222222", 0),
    );
  });

  it("always returns one of the words, however long it runs", () => {
    // The step is unbounded -- a turn can run for hours -- so the index has
    // to wrap rather than walk off the end of the list.
    for (const step of [0, 27, 28, 500, 100_000]) {
      expect(WORKING_WORDS).toContain(workingWord("turn-a", step));
    }
  });

  it("copes with an id it has never seen the shape of", () => {
    expect(WORKING_WORDS).toContain(workingWord("", 0));
    expect(WORKING_WORDS).toContain(workingWord("💥", 2));
  });
});

describe("elapsed time", () => {
  it("reads in the units a person would say", () => {
    expect(formatElapsed(4_000)).toBe("4s");
    expect(formatElapsed(59_999)).toBe("59s");
    expect(formatElapsed(60_000)).toBe("1m 0s");
    expect(formatElapsed(223_000)).toBe("3m 43s");
  });

  it("drops the seconds once they are noise", () => {
    expect(formatElapsed(3_600_000)).toBe("1h 0m");
    expect(formatElapsed(7_530_000)).toBe("2h 5m");
  });

  it("never runs backwards", () => {
    // A clock behind the browser's by a moment is ordinary; "-1s" is not.
    expect(formatElapsed(-500)).toBe("0s");
  });
});

describe("the token estimate", () => {
  it("shows small counts exactly and large ones shortened", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(999)).toBe("999");
    expect(formatTokens(16_900)).toBe("16.9k");
    expect(formatTokens(250_000)).toBe("250k");
  });

  it("does not claim a precision an estimate does not have", () => {
    // One decimal past a thousand, and none past a hundred thousand.
    expect(formatTokens(1_234)).toBe("1.2k");
    expect(formatTokens(123_456)).toBe("123k");
  });
});

import type { ChatMessage, ToolPart } from "./chat-messages.js";
import { currentStep, easeToward, turnTally } from "./turn-status.js";

function call(name: string, input: unknown, extra: Partial<ToolPart> = {}): ToolPart {
  return { kind: "tool", id: `${name}-${Math.random()}`, name, input, result: "ok", isError: false, durationMs: 1, ...extra };
}

function turn(parts: ChatMessage["parts"]): ChatMessage {
  return { role: "assistant", text: "", parts, streaming: true, turnId: "t", startedAt: 0, completedAt: null };
}

describe("the step a turn is on", () => {
  it("names a running command, with its own clock", () => {
    const step = currentStep(turn([call("Bash", { command: "npm test\nmore" }, { result: null, startedAt: 1000 })]));
    expect(step).toEqual({ verb: "Running", detail: "npm test", code: true, since: 1000 });
  });

  it("names the file being edited, by its name alone", () => {
    expect(currentStep(turn([call("Edit", { file_path: "/a/b/c.tsx", old_string: "x", new_string: "y" }, { result: null })])))
      .toMatchObject({ verb: "Editing", detail: "c.tsx" });
  });

  it("says the reply is being written while prose streams", () => {
    expect(currentStep(turn([{ kind: "text", text: "Hello", streaming: true }]))).toEqual({ verb: "Writing the reply" });
  });

  it("has nothing to say between steps", () => {
    // The model deciding what to do next: the rotating word covers it.
    expect(currentStep(turn([call("Bash", { command: "ls" })]))).toBeNull();
    expect(currentStep(undefined)).toBeNull();
  });

  it("names an MCP tool by its own name", () => {
    expect(currentStep(turn([call("mcp__github__create_issue", {}, { result: null })]))).toMatchObject({
      verb: "Using",
      detail: "create_issue",
    });
  });
});

describe("what a turn has done", () => {
  it("counts files edited once each, commands, reads and searches", () => {
    const message = turn([
      call("Edit", { file_path: "/a.ts", old_string: "1", new_string: "2" }),
      call("Edit", { file_path: "/a.ts", old_string: "2", new_string: "3" }),
      call("Write", { file_path: "/b.ts", content: "x" }),
      call("Bash", { command: "npm test" }),
      call("Read", { file_path: "/c.ts" }),
      call("Read", { file_path: "/c.ts" }),
      call("Grep", { pattern: "foo" }),
    ]);
    expect(turnTally(message)).toEqual(["2 files edited", "1 command", "1 file read", "1 search"]);
  });

  it("is empty before the first step", () => {
    expect(turnTally(turn([]))).toEqual([]);
  });
});

describe("the climbing count", () => {
  it("closes the gap in a few ticks rather than jumping", () => {
    let shown = 0;
    const seen: number[] = [];
    while (shown < 1000) seen.push((shown = easeToward(shown, 1000)));
    expect(seen[0]).toBeLessThan(1000);
    expect(seen.length).toBeGreaterThan(3);
    expect(seen.length).toBeLessThan(40);
    expect(seen.at(-1)).toBe(1000);
  });

  it("never runs backwards", () => {
    expect(easeToward(500, 400)).toBe(500);
  });
});

describe("the opening word", () => {
  it("names what the turn waits for, until anything has come", () => {
    expect(openingWord({ chars: 0 }, false)).toBe("Starting");
    expect(openingWord({ chars: 0, connected: true }, false)).toBe("Thinking");
    expect(openingWord({ chars: 4, connected: true }, false)).toBeNull();
    expect(openingWord({ chars: 0, connected: true }, true)).toBeNull();
  });
});

describe("the end of a live thought", () => {
  it("is the whole of a short one", () => {
    expect(thoughtTail("  Looking at the router.\n")).toBe("Looking at the router.");
  });

  it("starts a long one at a word", () => {
    const tail = thoughtTail("alpha beta gamma delta", 12);
    expect(tail).toBe("gamma delta");
  });
});
