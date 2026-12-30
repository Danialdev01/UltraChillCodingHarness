import { describe, expect, it } from "vitest";
import { IdleTracker } from "./idle.js";
import { ShellUpdater, type AutoUpdaterLike, type ShellState } from "./shell.js";

describe("IdleTracker", () => {
  it("counts a clone or an import as work, asked for or hidden all the same", () => {
    let importing = true;
    const idle = new IdleTracker({ now: () => 0, quietMs: 0, busy: () => importing });
    idle.setHidden(true);
    expect([idle.working, idle.isIdle(), idle.isIdle(true)]).toEqual([true, false, false]);
    importing = false;
    expect([idle.working, idle.isIdle(), idle.isIdle(true)]).toEqual([false, true, true]);
    idle.onMessage({ type: "turn-start", threadId: "t" });
    expect(idle.working).toBe(true);
  });

  it("is idle after 60 s with no turn and no input", () => {
    let now = 0;
    const idle = new IdleTracker({ now: () => now });
    expect(idle.isIdle()).toBe(false);
    now = 59_999;
    expect(idle.isIdle()).toBe(false);
    now = 60_000;
    expect(idle.isIdle()).toBe(true);
    idle.onMessage({ type: "input" });
    expect(idle.isIdle()).toBe(false);
  });

  it("is never idle while a turn runs, hidden or not", () => {
    let now = 0;
    const idle = new IdleTracker({ now: () => now });
    idle.onMessage({ type: "turn-start", threadId: "t1" });
    idle.onMessage({ type: "turn-start", threadId: "t2" });
    idle.setHidden(true);
    now = 10 * 60_000;
    expect(idle.isIdle()).toBe(false);
    idle.onMessage({ type: "turn-end", threadId: "t1" });
    expect(idle.isIdle()).toBe(false);
    idle.onMessage({ type: "turn-end", threadId: "t2" });
    // Hidden: no need to wait out the quiet minute.
    expect(idle.isIdle()).toBe(true);
  });

  it("skips the quiet minute when the person asked, but never a running turn", () => {
    const idle = new IdleTracker({ now: () => 0 });
    expect(idle.isIdle(true)).toBe(true);
    idle.onMessage({ type: "turn-start", threadId: "t1" });
    expect(idle.isIdle(true)).toBe(false);
  });

  it("forgets running turns when the runtime restarts, and ignores junk", () => {
    const idle = new IdleTracker({ now: () => 0 });
    idle.onMessage({ type: "turn-start", threadId: "t1" });
    idle.onMessage(null);
    idle.onMessage({ type: "nope" });
    idle.onMessage({ type: "reset" });
    expect(idle.runningTurns).toBe(0);
  });
});

class FakeAutoUpdater implements AutoUpdaterLike {
  autoDownload = false;
  autoInstallOnAppQuit = false;
  checks = 0;
  installed: unknown[] = [];
  listeners = new Map<string, (arg: never) => void>();
  available = true;
  async checkForUpdates() {
    this.checks += 1;
    return { isUpdateAvailable: this.available };
  }
  quitAndInstall(...args: unknown[]) {
    this.installed.push(args);
  }
  on(event: string, listener: (arg: never) => void) {
    this.listeners.set(event, listener);
    return this;
  }
  emit(event: string, arg: unknown) {
    this.listeners.get(event)?.(arg as never);
  }
}

describe("ShellUpdater", () => {
  it("downloads in the background and installs on quit", () => {
    const updater = new FakeAutoUpdater();
    new ShellUpdater({ updater, version: "0.10.0" });
    expect(updater.autoDownload).toBe(true);
    expect(updater.autoInstallOnAppQuit).toBe(true);
  });

  it("marks a downloaded shell required when the app layer needs it", async () => {
    const updater = new FakeAutoUpdater();
    const states: ShellState[] = [];
    const shell = new ShellUpdater({ updater, version: "0.10.0", onState: (s) => states.push(s) });
    expect(shell.satisfies("0.10.0")).toBe(true);
    expect(shell.satisfies("0.11.0")).toBe(false);
    await shell.check("0.11.0");
    expect(updater.checks).toBe(1);
    expect(states[0]).toEqual({ kind: "downloading", wanted: "0.11.0" });
    updater.emit("update-downloaded", { version: "0.11.2" });
    expect(shell.state).toEqual({ kind: "ready", version: "0.11.2", required: true });
    shell.restartNow();
    expect(updater.installed).toHaveLength(1);
  });

  it("an optional shell update is not required", async () => {
    const updater = new FakeAutoUpdater();
    const shell = new ShellUpdater({ updater, version: "0.10.0" });
    await shell.check();
    updater.emit("update-downloaded", { version: "0.10.5" });
    expect(shell.state).toEqual({ kind: "ready", version: "0.10.5", required: false });
    // Ready: no more checks.
    await shell.check();
    expect(updater.checks).toBe(1);
  });

  it("reports download progress once per percent, and says when there is nothing newer", async () => {
    const updater = new FakeAutoUpdater();
    const states: ShellState[] = [];
    const shell = new ShellUpdater({ updater, version: "0.10.0", onState: (s) => states.push(s) });
    await shell.check();
    for (const percent of [10.2, 10.9, 50]) updater.emit("download-progress", { percent });
    expect(states.map((s) => (s.kind === "downloading" ? s.percent : s.kind))).toEqual([0, 10, 50]);
    // One download at a time.
    await shell.check();
    expect(updater.checks).toBe(1);

    const none = new FakeAutoUpdater();
    none.available = false;
    const current = new ShellUpdater({ updater: none, version: "0.10.0" });
    await current.check();
    expect(current.state).toEqual({ kind: "current" });
    // Needed and not offered: a failure, not an endless download.
    await current.check("0.12.0");
    expect(current.state.kind).toBe("failed");
  });

  it("says why it failed and tries again on the next check", async () => {
    const updater = new FakeAutoUpdater();
    const shell = new ShellUpdater({ updater, version: "0.10.0" });
    await shell.check("0.12.0");
    updater.emit("error", new Error("offline"));
    expect(shell.state).toMatchObject({ kind: "failed", error: { message: "offline" } });
    await shell.check("0.12.0");
    expect(updater.checks).toBe(2);
  });
});
