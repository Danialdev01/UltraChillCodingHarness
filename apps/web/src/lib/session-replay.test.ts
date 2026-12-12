import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { UcchClient } from "./client";
import { openSessionReplay, startSessionReplay } from "./session-replay";

function connection() {
  const release = vi.fn();
  const hold = vi.fn(() => ({ ready: Promise.resolve(), release }));
  const listeners = new Set<() => void>();
  const client = {
    state: "ready",
    hold,
    onReconnect(fn: () => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    onEvent: () => () => {},
  } as unknown as UcchClient;
  return { client, hold, release, listeners };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("hands off a single replay and cancels its expiry on mount", () => {
  const { client, hold, release, listeners } = connection();
  startSessionReplay(client, "a");
  startSessionReplay(client, "a");
  const chat = openSessionReplay(client, "a", vi.fn());
  vi.advanceTimersByTime(6000);
  expect(hold).toHaveBeenCalledTimes(1);
  expect(release).not.toHaveBeenCalled();
  chat.off();
  expect(release).toHaveBeenCalledTimes(1);
  expect(listeners.size).toBe(0);
});

it("releases superseded clicks and expires abandoned navigations", () => {
  const { client, release, listeners } = connection();
  startSessionReplay(client, "a");
  startSessionReplay(client, "b");
  expect(release).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(5000);
  expect(release).toHaveBeenCalledTimes(2);
  expect(listeners.size).toBe(0);
});

it("isolates connections and sessions even when an older page mounts late", () => {
  const a = connection();
  const b = connection();
  startSessionReplay(a.client, "new");
  const other = openSessionReplay(b.client, "new", vi.fn());
  const old = openSessionReplay(a.client, "old", vi.fn());
  const next = openSessionReplay(a.client, "new", vi.fn());
  expect(old.store.threadId).toBe("old");
  expect(next.store.threadId).toBe("new");
  expect(a.hold).toHaveBeenCalledTimes(2);
  expect(b.hold).toHaveBeenCalledTimes(1);
  for (const chat of [other, old, next]) chat.off();
});

it("discards an unclaimed replay on reconnect or failure and retries on mount", async () => {
  const { client, hold, listeners, release } = connection();
  startSessionReplay(client, "a");
  for (const fn of listeners) fn();
  expect(release).toHaveBeenCalledTimes(1);
  hold.mockReturnValueOnce({ ready: Promise.reject(new Error("offline")), release });
  startSessionReplay(client, "a");
  await Promise.resolve();
  expect(release).toHaveBeenCalledTimes(2);
  const chat = openSessionReplay(client, "a", vi.fn());
  expect(hold).toHaveBeenCalledTimes(3);
  chat.off();
});
