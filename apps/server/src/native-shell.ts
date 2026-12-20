/**
 * The UCCH Native shell's side channel (plan14 §1, §6, §8). Inside the
 * desktop app the server runs in an Electron utility process:
 *
 * - `process.parentPort` carries activity to the shell's update manager, so
 *   an app-layer swap waits until no turn is running;
 * - `UCCH_LOCAL_SECRET` is a per-launch secret the shell adds as a header to
 *   every request its window makes; the server on 127.0.0.1 refuses requests
 *   without it, so other local users and processes cannot drive it.
 *
 * Outside the desktop there is no port and no secret: both are no-ops.
 */

import { timingSafeEqual } from "node:crypto";

export const LOCAL_SECRET_HEADER = "x-ucch-local";

interface ParentPort {
  postMessage(message: unknown): void;
}

function parentPort(): ParentPort | null {
  const p = (process as unknown as { parentPort?: ParentPort }).parentPort;
  return p && typeof p.postMessage === "function" ? p : null;
}

export function toShell(message: { type: "turn-start" | "turn-end"; threadId: string } | { type: "input" }): void {
  try {
    parentPort()?.postMessage(message);
  } catch {
    // The shell is gone; this process is about to be stopped.
  }
}

/**
 * The agent's running-turn map, reporting each turn's start and end to the
 * shell. A Map, so the many places that set and delete entries need no
 * change of their own.
 */
export class ReportingRunMap<V> extends Map<string, V> {
  override set(key: string, value: V): this {
    const added = !this.has(key);
    super.set(key, value);
    if (added) toShell({ type: "turn-start", threadId: key });
    return this;
  }

  override delete(key: string): boolean {
    const removed = super.delete(key);
    if (removed) toShell({ type: "turn-end", threadId: key });
    return removed;
  }
}

/** Whether a request carries the launch secret; always true when none is set. */
export function hasLocalSecret(secret: string | undefined, header: string | string[] | undefined): boolean {
  if (!secret) return true;
  const given = Array.isArray(header) ? header[0] : header;
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}
