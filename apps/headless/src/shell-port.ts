/**
 * The desktop shell's message port (plan14 §6). Inside UCCH Native the
 * runtime runs in an Electron utility process, where `process.parentPort`
 * carries messages to the shell: activity for the idle gate (`turn-start`,
 * `turn-end`, `input`) and main's link protocol. Anywhere else (a container,
 * tests) there is no port and these are no-ops.
 */

export type ShellMessage =
  | { type: "device-account"; defaults: import("@ucch/protocol").NodeResult<"device.account">["defaults"] }
  | { type: "device-revoked" }
  | { type: "turn-start"; threadId: string }
  | { type: "turn-end"; threadId: string }
  | { type: "input" }
  | { type: "main-protocol"; protocol: number }
  /** Link and outbox state, for the "working offline" indicator (plan14 §4). */
  | { type: "link-state"; online: boolean; queuedUsage: number; outboxFull: boolean }
  /** Sync mode (plan14 §3): messages main queued for a session this device runs, in seq order. */
  | { type: "sync-messages"; threadId: string; messages: import("@ucch/protocol").NodeResult<"sync.queue">["messages"] }
  /** Main names a folder nobody on this computer chose (plan17 Phase 1): the shell asks, and answers `sync-approved`. */
  | { type: "sync-approval"; projectId: string; path: string }
  /** Sync mode: the person moved a session away mid-turn and confirmed; stop that turn here. */
  | { type: "sync-cancel-turn"; threadId: string; turnId: string };

interface ParentPort {
  postMessage(message: unknown): void;
  on?(event: "message", callback: (event: { data: unknown }) => void): void;
  off?(event: "message", callback: (event: { data: unknown }) => void): void;
}

function port(): ParentPort | null {
  const p = (process as unknown as { parentPort?: ParentPort }).parentPort;
  return p && typeof p.postMessage === "function" ? p : null;
}

export function toShell(message: ShellMessage): void {
  try {
    port()?.postMessage(message);
  } catch {
    // The shell went away; the runtime is about to be stopped.
  }
}

/** Listens for messages from the shell; returns the unsubscribe. A no-op without a port. */
export function fromShell(listener: (message: unknown) => void, p: ParentPort | null = port()): () => void {
  if (!p?.on) return () => {};
  const receive = ({ data }: { data: unknown }) => listener(data);
  p.on("message", receive);
  return () => p.off?.("message", receive);
}
