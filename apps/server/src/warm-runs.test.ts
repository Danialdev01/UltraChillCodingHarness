import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WarmRuns, type WarmEntry } from "./warm-runs.js";

function fake(key = "k") {
  let lose!: (why: "exited" | "active" | "disposed") => void;
  const lost = new Promise<"exited" | "active" | "disposed">((resolve) => (lose = resolve));
  const entry = { key, run: { lost, start: () => null, dispose: async () => {} }, extra: null, dispose: vi.fn(async () => {}) };
  return { entry: entry satisfies WarmEntry<null>, lose };
}

const errors: unknown[] = [];
const pool = (max = 3) => new WarmRuns<null>({ max, idleMs: 300_000, onError: (error) => errors.push(error) });
const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  errors.length = 0;
});
afterEach(() => vi.useRealTimers());

describe("WarmRuns", () => {
  it("prepares once for a draft that goes on, and again when its model changes", async () => {
    const warm = pool();
    const first = fake();
    const make = vi.fn(async () => first.entry);
    warm.offer("t", "u", "opus", make);
    warm.offer("t", "u", "opus", make);
    await flush();
    expect(make).toHaveBeenCalledTimes(1);

    const second = fake();
    warm.offer("t", "u", "haiku", async () => second.entry);
    await flush();
    expect(first.entry.dispose).toHaveBeenCalledTimes(1);
    expect(await warm.claim("t", "k")).toBe(second.entry);
  });

  it("gives a turn the process only when it would launch the same one, and only once", async () => {
    const warm = pool();
    const { entry } = fake("launched");
    warm.offer("t", "u", "a", async () => entry);
    expect(await warm.claim("t", "launched")).toBe(entry);
    expect(await warm.claim("t", "launched")).toBeNull();
    expect(entry.dispose).not.toHaveBeenCalled();

    const other = fake("launched");
    warm.offer("t", "u", "a", async () => other.entry);
    expect(await warm.claim("t", "something else")).toBeNull();
    expect(other.entry.dispose).toHaveBeenCalledTimes(1);
  });

  it("has a message sent during the preparation wait for it, and lets nothing end it meanwhile", async () => {
    const warm = pool();
    const { entry } = fake();
    warm.offer("t", "u", "a", () => new Promise((resolve) => setTimeout(() => resolve(entry), 500)));
    const claimed = warm.claim("t", "k");
    await warm.clear();
    warm.dropOwner("u");
    await vi.advanceTimersByTimeAsync(500);
    expect(await claimed).toBe(entry);
    expect(entry.dispose).not.toHaveBeenCalled();
  });

  it("keeps the sessions typed in last, and counts no room for one that needed no process", async () => {
    const warm = pool(2);
    const [a, b, c] = [fake(), fake(), fake()];
    warm.offer("a", "u", "x", async () => a.entry);
    await flush();
    warm.offer("b", "u", "x", async () => b.entry);
    await flush();
    warm.offer("none", "u", "x", async () => null);
    warm.offer("a", "u", "x", async () => null);
    await flush();
    expect(a.entry.dispose).not.toHaveBeenCalled();
    expect(b.entry.dispose).not.toHaveBeenCalled();
    warm.offer("c", "u", "x", async () => c.entry);
    await flush();
    expect(b.entry.dispose).toHaveBeenCalledTimes(1);
    expect(await warm.claim("a", "k")).toBe(a.entry);
    expect(await warm.claim("c", "k")).toBe(c.entry);
  });

  it("ends one five minutes after the last keystroke, or soon after the draft is emptied", async () => {
    const warm = pool();
    const idle = fake();
    warm.offer("t", "u", "a", async () => idle.entry);
    await vi.advanceTimersByTimeAsync(200_000);
    warm.offer("t", "u", "a", async () => null);
    await vi.advanceTimersByTimeAsync(299_000);
    expect(idle.entry.dispose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(idle.entry.dispose).toHaveBeenCalledTimes(1);

    const emptied = fake();
    warm.offer("t", "u", "a", async () => emptied.entry);
    warm.emptied("t");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(emptied.entry.dispose).toHaveBeenCalledTimes(1);
  });

  it("leaves a session alone whose agent began to work unasked, until its next turn is over", async () => {
    const warm = pool();
    const eager = fake();
    warm.offer("t", "u", "a", async () => eager.entry);
    await flush();
    eager.lose("active");
    await flush();
    expect(eager.entry.dispose).toHaveBeenCalledTimes(1);
    const make = vi.fn(async () => fake().entry);
    warm.offer("t", "u", "a", make);
    expect(make).not.toHaveBeenCalled();
    await warm.turnEnded("t");
    warm.offer("t", "u", "a", make);
    expect(make).toHaveBeenCalledTimes(1);
  });

  it("ends a person's agents when their sign-ins change, all of them on shutdown, and starts none after", async () => {
    const warm = pool();
    const [mine, theirs, late] = [fake(), fake(), fake()];
    warm.offer("a", "me", "x", async () => mine.entry);
    warm.offer("b", "them", "x", async () => theirs.entry);
    await flush();
    warm.dropOwner("me");
    await flush();
    expect(mine.entry.dispose).toHaveBeenCalledTimes(1);
    expect(theirs.entry.dispose).not.toHaveBeenCalled();
    // One still being made goes too.
    warm.offer("c", "me", "x", () => new Promise((resolve) => setTimeout(() => resolve(late.entry), 50)));
    const closed = warm.close();
    await vi.advanceTimersByTimeAsync(50);
    await closed;
    expect(theirs.entry.dispose).toHaveBeenCalledTimes(1);
    expect(late.entry.dispose).toHaveBeenCalledTimes(1);
    const make = vi.fn(async () => null);
    warm.offer("d", "me", "x", make);
    expect(make).not.toHaveBeenCalled();
  });

  it("reports a preparation that failed, and the turn starts its own", async () => {
    const warm = pool();
    warm.offer("t", "u", "a", async () => Promise.reject(new Error("no")));
    expect(await warm.claim("t", "k")).toBeNull();
    expect(errors).toHaveLength(1);
  });
});
