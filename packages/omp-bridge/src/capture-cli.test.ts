import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, it } from "vitest";

function run(...args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", join(import.meta.dirname, "capture-cli.ts"), "--", ...args], {
    env: { ...process.env, UCCH_BRIDGE_ENV_FILE: "" }, maxBuffer: 6 * 1024 * 1024,
  });
}

it("passes through empty output and shell exit status", () => {
  const result = run("exit 17");
  expect(result.status).toBe(17);
  expect(result.stdout.length).toBe(0);
});

it("keeps binary bytes and literal arguments without a shell", () => {
  const result = run(process.execPath, "-e", "process.stderr.write(Buffer.from([0,255]));", "$HOME");
  expect(result.stdout).toEqual(Buffer.from([0, 255]));
});

it("reports a terminating signal", () => {
  expect(run("kill -TERM $$").status).toBe(143);
});

it("retains the tail and notes missing bytes when storage is down", () => {
  const result = run(process.execPath, "-e", "process.stdout.write('a'.repeat(5300000) + 'END')");
  expect(result.stdout.toString().slice(-2200)).toMatch(/bytes omitted\]\na+END$/);
});
