import { describe, expect, it, vi } from "vitest";
import { ExecInterruptedError, type Executor } from "@ucch/agent";
import { plainOutput, terminalLine, TerminalExecutor } from "./terminal-executor.js";
import type { TerminalTap } from "./terminals.js";

/**
 * A shell that echoes what is typed, then "runs" it: prints the start mark,
 * the canned output, and the end mark with the canned status, the way the
 * two `printf`s in the typed line would.
 */
function fakeShell(reply: (script: string) => { output: string; status: number } | null) {
  const data = new Set<(d: string) => void>();
  const exit = new Set<() => void>();
  const typed: string[] = [];
  const tap: TerminalTap = {
    write(input) {
      typed.push(input);
      const marks = /printf '\\033\]6973;s;([0-9a-f]+)\\007'; ([\s\S]*)\r\}; printf/.exec(input);
      if (!marks) return;
      const [, token, script] = marks;
      const echo = input.replace(/\x1b/g, "^[");
      const answer = reply(script!.replace(/\r/g, "\n"));
      setTimeout(() => {
        for (const listener of data) listener(echo + "\r\n");
        if (!answer) return;
        // Split mid-mark, as a network read would.
        const out = `\x1b]6973;s;${token}\x07${answer.output}\x1b]6973;e;${token};${answer.status}\x07$ `;
        const cut = out.length - 5;
        for (const listener of data) listener(out.slice(0, cut));
        for (const listener of data) listener(out.slice(cut));
      }, 1);
    },
    onData(listener) {
      data.add(listener);
      return () => data.delete(listener);
    },
    onExit(listener) {
      exit.add(listener);
      return () => exit.delete(listener);
    },
  };
  return { tap, typed, close: () => exit.forEach((l) => l()) };
}

const fallback = {
  root: () => "/home/me",
  resolve: (p: string) => p,
  exec: vi.fn(async () => ({ stdout: "hidden", stderr: "", exitCode: 0, truncated: false })),
  readFile: async () => "",
  writeFile: async () => {},
  removeFile: async () => true,
} satisfies Executor;

const posix = async () => "/bin/bash";

describe("TerminalExecutor", () => {
  it("types bash commands into the terminal and reads their output and status back", async () => {
    const shell = fakeShell(() => ({ output: "\x1b[32mok\x1b[0m\r\nline two\r\n", status: 3 }));
    const executor = new TerminalExecutor(() => shell.tap, fallback, posix);
    const result = await executor.exec(["bash", "-lc", "systemctl status nginx"], { timeoutMs: 5_000 });
    expect(result).toEqual({ stdout: "ok\nline two", stderr: "", exitCode: 3, truncated: false });
    expect(shell.typed[0]).toContain("systemctl status nginx");
    expect(fallback.exec).not.toHaveBeenCalled();
  });

  it("runs commands one at a time", async () => {
    const shell = fakeShell((script) => ({ output: `${script}\r\n`, status: 0 }));
    const executor = new TerminalExecutor(() => shell.tap, fallback, posix);
    const [a, b] = await Promise.all([
      executor.exec(["bash", "-lc", "echo a"], { timeoutMs: 5_000 }),
      executor.exec(["bash", "-lc", "echo b"], { timeoutMs: 5_000 }),
    ]);
    expect([a.stdout, b.stdout]).toEqual(["echo a", "echo b"]);
  });

  it("stops a command that runs too long with Ctrl-C", async () => {
    const shell = fakeShell(() => null);
    const executor = new TerminalExecutor(() => shell.tap, fallback, posix);
    await expect(executor.exec(["bash", "-lc", "sleep 100"], { timeoutMs: 30 })).rejects.toBeInstanceOf(ExecInterruptedError);
    expect(shell.typed.at(-1)).toBe("\x03");
  });

  it("falls back to its own shell when no terminal is open", async () => {
    const executor = new TerminalExecutor(() => null, fallback, posix);
    const result = await executor.exec(["bash", "-lc", "uptime"], { timeoutMs: 5_000 });
    expect(result.stdout).toBe("hidden");
  });
});

describe("terminalLine", () => {
  it("closes the group on its own line, so a trailing comment cannot swallow the end mark", () => {
    const line = terminalLine("ls # look", "abc", "posix");
    expect(line).toBe(`\x05\x15{ printf '\\033]6973;s;abc\\007'; ls # look\r}; printf '\\033]6973;e;abc;%s\\007' "$?"\r`);
  });

  it("reads fish's exit status from $status", () => {
    expect(terminalLine("ls", "abc", "fish")).toContain("end; printf '\\033]6973;e;abc;%s\\007' $status");
  });
});

describe("plainOutput", () => {
  it("drops colours and titles and keeps the last write of a rewritten line", () => {
    expect(plainOutput("\x1b]0;title\x07\x1b[1mbold\x1b[0m\r\n10%\r50%\r100%\r\n")).toBe("bold\n100%\n");
  });
});
