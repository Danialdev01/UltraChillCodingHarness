/**
 * The hidden check for the replay set's long debugging task
 * (`debug-usage-history-cache`): a day's record must keep cache reads and
 * cache writes apart, so its cache figures match Admin → Usage. Exits 1 on
 * a mismatch. Run from the repository root: `npx tsx scripts/usage-replay/checks/usage-history-cache-write.ts`.
 */
import { buildUsageDays } from "../../../apps/server/src/usage-history.ts";

const day = "2026-12-09";
const [record] = buildUsageDays(
  [
    {
      userId: "u1",
      userEmail: null,
      userName: null,
      threadId: "s1",
      threadTitle: "t",
      provider: "claude",
      projectId: "p1",
      projectName: "p",
      projectHash: "h",
      workspaceId: "w1",
      workspaceName: "w",
      model: "m",
      costUsd: 0,
      usage: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 300, cacheCreationInputTokens: 40 },
      createdAt: new Date(`${day}T08:00:00Z`),
      endedAt: new Date(`${day}T08:01:00Z`),
      error: null,
      toolCalls: 0,
      toolErrors: 0,
    } as Parameters<typeof buildUsageDays>[0][number],
  ],
  [],
  day,
  true,
  new Date(`${day}T10:00:00Z`),
);

const want = { inputTokens: 1, outputTokens: 2, cacheReadTokens: 300, cacheWriteTokens: 40, tokens: 343 };
const got = Object.fromEntries(Object.keys(want).map((key) => [key, record?.totals[key as keyof typeof want]]));
const ok = Object.entries(want).every(([key, value]) => got[key] === value);
console.log(ok ? "pass" : `fail: want ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
process.exit(ok ? 0 : 1);
