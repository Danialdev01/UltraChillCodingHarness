import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComposerDraft } from "@ucch/protocol";
import { createComposerSync, draftKey } from "./composer-sync";

const d = (text: string): ComposerDraft => ({ text, attachments: [], reference: null });

/** A fake server holding one draft, answering like the real one. */
function harness() {
  let rev = 0;
  let serverDraft = d("");
  const sent: Array<{ baseRev: number; text: string }> = [];
  const applied: string[] = [];
  let serverTyped = false;

  const sync = createComposerSync({
    delayMs: 100,
    send: async (baseRev, draft) => {
      sent.push({ baseRev, text: draft.text });
      await Promise.resolve();
      if (baseRev !== rev) {
        // The server pushes what won before refusing.
        sync.remote({ rev, draft: serverDraft, own: false, typed: serverTyped });
        throw "conflict";
      }
      rev += 1;
      serverDraft = draft;
      serverTyped = true;
      sync.remote({ rev, draft, own: true, typed: false });
    },
    isConflict: (e) => e === "conflict",
    apply: (draft) => applied.push(draft.text),
  });

  /** Another window writing straight to the server. */
  const other = (text: string) => {
    rev += 1;
    serverDraft = d(text);
    serverTyped = true;
    sync.remote({ rev, draft: serverDraft, own: false, typed: true });
  };

  /** The box emptied after a send: a new rev nobody typed. */
  const cleared = () => {
    rev += 1;
    serverDraft = d("");
    serverTyped = false;
    sync.remote({ rev, draft: serverDraft, own: false, typed: false });
  };

  return { sync, sent, applied, other, cleared, server: () => serverDraft.text };
}

describe("createComposerSync", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("coalesces typing into one update after the pause", async () => {
    const h = harness();
    h.sync.local(d("h"));
    h.sync.local(d("he"));
    h.sync.local(d("hey"));
    await vi.advanceTimersByTimeAsync(100);
    expect(h.sent).toEqual([{ baseRev: 0, text: "hey" }]);
    expect(h.server()).toBe("hey");
  });

  it("shows a draft this tab wrote elsewhere (a session opened on a task), but never its own echo", async () => {
    const h = harness();
    // The new-session dialog filled the box before this chat was open; the
    // subscription's snapshot names this tab as the writer.
    h.sync.remote({ rev: 1, draft: d("the task's plan"), own: true, typed: false });
    expect(h.applied).toEqual(["the task's plan"]);
    // What is typed after it builds on its rev, and the echo is not re-applied.
    h.sync.local(d("the task's plan, edited"));
    await vi.advanceTimersByTimeAsync(100);
    expect(h.sent).toEqual([{ baseRev: 1, text: "the task's plan, edited" }]);
    expect(h.applied).toEqual(["the task's plan"]);
  });

  it("builds the next update on its own echoed rev", async () => {
    const h = harness();
    h.sync.local(d("a"));
    await vi.advanceTimersByTimeAsync(100);
    h.sync.local(d("ab"));
    await vi.advanceTimersByTimeAsync(100);
    expect(h.sent.map((s) => s.baseRev)).toEqual([0, 1]);
    expect(h.server()).toBe("ab");
  });

  it("shows another window's draft at once when nothing is unsent here", () => {
    const h = harness();
    h.other("from the other window");
    expect(h.applied).toEqual(["from the other window"]);
  });

  it("refuses this window's edit when the other wrote first, and reverts to theirs", async () => {
    const h = harness();
    h.sync.local(d("mine"));
    h.other("theirs"); // arrives while "mine" is waiting to go
    expect(h.applied).toEqual([]); // held, not shown over the typing
    await vi.advanceTimersByTimeAsync(100);
    expect(h.sent).toEqual([{ baseRev: 0, text: "mine" }]);
    expect(h.server()).toBe("theirs");
    expect(h.applied).toEqual(["theirs"]);
  });

  it("keeps what was typed when the box is cleared under it, and resends it", async () => {
    const h = harness();
    h.sync.local(d("next question"));
    h.cleared(); // the last message's clear lands while this is waiting to go
    await vi.advanceTimersByTimeAsync(100);
    expect(h.applied).toEqual([]);
    await vi.advanceTimersByTimeAsync(100);
    expect(h.sent).toEqual([
      { baseRev: 0, text: "next question" },
      { baseRev: 1, text: "next question" },
    ]);
    expect(h.server()).toBe("next question");
  });

  it("types on normally after a revert", async () => {
    const h = harness();
    h.sync.local(d("mine"));
    h.other("theirs");
    await vi.advanceTimersByTimeAsync(100);
    h.sync.local(d("theirs, and more"));
    await vi.advanceTimersByTimeAsync(100);
    expect(h.server()).toBe("theirs, and more");
  });

  it("ignores the box being set to what it already is", async () => {
    const h = harness();
    h.other("same");
    h.sync.local(d("same"));
    await vi.advanceTimersByTimeAsync(100);
    expect(h.sent).toEqual([]);
  });

  it("discards what is unsent when the message goes", async () => {
    const h = harness();
    h.sync.local(d("question"));
    h.sync.discard();
    await vi.advanceTimersByTimeAsync(100);
    expect(h.sent).toEqual([]);
    expect(h.sync.pending).toBe(false);
  });

  describe("what the agent would run on", () => {
    const on = (text: string, model: string, more: Partial<ComposerDraft> = {}): ComposerDraft => ({ ...d(text), provider: "claude", model, ...more });
    /** Two windows on one server; each takes up the other's text and keeps its own model, as the chat does. */
    function windows() {
      let rev = 0;
      let sends = 0;
      const open = (model: string) => {
        const at = { model, text: "", sync: null as unknown as ReturnType<typeof createComposerSync> };
        at.sync = createComposerSync({
          delayMs: 100,
          send: async (baseRev, draft) => {
            if (baseRev !== rev) throw "conflict";
            rev += 1;
            sends += 1;
            for (const other of all) other.sync.remote({ rev, draft, own: other === at, typed: other !== at });
          },
          isConflict: (e) => e === "conflict",
          apply: (draft) => {
            at.text = draft.text;
            at.sync.local(on(at.text, at.model));
          },
        });
        at.sync.local(on("", model));
        return at;
      };
      const all: Array<ReturnType<typeof open>> = [];
      all.push(open("opus"), open("haiku"));
      return { a: all[0]!, b: all[1]!, sends: () => sends };
    }

    it("is sent again when the model or plan mode changes under the same words", async () => {
      const sent: ComposerDraft[] = [];
      const sync = createComposerSync({ delayMs: 100, send: async (_rev, draft) => void sent.push(draft), isConflict: () => false, apply: () => {} });
      for (const draft of [on("hi", "opus"), on("hi", "haiku"), on("hi", "haiku"), on("hi", "haiku", { plan: "draft" })]) {
        sync.local(draft);
        await vi.advanceTimersByTimeAsync(200);
      }
      expect(sent.map((draft) => [draft.model, draft.plan])).toEqual([["opus", undefined], ["haiku", undefined], ["haiku", "draft"]]);
    });

    it("is not sent for an empty box", async () => {
      const sent: ComposerDraft[] = [];
      const sync = createComposerSync({ delayMs: 100, send: async (_rev, draft) => void sent.push(draft), isConflict: () => false, apply: () => {} });
      sync.local(on("", "opus"));
      sync.local(on("", "haiku"));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sent).toEqual([]);
    });

    it("does not set two windows on different models answering each other", async () => {
      const w = windows();
      w.a.sync.local(on("hello", "opus"));
      await vi.advanceTimersByTimeAsync(5_000);
      expect([w.b.text, w.sends()]).toEqual(["hello", 1]);
      w.b.sync.local(on("hello there", "haiku"));
      await vi.advanceTimersByTimeAsync(5_000);
      expect([w.a.text, w.sends()]).toEqual(["hello there", 2]);
    });
  });
});

describe("the mode in a shared draft", () => {
  const base: ComposerDraft = { text: "hi", attachments: [], reference: null };

  // A window still on the build before `mode` sends only the old flag.
  it("reads the legacy research flag as the research mode", () => {
    expect(draftKey({ ...base, research: true })).toBe(draftKey({ ...base, mode: "research" }));
    expect(draftKey({ ...base, research: false })).toBe(draftKey(base));
  });

  it("tells the modes apart", () => {
    expect(draftKey({ ...base, mode: "documentation" })).not.toBe(draftKey({ ...base, mode: "research" }));
  });
});
