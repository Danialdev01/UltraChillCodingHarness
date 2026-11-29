import { randomBytes } from "node:crypto";
import { ExecInterruptedError, type ExecOptions, type ExecResult, type Executor } from "@ucch/agent";
import type { TerminalTap } from "./terminals.js";

/** Bytes of output kept per command by default, the same order as the SSH executor's. */
const DEFAULT_MAX_OUTPUT = 256 * 1024;

/**
 * The marks around a command's output: an OSC sequence with a number no
 * terminal uses, which xterm draws as nothing. `printf` writes the escape at
 * run time, so the line the shell echoes as it is typed holds `\033`
 * spelled out and never reads as a mark itself.
 */
const OSC = 6973;
const startMark = (token: string) => `\x1b]${OSC};s;${token}\x07`;
const endMark = (token: string) => new RegExp(`\\x1b\\]${OSC};e;${token};(-?\\d+)\\x07`);
/** Longer than any end mark, so one cut across two chunks is still found. */
const MARK_TAIL = 64;

export type ShellFamily = "posix" | "fish";

/**
 * The line typed into the shell for `script`: a start mark, the script, and
 * an end mark carrying its exit status.
 *
 * The script sits in a group closed on a line of its own, so one that ends
 * in a comment or a trailing `&` still reaches the end mark. Each newline is
 * typed as Enter. Ctrl-E then Ctrl-U first clears whatever was half-typed at
 * the prompt, so it is not run in front of the command.
 */
export function terminalLine(script: string, token: string, shell: ShellFamily): string {
  const start = `printf '\\033]${OSC};s;${token}\\007'`;
  const body = script.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  const line =
    shell === "fish"
      ? `begin; ${start}; ${body}\nend; printf '\\033]${OSC};e;${token};%s\\007' $status`
      : `{ ${start}; ${body}\n}; printf '\\033]${OSC};e;${token};%s\\007' "$?"`;
  return `\x05\x15${line.replace(/\n/g, "\r")}\r`;
}

/** What a terminal printed, as text: colours, cursor moves and titles out, line ends plain. */
export function plainOutput(raw: string): string {
  return (
    raw
      // OSC ... BEL or ST
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
      // CSI
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
      // Other two-byte escapes
      .replace(/\x1b[@-Z\\-_]/g, "")
      .replace(/\r+\n/g, "\n")
      // A carriage return alone rewrites its line (progress bars): keep the last write.
      .split("\n")
      .map((line) => line.slice(line.lastIndexOf("\r") + 1))
      .join("\n")
      .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")
  );
}

/**
 * The Terminal section's agent, with its commands typed into the person's
 * own shell.
 *
 * `bash` calls go into the open terminal pane, where the person sees them
 * run, and their state stays: a `cd` or an `export` is still there for the
 * next command, theirs or the agent's. Output is read off the terminal
 * between two marks. stdout and stderr arrive together, since a terminal has
 * only one stream. A command that runs too long or is stopped gets a Ctrl-C.
 *
 * Files still go over SFTP (`fallback`), and so does any command that is not
 * the `bash` tool's.
 */
export class TerminalExecutor implements Executor {
  #shell: Promise<ShellFamily> | null = null;
  #busy: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly tap: () => TerminalTap | null,
    private readonly fallback: Executor,
    /** The login shell's name on the host, to know how to read an exit status. */
    private readonly detectShell: () => Promise<string>,
  ) {}

  root(): string {
    return this.fallback.root();
  }

  resolve(path: string): string {
    return this.fallback.resolve(path);
  }

  readFile(path: string, options?: { maxBytes?: number }): Promise<string> {
    return this.fallback.readFile(path, options);
  }

  writeFile(path: string, content: string): Promise<void> {
    return this.fallback.writeFile(path, content);
  }

  removeFile(path: string): Promise<boolean> {
    return this.fallback.removeFile(path);
  }

  exec(argv: string[], options: ExecOptions): Promise<ExecResult> {
    const script = argv.length === 3 && argv[0] === "bash" && argv[1] === "-lc" ? argv[2]! : null;
    if (script === null || options.cwd || !this.tap()) return this.fallback.exec(argv, options);
    // One at a time: two commands typed into one prompt would run as one line.
    const run = this.#busy.then(
      () => this.#run(script, options),
      () => this.#run(script, options),
    );
    this.#busy = run.catch(() => {});
    return run;
  }

  async #family(): Promise<ShellFamily> {
    this.#shell ??= this.detectShell().then(
      (name) => (/(^|\/)fish$/.test(name.trim()) ? "fish" : "posix"),
      () => "posix" as const,
    );
    return this.#shell;
  }

  async #run(script: string, options: ExecOptions): Promise<ExecResult> {
    const tap = this.tap();
    if (!tap) return this.fallback.exec(["bash", "-lc", script], options);
    const shell = await this.#family();
    const token = randomBytes(6).toString("hex");
    const start = startMark(token);
    const end = endMark(token);
    const maxBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;

    return new Promise<ExecResult>((resolve, reject) => {
      let seen = "";
      let started = false;
      let body = "";
      let pending = "";
      let truncated = false;
      let settled = false;

      // The head of a long output is kept; the rest is counted as cut.
      const keep = (text: string) => {
        if (!text) return;
        const room = maxBytes - body.length;
        if (text.length > room) truncated = true;
        if (room > 0) body += text.slice(0, room);
      };

      const result = (exitCode: number): ExecResult => ({
        stdout: plainOutput(body).replace(/^\n+/, "").replace(/\s+$/, ""),
        stderr: "",
        exitCode,
        truncated,
      });

      const finish = (settle: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        offData();
        offExit();
        options.signal?.removeEventListener("abort", onAbort);
        settle();
      };

      const interrupt = (reason: "timeout" | "aborted") => {
        keep(pending);
        tap.write("\x03");
        const message =
          reason === "timeout"
            ? `the command ran past ${Math.round(options.timeoutMs / 1000)}s and was stopped with Ctrl-C`
            : "the turn was cancelled; the command was stopped with Ctrl-C";
        finish(() => reject(new ExecInterruptedError(reason, result(130), message)));
      };

      const onAbort = () => interrupt("aborted");
      const timer = setTimeout(() => interrupt("timeout"), options.timeoutMs);

      const offData = tap.onData((chunk) => {
        if (!started) {
          seen += chunk;
          const at = seen.indexOf(start);
          if (at < 0) {
            // Only the tail can hold the start of a mark cut in two.
            if (seen.length > 4096) seen = seen.slice(-start.length);
            return;
          }
          started = true;
          chunk = seen.slice(at + start.length);
          seen = "";
        }
        // The last few characters wait in `pending`, in case they are the
        // start of an end mark the next chunk finishes.
        pending += chunk;
        const done = end.exec(pending);
        if (done) {
          keep(pending.slice(0, done.index));
          finish(() => resolve(result(Number(done[1]))));
          return;
        }
        keep(pending.slice(0, -MARK_TAIL));
        pending = pending.slice(-MARK_TAIL);
      });

      const offExit = tap.onExit(() => {
        keep(pending);
        finish(() => reject(new ExecInterruptedError("aborted", result(-1), "the terminal closed before the command finished")));
      });

      if (options.signal?.aborted) {
        onAbort();
        return;
      }
      options.signal?.addEventListener("abort", onAbort, { once: true });
      tap.write(terminalLine(script, token, shell));
    });
  }
}
