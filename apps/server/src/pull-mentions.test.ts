import { describe, expect, it } from "vitest";
import { describePull, pullRefsOf } from "./pull-mentions.js";

describe("pullRefsOf", () => {
  it("finds #numbers that open a word, once each, in order", () => {
    expect(pullRefsOf("Look at #12 and #3, then #12 again (#45).")).toEqual([12, 3, 45]);
    expect(pullRefsOf("#7 first")).toEqual([7]);
  });

  it("skips anchors, entities, colours, issues in code and #0", () => {
    expect(pullRefsOf("see page#12 or &#38; or color #123abc or #0")).toEqual([]);
    expect(pullRefsOf("`#5` and ```\n#6\n``` but #8")).toEqual([8]);
  });

  it("stops at five", () => {
    expect(pullRefsOf("#1 #2 #3 #4 #5 #6 #7")).toEqual([1, 2, 3, 4, 5]);
  });
});

describe("describePull", () => {
  it("says the state, branches, files and latest comments", () => {
    const text = describePull(
      {
        number: 9, title: "Fix login", state: "open", draft: false, author: "ana", head: "fix", base: "main", url: "https://x/9",
        createdAt: null, updatedAt: null, body: "Because", mergeable: true, headSha: "abc", filesTruncated: false,
        files: [{ path: "a.ts", previousPath: null, status: "modified", additions: 2, deletions: 1, patch: null }],
      },
      [{ id: "1", author: "bo", body: "looks good", createdAt: null, path: "a.ts", line: 3 }],
    );
    expect(text).toContain('#9 "Fix login" -- open, by ana; fix → main; https://x/9');
    expect(text).toContain("- a.ts (modified, +2 -1)");
    expect(text).toContain("- bo on a.ts:3: looks good");
  });
});
