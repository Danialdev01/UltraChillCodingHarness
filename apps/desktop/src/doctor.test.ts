import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { runDoctorProcess, type DoctorProcess } from "./doctor.js";

const options = { dataDir: "/data/node", mainUrl: "https://main.example", shellVersion: "1.0.0" };

function child(): DoctorProcess & { stdout: EventEmitter; exit(): void; killed: boolean } {
  const events = new EventEmitter();
  const stdout = new EventEmitter();
  const c = {
    stdout,
    killed: false,
    once: (event: "exit", listener: (code: number) => void) => events.once(event, listener),
    exit: () => events.emit("exit", 1),
    kill() {
      c.killed = true;
      c.exit();
    },
  };
  return c;
}

describe("the desktop's connection checks", () => {
  it("reads the report whatever pieces it comes in, and hands over no key", async () => {
    const c = child();
    let env: Record<string, string> = {};
    const report = runDoctorProcess((e) => ((env = e), c), options);
    const text = Buffer.from(JSON.stringify({ v: 1, at: "", version: "1", system: "Linux", checks: [{ id: "dns", status: "fail", detail: "“main” é" }] }));
    // Split inside a character.
    c.stdout.emit("data", text.subarray(0, text.length - 5));
    c.stdout.emit("data", text.subarray(text.length - 5));
    c.exit();
    expect((await report).checks[0]).toMatchObject({ id: "dns", detail: "“main” é" });
    expect(env).toMatchObject({ UCCH_NODE_COMMAND: "doctor --json", UCCH_NODE_KIND: "personal" });
    expect(Object.keys(env)).not.toContain("UCCH_NODE_KEY_PEM");
  });

  it("says so when the build is too old to answer or never ends", async () => {
    const old = child();
    const answer = runDoctorProcess(() => old, options);
    old.stdout.emit("data", Buffer.from("[ucch-node] waiting for main"));
    old.exit();
    await expect(answer).rejects.toThrow(/Update it/);
    const stuck = child();
    await expect(runDoctorProcess(() => stuck, { ...options, timeoutMs: 5 })).rejects.toThrow(/too long/);
    expect(stuck.killed).toBe(true);
  });
});
