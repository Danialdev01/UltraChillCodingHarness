import { describe, expect, it } from "vitest";
import { addDays, buildUsageDays, dayBounds, utcDay, type UsageTurnRow } from "./usage-history.js";

const NOW = new Date("2026-12-09T10:00:00Z");
const DAY = "2026-12-09";

function turn(overrides: Partial<UsageTurnRow> = {}): UsageTurnRow {
  return {
    userId: "u1",
    userEmail: "a@example.com",
    userName: "Ann",
    threadId: "s1",
    threadTitle: "Fix login",
    provider: "claude",
    projectId: "p1",
    projectName: "Shop",
    projectHash: "h1",
    workspaceId: "w1",
    workspaceName: "Personal",
    model: "claude-opus",
    costUsd: 0.5,
    usage: { inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 1000, cacheCreationInputTokens: 10 },
    createdAt: new Date("2026-12-09T08:00:00Z"),
    endedAt: new Date("2026-12-09T08:01:00Z"),
    error: null,
    toolCalls: 3,
    toolErrors: 1,
    toolResultBytes: 4_000,
    toolRawBytes: 50_000,
    capturedOutputs: 1,
    capturedBytes: 46_000,
    ...overrides,
  };
}

describe("usage history days", () => {
  it("steps UTC days", () => {
    expect(utcDay(new Date("2026-12-31T23:59:59Z"))).toBe("2026-12-31");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(dayBounds(DAY).to.toISOString()).toBe("2026-12-10T00:00:00.000Z");
  });
});

describe("buildUsageDays", () => {
  it("adds each person's turns up by model, project and session", () => {
    const rows = [
      turn(),
      turn({ model: "gpt-5", costUsd: 0.25, endedAt: null, error: "boom" }),
      turn({ threadId: "s2", threadTitle: "Add search", projectId: "p2", projectName: "Blog", createdAt: new Date("2026-12-09T09:00:00Z"), endedAt: new Date("2026-12-09T09:00:30Z") }),
      turn({ userId: "u2", userEmail: "b@example.com", userName: "Ben" }),
    ];
    const [ann, ben] = buildUsageDays(rows, [], DAY, false, NOW);

    expect(ann!.userId).toBe("u1");
    expect(ann!.totals).toMatchObject({
      requests: 3,
      costUsd: 1.25,
      tokens: 3 * 1160,
      timeSpentMs: 90_000,
      failed: 1,
      toolCalls: 9,
      sessions: 2,
      projects: 2,
    });
    expect(ann!.breakdown.models.map((m) => [m.model, m.requests])).toEqual([
      ["claude-opus", 2],
      ["gpt-5", 1],
    ]);
    expect(ann!.breakdown.projects.map((p) => [p.name, p.sessions, p.requests])).toEqual([
      ["Shop", 1, 2],
      ["Blog", 1, 1],
    ]);
    const s1 = ann!.breakdown.sessions.find((s) => s.id === "s1")!;
    expect(s1).toMatchObject({ title: "Fix login", provider: "claude", requests: 2, firstAt: "2026-12-09T08:00:00.000Z" });
    expect(s1.models.map((m) => m.model)).toEqual(["claude-opus", "gpt-5"]);
    expect(ann!.meta).toMatchObject({ userEmail: "a@example.com", userName: "Ann", timeZone: "UTC", generatedAt: NOW.toISOString() });
    expect(ann!.complete).toBe(false);

    expect(ben!.totals.requests).toBe(1);
    expect(ben!.meta.userName).toBe("Ben");
  });

  it("keeps a session deleted since the last write, and its project's name", () => {
    const earlier = buildUsageDays(
      [turn(), turn({ threadId: "gone", projectId: "p9", projectName: "Old project", costUsd: 2 })],
      [],
      DAY,
      false,
      NOW,
    );
    // Later the "gone" session and its project are deleted, and s1 ran another turn.
    const later = buildUsageDays([turn(), turn()], earlier, DAY, true, new Date("2026-12-10T01:00:00Z"));
    const [ann] = later;
    expect(ann!.complete).toBe(true);
    expect(ann!.totals).toMatchObject({ requests: 3, costUsd: 3, sessions: 2, projects: 2 });
    expect(ann!.breakdown.projects.find((p) => p.id === "p9")?.name).toBe("Old project");
    expect(ann!.breakdown.models).toEqual([expect.objectContaining({ model: "claude-opus", requests: 3 })]);
  });

  it("keeps a person whose every session was deleted", () => {
    const earlier = buildUsageDays([turn()], [], DAY, false, NOW);
    const [ann] = buildUsageDays([], earlier, DAY, true, NOW);
    expect(ann).toMatchObject({ userId: "u1", complete: true, totals: expect.objectContaining({ requests: 1 }) });
    expect(ann!.meta.userEmail).toBe("a@example.com");
  });

  it("sums the tool-output bytes by model, project and session", () => {
    const [ann] = buildUsageDays([turn(), turn({ model: "gpt-5", toolRawBytes: 4_000, capturedOutputs: 0, capturedBytes: 0 })], [], DAY, false, NOW);
    expect(ann!.totals).toMatchObject({ toolResultBytes: 8_000, toolRawBytes: 54_000, capturedOutputs: 1, capturedBytes: 46_000 });
    expect(ann!.breakdown.models.find((m) => m.model === "gpt-5")).toMatchObject({ toolResultBytes: 4_000, toolRawBytes: 4_000 });
    expect(ann!.breakdown.sessions[0]).toMatchObject({ toolRawBytes: 54_000 });
  });

  it("merges a record written before the byte counts as 0 bytes, not NaN", () => {
    const [earlier] = buildUsageDays([turn({ threadId: "old" })], [], DAY, false, NOW);
    for (const s of earlier!.breakdown.sessions) {
      const legacy = s as Partial<typeof s>;
      delete legacy.toolResultBytes;
      delete legacy.toolRawBytes;
      delete legacy.capturedOutputs;
      delete legacy.capturedBytes;
      for (const m of s.models) delete (m as Partial<typeof m>).toolRawBytes;
    }
    const [ann] = buildUsageDays([turn()], [earlier!], DAY, true, NOW);
    expect(ann!.totals).toMatchObject({ requests: 2, toolResultBytes: 4_000, toolRawBytes: 50_000 });
    expect(ann!.breakdown.models[0]!.toolRawBytes).toBe(50_000);
  });

  it("counts a turn without usage as a request with no tokens", () => {
    const [ann] = buildUsageDays([turn({ usage: null, costUsd: 0 })], [], DAY, false, NOW);
    expect(ann!.totals).toMatchObject({ requests: 1, tokens: 0, inputTokens: 0 });
  });
});
