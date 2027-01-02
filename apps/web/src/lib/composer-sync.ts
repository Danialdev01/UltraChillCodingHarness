/**
 * Keeping one thread's prompt box the same in every window.
 *
 * Pure -- no React, no socket -- so the rules can be tested with fake timers:
 *
 * - A local edit is sent after a short pause, one update in flight at a time;
 *   an edit made while one is in flight goes when it is answered.
 * - Each update names the rev its text was typed against. That rev moves on
 *   only when this window adopts a draft -- another window's, or its own
 *   echoed back -- never merely because one went past while it was typing.
 *   So two windows typing at once cannot both win: the later one is refused.
 * - A remote draft is shown at once when this window has nothing unsent.
 *   Otherwise it is held. If this window's update is then refused because
 *   another window typed first, the held draft replaces what was typed here.
 *   If it was refused over a change nobody typed -- the box emptied after a
 *   send, or a snapshot this window missed -- what was typed here is resent
 *   on the newer rev instead, so no keystrokes are lost.
 * - What the agent would run on (harness, model, plan mode) goes with the
 *   draft, so the server can start the right one early, but is each window's
 *   own. A change of it is sent only when made here: two windows on different
 *   models would otherwise correct each other for ever.
 */

import type { ComposerDraft } from "@ucch/protocol";

export interface ComposerEvent {
  rev: number;
  draft: ComposerDraft;
  /** This window's own update, echoed back. */
  own: boolean;
  /** Another window's keystrokes, as opposed to a change nobody typed (a clear after a send). */
  typed: boolean;
}

export interface ComposerSyncOptions {
  delayMs: number;
  send(baseRev: number, draft: ComposerDraft): Promise<void>;
  /** Whether a rejection from `send` means another window wrote first. */
  isConflict(error: unknown): boolean;
  /** Puts a draft from elsewhere into the prompt box. */
  apply(draft: ComposerDraft): void;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

export interface ComposerSync {
  /** The prompt box changed here. A draft equal to the last one synced is ignored. */
  local(draft: ComposerDraft): void;
  /** The server said what the prompt box now holds. */
  remote(event: ComposerEvent): void;
  /**
   * Forgets anything unsent without sending it: the message went, and the
   * server is about to clear the box for every window.
   */
  discard(): void;
  readonly pending: boolean;
  dispose(): void;
}

export function draftKey(draft: ComposerDraft): string {
  return JSON.stringify([
    draft.text,
    draft.attachments.map((a) => a.uploadId ?? a.id),
    draft.reference,
    draft.mode ?? (draft.research ? "research" : null),
    draft.effort ?? null,
  ]);
}

/** What only the agent started ahead of the message goes by. */
function launchKey(draft: ComposerDraft): string {
  return JSON.stringify([draft.provider ?? null, draft.model ?? null, draft.plan ?? null]);
}

export function createComposerSync(options: ComposerSyncOptions): ComposerSync {
  const setT = options.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
  const clearT = options.clearTimeout ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));

  /** The rev the text here was typed against. */
  let baseRev = 0;
  /** What the server and this window last agreed the box holds. */
  let synced = draftKey({ text: "", attachments: [], reference: null });
  /** What the agent would run on here, when it was last looked at. */
  let launch: string | null = null;
  let waiting: ComposerDraft | null = null;
  let inFlight = false;
  let timer: unknown = null;
  /** The newest draft from elsewhere, held while this window has its own unsent. */
  let held: ComposerEvent | null = null;
  let disposed = false;

  function schedule() {
    if (timer !== null || inFlight || disposed) return;
    timer = setT(() => {
      timer = null;
      void flush();
    }, options.delayMs);
  }

  async function flush() {
    if (!waiting || inFlight || disposed) return;
    const draft = waiting;
    waiting = null;
    inFlight = true;
    try {
      await options.send(baseRev, draft);
      synced = draftKey(draft);
    } catch (error) {
      if (options.isConflict(error) && held?.typed) {
        // Another window typed first. Its draft -- pushed just before the
        // refusal -- replaces everything typed here that had not gone.
        waiting = null;
        adopt(held);
      } else if (options.isConflict(error)) {
        // The box moved on without anyone typing in it: build on that and
        // send what was typed here again.
        if (held) {
          baseRev = held.rev;
          synced = draftKey(held.draft);
          held = null;
        }
        waiting = waiting ?? draft;
      } else {
        // Not a clash, just not delivered: try again with whatever is newest.
        waiting = waiting ?? draft;
      }
    } finally {
      inFlight = false;
    }
    if (waiting) schedule();
  }

  function adopt(event: ComposerEvent) {
    baseRev = event.rev;
    synced = draftKey(event.draft);
    held = null;
    options.apply(event.draft);
  }

  return {
    local(draft) {
      if (disposed) return;
      const before = launch;
      launch = launchKey(draft);
      const chosen = before !== null && before !== launch && draft.text.trim() !== "";
      if (draftKey(draft) === synced && !waiting && !chosen) return;
      waiting = draft;
      schedule();
    },
    remote(event) {
      if (disposed) return;
      if (event.own) {
        // This tab wrote it, but not through this box: nothing is being sent
        // from here, and it is not what was last agreed. A draft another part
        // of the tab put there -- a session opened on a task fills the new
        // session's box before its chat is open -- is shown, not ignored.
        if (!waiting && !inFlight && draftKey(event.draft) !== synced) {
          adopt(event);
          return;
        }
        // Ours, back from the server: what was typed since builds on it.
        baseRev = event.rev;
        return;
      }
      if (waiting || inFlight) {
        held = event;
        return;
      }
      adopt(event);
    },
    discard() {
      waiting = null;
      if (timer !== null) clearT(timer);
      timer = null;
    },
    get pending() {
      return waiting !== null || inFlight;
    },
    dispose() {
      disposed = true;
      if (timer !== null) clearT(timer);
      timer = null;
    },
  };
}
