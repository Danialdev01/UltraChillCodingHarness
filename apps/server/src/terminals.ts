import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import * as pty from "@lydell/node-pty";
import type { Command, DomainEvent } from "@ucch/protocol";
import type { ProfileRef } from "./profile-ref.js";
import type { ArgvWrapper } from "./child-priority.js";
import { previewCommand } from "./preview-bindings.js";
import { commandCwd, findCommand } from "./project-commands.js";
import { projectRoot, sessionTree } from "./trees.js";

/**
 * A real terminal per tab, running in the project's workspace.
 *
 * This is a pseudo-terminal, not a pipe: the shell is on the controlling end
 * of a tty, so it behaves the way it does in any other terminal. Line
 * editing, tab completion, colour, ctrl-C, job control, and anything that
 * draws its own screen -- vim, top, a package manager's progress bar -- all
 * work, because none of them are being emulated. The client runs xterm.js and
 * the two speak the same protocol they would over ssh.
 *
 * **What this runs as.** The shell is the operator's own login shell, with
 * their environment and their home directory, as the user the server runs as.
 * That is deliberate and it is what makes `node`, `php`, `composer` and
 * whatever else is installed through a version manager resolve at all -- a
 * scrubbed `PATH` finds none of them. It also means a command typed here can
 * do anything that user can do. That is the same trade the agent's `bash`
 * tool already makes, gated behind the same flag: development gets it
 * unasked, production has to say so with `AGENT_ALLOW_HOST_SHELL`.
 *
 * The one thing not inherited is the harness's own secrets -- `SECRET_KEY`,
 * `DATABASE_URL`, the GitHub client secret. Those are not the user's
 * credentials, they are the server's, and `env` is one word to type. See
 * `terminalEnv`.
 */

/**
 * Terminals open at once: in one project, for one person, on the whole
 * server. Each is a shell and whatever runs in it, so the server's share is
 * bounded however many people and projects there are. Over a limit the
 * terminal says so; nothing waits for a slot. `TERMINAL_MAX_*` in config.
 */
const MAX_SESSIONS_PER_PROJECT = 10;
const MAX_SESSIONS_PER_USER = 5;
const MAX_SESSIONS_TOTAL = 40;

/** Bytes sent in one `terminal.output` event; a large paste is split, not cut. */
const MAX_EVENT_BYTES = 64 * 1024;

/**
 * A terminal nobody is watching and nobody has typed into for this long is
 * closed.
 *
 * Leaving a session's page keeps its terminals: every session of the
 * project lists them, and a reload reattaches. So a shell outlives its page
 * on purpose, and what this reclaims is the shell no page will come back
 * for. While any page shows it the timer is put off (`watched`), so a dev
 * server left running in a tab that is open is never cut off. Fifteen
 * minutes is longer than a pause for thought and shorter than a forgotten
 * tab.
 */
const IDLE_TIMEOUT_MS = 15 * 60_000;

/**
 * Output kept per terminal, newest last, for a page that attaches to it
 * later: switching session, a reload, a second tab. Enough to put the last
 * few screens back; the scrollback beyond that is xterm's, in the page.
 */
const SCROLLBACK_BYTES = 256 * 1024;

/** What a terminal opens at, before the client reports its real size. */
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

/**
 * What a terminal runs: a local pty, or a shell on an SSH host
 * (`ssh-terminal.ts`). The reactor needs only this much of either.
 */
export interface TerminalProcess {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  onData(listener: (data: string) => void): unknown;
  onExit(listener: (event: { exitCode: number; signal?: number | string }) => void): unknown;
}

interface Session {
  id: string;
  /** Null for a shell on a saved SSH host, which belongs to no project. */
  projectId: string | null;
  /** Who opened it. Nobody else may write to it, resize it, or close it. */
  userId: string;
  /** The project session whose worktree it opened in; null for the project's checkout. */
  sessionHash: string | null;
  /** The tab's name, as the client asked for it. */
  label: string;
  program: TerminalProgram;
  /** The command button it runs, for a `command` terminal. */
  commandId?: string;
  /**
   * How the button's command ended, once it has: its exit status, read off
   * the shell's own end-of-command mark (`COMMAND_DONE`). Null while it runs.
   */
  commandExit: number | null;
  /** The end of the last output chunk, so a mark split across two is still seen. */
  markTail: string;
  createdAt: number;
  /** Its recent output, oldest first; see `SCROLLBACK_BYTES`. */
  scrollback: string[];
  scrollbackBytes: number;
  pty: TerminalProcess;
  idleTimer: NodeJS.Timeout;
  /** Its OMP bridge's files and token, once written; see `TerminalOptions.ompBridge`. */
  bridge?: Promise<{ dispose(): Promise<void> } | null>;
  /** Its bridge being taken down, once that has started. */
  unbridged?: Promise<void>;
  /** The saved SSH host a remote shell is on; absent for a local one. */
  hostId?: string;
}

/** node-pty hands back a disposable, the SSH shell a function: either way, a function. */
function unsubscriber(handle: unknown): () => void {
  if (typeof handle === "function") return handle as () => void;
  if (handle && typeof (handle as { dispose?: unknown }).dispose === "function") return () => (handle as { dispose(): void }).dispose();
  return () => {};
}

/** A remote shell the Terminal section's agent types into; see `TerminalReactor.tap`. */
export interface TerminalTap {
  write(data: string): void;
  onData(listener: (data: string) => void): () => void;
  onExit(listener: () => void): () => void;
}

/** A program a terminal can run other than the shell. */
export type TerminalProgram = "shell" | "claude-login" | "codex-login" | "command";

/** A running terminal, as the pages that list a project's terminals see it. */
export interface TerminalSummary {
  id: string;
  label: string;
  sessionHash: string | null;
  program: TerminalProgram;
  /** The command button a `command` terminal runs. */
  commandId?: string;
  /** How its command ended: the exit status, or null while it is still running. */
  commandExit?: number | null;
  createdAt: string;
}

export interface LoginLaunch {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  /** Typed into the shell once it starts: a command button's command line. */
  input?: string;
}

export interface TerminalOptions {
  workspaceRoot: string;
  /** False in production without `AGENT_ALLOW_HOST_SHELL`. */
  allowHostShell: boolean;
  /** Terminals open at once in one project, for one person, and in all. */
  maxPerProject?: number;
  maxPerUser?: number;
  maxTotal?: number;
  /** How long a terminal nobody types into, and nobody watches, stays open. */
  idleMs?: number;
  /**
   * The project's own limit -- its workspace's setting -- read as a terminal
   * opens. `maxPerProject` stays the ceiling above it. Absent: the ceiling.
   */
  projectLimit?: (projectId: string) => Promise<number>;
  /** Whether any page is showing the terminal: one that is is never idle-closed. */
  watched?: (terminalId: string) => boolean;
  /**
   * A user's list of terminals in a project changed: one opened or closed,
   * or a command button's command ended. What the header's run buttons
   * follow, without each page polling the list.
   */
  changed?: (userId: string, projectId: string) => void;
  /**
   * How to start a provider's sign-in flow for this user: the CLI, its
   * arguments, and the environment that points it at the user's own
   * credential directory. Absent means login terminals are refused.
   */
  prepareLogin?: (name: "claude" | "codex") => Promise<void>;
  login?: (userId: string, program: Exclude<TerminalProgram, "shell" | "command">, profile?: ProfileRef) => LoginLaunch;
  /**
   * The subject's own account by id, for a sign-in terminal that names one;
   * null when it is not the subject's (or not that provider's), and the
   * terminal is refused.
   */
  profile?: (subject: string, profileId: string, provider: "claude" | "codex") => Promise<ProfileRef | null>;
  /** The pty spawner. Injected by tests; the real one otherwise. */
  spawn?: typeof pty.spawn;
  /** Whether a path is in a workspace on a headless node, from cache (plan10 C5). */
  isRemote?: (path: string) => boolean;
  /** Opens a shell on the workspace's node when it has one, else calls `local` (plan10 C5). */
  nodeTerminal?: (file: string, args: string[], options: { cols: number; rows: number; cwd: string; env: Record<string, string> }, local: () => TerminalProcess) => TerminalProcess;
  /** Rewrites a shell's argv just before it starts: its priority (child-priority.ts). */
  wrapArgv?: ArgvWrapper;
  /**
   * The folder to put first on PATH for a shell in `cwd`: the project's
   * runtime versions (runtimes/manager.ts `pathFor`). The folder's links are
   * re-pointed in place when the version changes, so an open terminal runs
   * the new one on its next command.
   */
  runtimePath?: (cwd: string) => string | null;
  /** The project's other variables for a terminal in `cwd` (plan3 §2.6). */
  runtimeEnv?: (cwd: string) => Record<string, string> | null;
  /**
   * The OMP bridge for CLIs started by hand (`terminal-bridge.ts`, OM6.7):
   * a project shell gets `UCCH_OMP_MCP` = `path(...)` when it starts, and
   * `open` writes the files there just after, if the workspace has the
   * bridge on. They go when the terminal does.
   */
  ompBridge?: {
    path(subject: string, terminalId: string): string;
    open(input: {
      projectId: string;
      subject: string;
      userId: string;
      terminalId: string;
      cwd: string;
    }): Promise<{ dispose(): Promise<void> } | null>;
  };
}

/**
 * The end of a command, as the project shells mark it (`shell/ucch.fish`,
 * `shell/ucch.bashrc`): the shell-integration sequence `OSC 133 ; D ; <status>`,
 * ended by BEL or ST. xterm ignores it, so nothing shows on screen.
 */
const COMMAND_DONE = /\x1b\]133;D;(\d+)(?:\x07|\x1b\\)/;
/** Enough of the previous chunk to finish a mark cut in two. */
const MARK_TAIL = 24;

/** How long a watched-but-not-yet-opened terminal id stays reserved. */
const CLAIM_TTL_MS = 5 * 60_000;

/**
 * Input held for a terminal that has not opened yet: at most this much, for
 * at most this long. Keystrokes travel outside the command queue, so the
 * first of them can arrive before the `terminal.create` that opens the shell
 * -- a moment's worth of typing, never a stream.
 */
const EARLY_INPUT_BYTES = 64 * 1024;
const EARLY_INPUT_TTL_MS = 30_000;

/** What reached a terminal before it opened. */
interface EarlyInput {
  userId: string;
  chunks: string[];
  bytes: number;
  at: number;
  /** The last size asked for, applied once the shell runs. */
  size?: { cols: number; rows: number };
}

export class TerminalReactor {
  readonly #sessions = new Map<string, Session>();
  /**
   * Terminal ids someone subscribed to before opening -- which every client
   * does, so the shell's first prompt is not lost. The first to watch an id
   * owns it: nobody else may watch it, or open a shell under it.
   */
  readonly #claims = new Map<string, { userId: string; at: number }>();
  /** Input for terminals someone has claimed but not opened yet; see `input`. */
  readonly #early = new Map<string, EarlyInput>();

  constructor(
    private readonly options: TerminalOptions,
    /** Publishes `terminal.output`, which is transient and never stored. Null: no project. */
    private readonly publish: (projectId: string | null, event: DomainEvent) => void,
    private readonly onError: (error: unknown) => void = () => {},
  ) {}

  get openTerminals(): number {
    return this.#sessions.size;
  }

  react(command: Command, userId: string): void {
    switch (command.type) {
      case "terminal.create": {
        const program = command.program ?? "shell";
        const subject = userId;
        // Both looked up before the shell starts; what is typed meanwhile
        // waits in `#early`, as it does for any terminal still starting.
        const wantsProfile = Boolean(command.profileId) && (program === "claude-login" || program === "codex-login");
        const provider = program === "claude-login" ? "claude" : "codex";
        const profile: Promise<ProfileRef | null | undefined> = wantsProfile
          ? (this.options.profile?.(subject, command.profileId!, provider) ?? Promise.resolve(null))
          : Promise.resolve(undefined);
        // A sign-in opened from Settings names no project (see TerminalCreate).
        const projectId = command.projectId ?? null;
        const limit = this.options.projectLimit && projectId
          ? this.options.projectLimit(projectId).catch((error: unknown) => {
              this.onError(error);
              return undefined;
            })
          : Promise.resolve(undefined);
        const open = (found: ProfileRef | undefined, perProject: number | undefined) => {
          try {
            this.#open({
              terminalId: command.terminalId,
              projectId,
              userId,
              program,
              credentialSubject: subject,
              ...(command.sessionHash ? { sessionHash: command.sessionHash } : {}),
              ...(command.commandId ? { commandId: command.commandId } : {}),
              ...(command.label ? { label: command.label } : {}),
              ...(found ? { profile: found } : {}),
              ...(perProject !== undefined ? { perProject } : {}),
            });
          } catch (error) {
            this.onError(error);
          }
        };
        const prepare = program === "claude-login" || program === "codex-login" ? this.options.prepareLogin : undefined;
        if (!wantsProfile && !this.options.projectLimit && !prepare) {
          // Nothing to wait for: opened in this turn of the loop, as before.
          open(undefined, undefined);
          return;
        }
        void Promise.all([profile, limit])
          .then(([found, perProject]) => {
            if (found === null) {
              this.#say(projectId, command.terminalId, "That account is not one of yours, or it was deleted.\r\n");
              return;
            }
            if (prepare) return prepare(provider).then(() => open(found, perProject), (error: unknown) => {
              this.#say(projectId, command.terminalId, "Could not prepare " + provider + ". Check npm and your internet connection.\r\n");
              this.onError(error);
            });
            open(found, perProject);
          })
          .catch((error: unknown) => this.onError(error));
        return;
      }

      case "terminal.input":
        this.input(command.terminalId, userId, command.data);
        return;

      case "terminal.resize":
        this.resize(command.terminalId, userId, command.cols, command.rows);
        return;

      case "terminal.close":
        this.close(command.terminalId, userId);
        return;

      default:
        return;
    }
  }

  /**
   * Keystrokes into a terminal. False when they went nowhere: not this
   * user's terminal, one that has ended, or more early input than is kept.
   *
   * Reached straight from the socket (`terminal_input`), not through the
   * command queue, so it can arrive before the `terminal.create` sent just
   * ahead of it. That input is kept until the shell opens -- only for the
   * user who claimed the id by watching it, which every client does first.
   */
  input(terminalId: string, userId: string, data: string): boolean {
    const session = this.#mine(terminalId, userId);
    if (session) {
      // Straight through, byte for byte. Control characters are the point:
      // ctrl-C, arrow keys and a bracketed paste are all just bytes, and
      // anything that inspected them here would be second-guessing the
      // terminal it is meant to be.
      session.pty.write(data);
      this.#touch(session);
      return true;
    }
    const early = this.#earlyFor(terminalId, userId);
    if (!early) return false;
    const bytes = Buffer.byteLength(data);
    if (early.bytes + bytes > EARLY_INPUT_BYTES) {
      // Full for good, not just for this chunk: a later, smaller one let in
      // would reach the shell with a gap before it.
      early.bytes = Infinity;
      return false;
    }
    early.chunks.push(data);
    early.bytes += bytes;
    return true;
  }

  /** A terminal's new size; like `input`, kept for a shell that has not opened yet. */
  resize(terminalId: string, userId: string, cols: number, rows: number): boolean {
    const session = this.#mine(terminalId, userId);
    if (session) {
      this.#resize(session, cols, rows);
      return true;
    }
    const early = this.#earlyFor(terminalId, userId);
    if (!early) return false;
    early.size = { cols, rows };
    return true;
  }

  /**
   * Whether `userId` may watch terminal `terminalId`'s output: its owner
   * once it runs, and before that whoever watched it first.
   */
  /** Whether a shell is running under this id. */
  has(terminalId: string): boolean {
    return this.#sessions.has(terminalId);
  }

  mayWatch(terminalId: string, userId: string): boolean {
    const session = this.#sessions.get(terminalId);
    if (session) return session.userId === userId;
    const now = Date.now();
    this.#prune(now);
    const claim = this.#claims.get(terminalId);
    if (claim) return claim.userId === userId;
    this.#claims.set(terminalId, { userId, at: now });
    return true;
  }

  /** This user's terminals in the project, oldest first: every session's. */
  list(projectId: string, userId: string): TerminalSummary[] {
    return [...this.#sessions.values()]
      .filter((session) => session.projectId === projectId && session.userId === userId)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((session) => ({
        id: session.id,
        label: session.label,
        sessionHash: session.sessionHash,
        program: session.program,
        ...(session.program === "command"
          ? { commandId: session.commandId, commandExit: session.commandExit }
          : {}),
        createdAt: new Date(session.createdAt).toISOString(),
      }));
  }

  /** Terminals open in the project, whoever opened them: what its limit counts. */
  countProject(projectId: string): number {
    let count = 0;
    for (const session of this.#sessions.values()) if (session.projectId === projectId) count += 1;
    return count;
  }

  /**
   * The project's terminal limit as a terminal opening now would meet it:
   * the workspace's setting under the server's ceiling.
   */
  async projectLimit(projectId: string): Promise<number> {
    const ceiling = this.options.maxPerProject ?? MAX_SESSIONS_PER_PROJECT;
    const setting = this.options.projectLimit ? await this.options.projectLimit(projectId) : ceiling;
    return Math.min(setting, ceiling);
  }

  /** A terminal's recent output, for its owner only; null when there is none to give. */
  scrollback(terminalId: string, userId: string): { projectId: string | null; data: string } | null {
    const session = this.#mine(terminalId, userId);
    if (!session || session.scrollback.length === 0) return null;
    return { projectId: session.projectId, data: session.scrollback.join("") };
  }

  /** Closes the terminals opened in a session's worktree, which is going away. */
  closeSession(projectId: string, sessionHash: string): void {
    for (const session of [...this.#sessions.values()]) {
      if (session.projectId === projectId && session.sessionHash === sessionHash) this.close(session.id);
    }
  }

  /** Kills a session. Idempotent: a tab closed twice is not an error. */
  close(terminalId: string, userId?: string): void {
    const session =
      userId === undefined ? this.#sessions.get(terminalId) : this.#mine(terminalId, userId);
    if (!session) return;

    clearTimeout(session.idleTimer);
    this.#sessions.delete(terminalId);
    this.#closed(session);
    try {
      // SIGHUP is what a closed terminal sends, so a shell and its children
      // wind up the way they would if the window had been shut.
      session.pty.kill();
    } catch {
      /* already gone */
    }
    void this.#closeBridge(session);
  }

  /**
   * Starts a terminal on something other than this machine -- a shell on a
   * saved SSH host -- under the same rules as a local one: the id's claim,
   * the early input, the limits, the idle timeout, the output's topic.
   *
   * `start` makes the process at the size the screen already has. It must
   * return at once (an SSH shell connects in the background, buffering what
   * is typed meanwhile), for the reason `#open` is synchronous.
   */
  openRemote(
    terminalId: string,
    userId: string,
    cols: number,
    rows: number,
    start: (cols: number, rows: number) => TerminalProcess,
    hostId?: string,
  ): boolean {
    if (this.#sessions.has(terminalId)) return false;
    const claim = this.#claims.get(terminalId);
    if (claim && claim.userId !== userId) return false;
    this.#claims.delete(terminalId);
    const early = this.#early.get(terminalId);
    this.#early.delete(terminalId);

    const refused = this.#overLimit(null, userId);
    if (refused) {
      this.#say(null, terminalId, `${refused} Close one to open another.\r\n`);
      return true;
    }
    const size = early?.size ?? { cols, rows };
    let child: TerminalProcess;
    try {
      child = start(size.cols, size.rows);
    } catch (error) {
      this.onError(error);
      this.#say(null, terminalId, `Could not start the terminal: ${error instanceof Error ? error.message : String(error)}\r\n`);
      return true;
    }
    const session = this.#attach({ terminalId, projectId: null, userId, child, early, program: "shell", label: "Terminal", sessionHash: null });
    if (hostId) session.hostId = hostId;
    return true;
  }

  /**
   * A way into one of `userId`'s open shells on `hostId`, for the agent
   * beside the terminals: what it types reaches the shell as keystrokes
   * would, and it reads what the shell prints. Null for a terminal that is
   * not open, not theirs, or on another host.
   */
  tap(terminalId: string, userId: string, hostId: string): TerminalTap | null {
    const session = this.#mine(terminalId, userId);
    if (!session || session.hostId !== hostId) return null;
    return {
      write: (data) => {
        if (this.#sessions.get(terminalId) !== session) return;
        session.pty.write(data);
        this.#touch(session);
      },
      onData: (listener) => unsubscriber(session.pty.onData(listener)),
      onExit: (listener) => unsubscriber(session.pty.onExit(() => listener())),
    };
  }

  /** Stop a deleted project's shells and command processes, and remove their bridge files. */
  /**
   * Ends a person's shells in projects `allowed` no longer lets them work
   * in: a shell is the project's files and secrets, whatever the socket
   * that opened it may still see.
   */
  async closeLost(userId: string, allowed: (projectId: string) => Promise<boolean>): Promise<void> {
    const held = [...this.#sessions.values()].filter((session) => session.userId === userId && session.projectId !== null);
    for (const projectId of new Set(held.map((session) => session.projectId!))) {
      if (await allowed(projectId)) continue;
      for (const session of held) if (session.projectId === projectId) this.close(session.id);
    }
  }

  async closeProject(projectId: string): Promise<void> {
    const sessions = [...this.#sessions.values()].filter((session) => session.projectId === projectId);
    for (const session of sessions) this.close(session.id);
    await Promise.all(sessions.map((session) => this.#closeBridge(session)));
  }

  /** Every terminal, on the way down; resolves once their bridge files are gone. */
  async closeAll(): Promise<void> {
    const sessions = [...this.#sessions.values()];
    for (const session of sessions) this.close(session.id);
    await Promise.all(sessions.map((session) => this.#closeBridge(session)));
  }

  /**
   * Deletes a terminal's bridge files and revokes its token, waiting for
   * them to be written first if they are still on the way. Every call gets
   * the same promise.
   */
  #closeBridge(session: Session): Promise<void> {
    session.unbridged ??= (async () => {
      const handle = await session.bridge;
      await handle?.dispose().catch(this.onError);
    })();
    return session.unbridged;
  }

  /**
   * Starts a terminal.
   *
   * Synchronous on purpose. The claim is released and the early input taken
   * at the top (see `input`), so an `await` here, however brief, would be a
   * window where typing had neither a buffer nor a session to go to. The one
   * blocking call is a `mkdir` on a local path.
   */
  #open({
    terminalId,
    projectId,
    userId,
    program,
    credentialSubject = userId,
    sessionHash,
    commandId,
    profile,
    label,
    perProject,
  }: {
    terminalId: string;
    /** Null only for a sign-in, which runs in the account's credential folder. */
    projectId: string | null;
    userId: string;
    program: TerminalProgram;
    credentialSubject?: string;
    sessionHash?: string;
    commandId?: string;
    profile?: ProfileRef;
    label?: string;
    /** The project's own limit, when it has one under the ceiling. */
    perProject?: number;
  }): void {
    if (this.#sessions.has(terminalId)) return;
    // An id somebody else is already watching would hand them this shell.
    const claim = this.#claims.get(terminalId);
    if (claim && claim.userId !== userId) return;
    this.#claims.delete(terminalId);
    // Taken here whatever happens next: a shell that does not start has no
    // use for it either.
    const early = this.#early.get(terminalId);
    this.#early.delete(terminalId);

    if (!this.options.allowHostShell) {
      this.#say(projectId, terminalId, "The terminal is disabled on this server.\r\n");
      return;
    }
    const refused = this.#overLimit(projectId, userId, perProject);
    if (refused) {
      this.#say(projectId, terminalId, `${refused} Close one to open another.\r\n`);
      return;
    }

    const launch = this.#launch(projectId, credentialSubject, program, sessionHash, commandId, profile);
    if (!launch) {
      this.#say(
        projectId,
        terminalId,
        program === "command"
          ? "That command is not in .agent/commands.json, or its working directory is outside the project.\r\n"
          : "That sign-in flow is not available on this server.\r\n",
      );
      return;
    }
    const bridged = projectId && (program === "shell" || program === "command") ? this.options.ompBridge : undefined;
    if (bridged) launch.env.UCCH_OMP_MCP = bridged.path(credentialSubject, terminalId);

    const [file, ...args] = this.options.wrapArgv?.(launch.argv, launch.env, launch.cwd) ?? launch.argv;
    const spawnLocal = (): TerminalProcess =>
      (this.options.spawn ?? pty.spawn)(file!, args, {
        name: "xterm-256color",
        cols: DEFAULT_COLS,
        rows: DEFAULT_ROWS,
        cwd: launch.cwd,
        env: launch.env,
      });
    // A shell in a workspace on a headless node opens there (plan10 C5);
    // a sign-in flow always runs on main, beside the login it writes.
    const child =
      (program === "shell" || program === "command") && this.options.nodeTerminal
        ? this.options.nodeTerminal(launch.argv[0]!, launch.argv.slice(1), { cols: DEFAULT_COLS, rows: DEFAULT_ROWS, cwd: launch.cwd, env: launch.env }, spawnLocal)
        : spawnLocal();

    const session = this.#attach({
      terminalId,
      projectId,
      userId,
      child,
      early,
      program,
      ...(program === "command" && commandId ? { commandId } : {}),
      label: label ?? "Terminal",
      // Only a shell in the session's own worktree belongs to the session.
      sessionHash: sessionHash && (program === "shell" || program === "command") ? sessionHash : null,
      beforeEarly: () => {
        // A command button's command, typed at the prompt as if by hand: the
        // shell stays afterwards, to read the output, ctrl-C it, or run it again.
        if (launch.input) child.write(launch.input);
      },
    });
    if (bridged && projectId) {
      session.bridge = bridged
        .open({ projectId, subject: credentialSubject, userId, terminalId, cwd: launch.cwd })
        .catch((error: unknown) => {
          this.onError(error);
          return null;
        });
    }
  }

  /** Registers a started process as a terminal and wires its output, exit and early input. */
  #attach({
    terminalId,
    projectId,
    userId,
    child,
    early,
    program,
    label,
    sessionHash,
    commandId,
    beforeEarly,
  }: {
    terminalId: string;
    projectId: string | null;
    userId: string;
    child: TerminalProcess;
    early: EarlyInput | undefined;
    program: TerminalProgram;
    commandId?: string;
    label: string;
    sessionHash: string | null;
    beforeEarly?: () => void;
  }): Session {
    const session: Session = {
      id: terminalId,
      projectId,
      userId,
      sessionHash,
      label,
      program,
      ...(commandId ? { commandId } : {}),
      commandExit: null,
      markTail: "",
      createdAt: Date.now(),
      scrollback: [],
      scrollbackBytes: 0,
      pty: child,
      idleTimer: setTimeout(() => this.#idle(session), this.#idleMs),
    };
    session.idleTimer.unref();
    this.#sessions.set(terminalId, session);

    child.onData((data) => {
      this.#keep(session, data);
      if (session.program === "command" && session.commandExit === null) this.#watchForDone(session, data);
      // Split rather than truncated: a chunk cut in half mid-escape-sequence
      // would leave the client's parser waiting for the rest of a sequence
      // that never comes, and the screen wrong from then on.
      for (let at = 0; at < data.length; at += MAX_EVENT_BYTES) {
        this.#say(projectId, terminalId, data.slice(at, at + MAX_EVENT_BYTES));
      }
    });

    child.onExit(({ exitCode, signal }) => {
      clearTimeout(session.idleTimer);
      const current = this.#sessions.get(terminalId) === session;
      if (current) this.#sessions.delete(terminalId);
      void this.#closeBridge(session);
      const how = signal ? `signal ${signal}` : `code ${exitCode}`;
      this.#say(projectId, terminalId, `\r\n\x1b[2m[exited with ${how}]\x1b[0m\r\n`);
      // Closed by hand already said so; an exit of its own says it here.
      if (current) this.#closed(session);
    });

    this.#changed(session);
    beforeEarly?.();

    // What was typed while the shell was starting, at the size the screen
    // had by then.
    if (early && early.userId === userId && Date.now() - early.at <= EARLY_INPUT_TTL_MS) {
      if (early.size) this.#resize(session, early.size.cols, early.size.rows);
      for (const chunk of early.chunks) child.write(chunk);
    }
    return session;
  }

  /**
   * What to start.
   *
   * The shell runs in the workspace. A login program runs the vendor CLI's
   * own sign-in -- `claude auth login`, `codex login --device-auth` -- in the
   * user's credential directory, so what it writes lands where every later
   * turn reads it. The browser cannot reach a callback on this machine, so
   * the CLI shows the code-paste prompt, which is the documented path for a
   * box whose browser is elsewhere, and exactly what a terminal is for.
   */
  #launch(
    projectId: string | null,
    userId: string,
    program: TerminalProgram,
    sessionHash?: string,
    commandId?: string,
    profile?: ProfileRef,
  ): LoginLaunch | null {
    if (program !== "shell" && program !== "command") {
      return this.options.login?.(userId, program, profile) ?? null;
    }
    // A shell or a command runs in a project; only a sign-in has none.
    if (projectId === null) return null;
    // The command line comes from the project's own file, read now: the
    // client named a button, nothing more. Read from the main checkout,
    // which is where the app's Manage dialog writes it.
    const command =
      program === "command" && commandId ? findCommand(projectRoot(this.options.workspaceRoot, projectId), commandId) : null;
    if (program === "command" && !command) return null;

    // A session's worktree, when it has one. The path is under this
    // project's own folder of worktrees, so a hash from another project
    // simply is not there -- and falls back to the project's checkout.
    const tree = sessionHash ? sessionTree(this.options.workspaceRoot, projectId, sessionHash) : null;
    // A workspace on a headless node (plan10 C5): its folders are there, not
    // here; the node checks the path exists when the shell opens.
    // A session may be on another server than its project, either way round.
    const remote = this.options.isRemote?.(tree ?? projectRoot(this.options.workspaceRoot, projectId)) ?? false;
    const cwd = tree && (remote || existsSync(join(tree, ".git"))) ? tree : projectRoot(this.options.workspaceRoot, projectId);
    // The clone reactor usually made this; a project created before it did,
    // or one whose clone failed, still gets a directory to stand in.
    if (!remote) mkdirSync(cwd, { recursive: true });

    // A login shell, so the profile that sets up nvm, asdf, pyenv, Homebrew
    // or a distribution's own PATH actually runs. Without `-l` the terminal
    // has whatever the *service manager* had, which is how "node: command
    // not found" happens in a terminal where node is plainly installed.
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(terminalEnv())) if (value !== undefined) env[name] = value;
    for (const [name, value] of Object.entries(this.options.runtimeEnv?.(cwd) ?? {})) {
      if (name === "UCCH_PREVIEW_HOST" || name === "SERVER_HOST" || name === "ASPNETCORE_URLS") env[name] = value;
      else env[name] ??= value;
    }
    env.UCCH_ROOT = cwd;
    const runtimes = this.options.runtimePath?.(cwd);
    if (runtimes) {
      env.PATH = env.PATH ? `${runtimes}:${env.PATH}` : runtimes;
      // A login shell's profile may set PATH from scratch (/etc/profile does
      // on many distributions): the rc files put this back in front after.
      env.UCCH_RUNTIME_PATH = runtimes;
    }
    if (command) {
      const at = commandCwd(cwd, command.cwd);
      if (!at) return null;
      // The shell's startup file goes to UCCH_ROOT whatever the spawn cwd was,
      // so a subfolder is a `cd` typed first. `./` keeps it from reading as an
      // option; single quotes, escaped as every shell here reads them.
      const sub = relative(remote ? cwd : realpathSync(cwd), at);
      const cd = sub ? `cd '${`./${sub}`.replace(/'/g, "'\\''")}' && ` : "";
      return { argv: shellArgv(loginShell()), cwd: at, env, input: `${cd}${previewCommand(command.command, env.UCCH_PREVIEW_HOST)}\r` };
    }
    return { argv: shellArgv(loginShell()), cwd, env };
  }

  /** The session, if it is this user's. Anyone else gets nothing. */
  #mine(terminalId: string, userId: string): Session | undefined {
    const session = this.#sessions.get(terminalId);
    if (!session) return undefined;
    // A terminal id is a uuid the client minted, so guessing one is not a
    // realistic attack -- but a shell on the host is not the place to rely on
    // that.
    return session.userId === userId ? session : undefined;
  }

  /**
   * The early input held for an id `userId` has claimed and nobody has
   * opened yet, started on first use. Undefined when the id is not theirs.
   */
  #earlyFor(terminalId: string, userId: string): EarlyInput | undefined {
    const now = Date.now();
    this.#prune(now);
    const claim = this.#claims.get(terminalId);
    if (!claim || claim.userId !== userId) return undefined;
    let early = this.#early.get(terminalId);
    if (!early) {
      early = { userId, chunks: [], bytes: 0, at: now };
      this.#early.set(terminalId, early);
    }
    return early;
  }

  /** Forgets claims and early input that were never followed by a shell. */
  #prune(now: number): void {
    for (const [id, claim] of this.#claims) if (now - claim.at > CLAIM_TTL_MS) this.#claims.delete(id);
    for (const [id, early] of this.#early) if (now - early.at > EARLY_INPUT_TTL_MS) this.#early.delete(id);
  }

  #resize(session: Session, cols: number, rows: number): void {
    try {
      // Bounded because these numbers come from a client: a pty asked for a
      // preposterous size throws, and a zero-column one makes the shell
      // divide by it.
      session.pty.resize(
        Math.min(1000, Math.max(1, Math.floor(cols))),
        Math.min(1000, Math.max(1, Math.floor(rows))),
      );
    } catch (error) {
      // A resize racing the exit is ordinary and not worth failing over.
      this.onError(error);
    }
  }

  #touch(session: Session): void {
    clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => this.#idle(session), this.#idleMs);
    session.idleTimer.unref();
  }

  /** The idle timer ran out: closed, unless a page is showing it, which puts it off again. */
  #idle(session: Session): void {
    if (this.#sessions.get(session.id) !== session) return;
    if (this.options.watched?.(session.id)) {
      this.#touch(session);
      return;
    }
    this.close(session.id);
  }

  /** Adds output to the terminal's scrollback, dropping the oldest past the cap. */
  #keep(session: Session, data: string): void {
    session.scrollback.push(data);
    session.scrollbackBytes += data.length;
    while (session.scrollbackBytes > SCROLLBACK_BYTES && session.scrollback.length > 1) {
      session.scrollbackBytes -= session.scrollback.shift()!.length;
    }
  }

  /** Tells every page showing the terminal that it is gone. */
  #closed(session: Session): void {
    this.publish(session.projectId, {
      type: "terminal.closed",
      ...(session.projectId !== null ? { projectId: session.projectId } : {}),
      terminalId: session.id,
    });
    this.#changed(session);
  }

  /** Tells the owner's pages that their list of the project's terminals moved. */
  #changed(session: Session): void {
    if (session.projectId === null) return;
    try {
      this.options.changed?.(session.userId, session.projectId);
    } catch (error) {
      this.onError(error);
    }
  }

  /**
   * Looks for the shell's end-of-command mark in a command terminal's
   * output: the first one after the button's command is typed is how that
   * command ended. Later commands typed by hand in the same tab are the
   * user's own, and do not change it.
   */
  #watchForDone(session: Session, data: string): void {
    const text = session.markTail + data;
    const done = COMMAND_DONE.exec(text);
    if (done) {
      session.commandExit = Number(done[1]);
      session.markTail = "";
      this.#changed(session);
      return;
    }
    session.markTail = text.slice(-MARK_TAIL);
  }

  get #idleMs(): number {
    return this.options.idleMs ?? IDLE_TIMEOUT_MS;
  }

  /** Which limit one more terminal would go over, as the terminal says it; null when none. */
  #overLimit(projectId: string | null, userId: string, projectSetting?: number): string | null {
    const open = [...this.#sessions.values()];
    const ceiling = this.options.maxPerProject ?? MAX_SESSIONS_PER_PROJECT;
    const perProject = projectSetting === undefined ? ceiling : Math.min(projectSetting, ceiling);
    const perUser = this.options.maxPerUser ?? MAX_SESSIONS_PER_USER;
    const total = this.options.maxTotal ?? MAX_SESSIONS_TOTAL;
    if (projectId !== null && open.filter((s) => s.projectId === projectId).length >= perProject) {
      return `This project already has ${perProject} terminals open, its limit.`;
    }
    if (open.filter((s) => s.userId === userId).length >= perUser) {
      return `You already have ${perUser} terminals open, the most one person can.`;
    }
    if (open.length >= total) return `The server already has ${total} terminals open, its limit.`;
    return null;
  }

  #say(projectId: string | null, terminalId: string, data: string): void {
    this.publish(projectId, {
      type: "terminal.output",
      ...(projectId !== null ? { projectId } : {}),
      terminalId,
      data,
    });
  }
}

/** Where fish lives on the systems the harness runs on. */
const FISH_PATHS = ["/usr/bin/fish", "/usr/local/bin/fish", "/opt/homebrew/bin/fish"];

/**
 * The shell to start.
 *
 * `TERMINAL_SHELL` pins it outright. Otherwise fish, when it is installed:
 * `$SHELL` is whatever launched the server -- an editor's integrated
 * terminal, a tool runner -- not a choice anyone made for this terminal, and
 * it brought in that shell's rc files (a random oh-my-zsh theme on every new
 * tab). `$SHELL` and then bash remain the fallbacks for a host without fish,
 * like the production image. Not `sh`: the point is a shell with a prompt
 * and completions.
 */
export function loginShell(
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): string {
  if (env.TERMINAL_SHELL) return env.TERMINAL_SHELL;
  const fish = FISH_PATHS.find(exists);
  return fish ?? (env.SHELL || "/bin/bash");
}

/** The scripts that keep a shell inside its project; see `shell/ucch.fish`. */
const FISH_INIT = fileURLToPath(new URL("./shell/ucch.fish", import.meta.url));
const BASH_RC = fileURLToPath(new URL("./shell/ucch.bashrc", import.meta.url));

/**
 * The command line that starts `shell` in a project, kept to its folder.
 *
 * fish sources the guard after the user's own config, so its prompt is the
 * one in play; bash takes it as `--rcfile`, which sources the login profile
 * itself. Any other shell -- one pinned with `TERMINAL_SHELL` -- starts as a
 * plain login shell in the folder.
 */
export function shellArgv(shell: string): string[] {
  switch (basename(shell)) {
    case "fish":
      return [shell, "-l", "-C", `source ${fishQuote(FISH_INIT)}`];
    case "bash":
      return [shell, "--rcfile", BASH_RC, "-i"];
    default:
      return [shell, "-l"];
  }
}

function fishQuote(text: string): string {
  return `'${text.replace(/[\\']/g, "\\$&")}'`;
}

/**
 * Names the terminal must not inherit.
 *
 * The harness's own credentials, not the user's. A terminal is the user's
 * shell and should look like it -- their `PATH`, their `NVM_DIR`, their
 * editor -- but the process it is forked from is a server holding a database
 * URL, an encryption key and an OAuth client secret, and `env` is one word to
 * type. The patterns catch the ones a deployment adds later without anyone
 * remembering to come back here.
 */
const SECRET_NAMES = new Set([
  "DATABASE_URL",
  "SECRET_KEY",
  "GITHUB_CLIENT_ID",
  "GITHUB_CLIENT_SECRET",
  "ANTHROPIC_API_KEY",
  "DEFAULT_USER_EMAIL",
  "DEFAULT_USER_PASSWORD",
]);

const SECRET_PATTERN = /SECRET|PASSWORD|CREDENTIAL|_TOKEN|TOKEN_|^TOKEN$|API_KEY|PRIVATE_KEY/i;

/** Whether a variable is the server's business rather than the user's. */
export function isSecretName(name: string): boolean {
  return SECRET_NAMES.has(name) || SECRET_PATTERN.test(name);
}

/**
 * The environment a terminal gets: the operator's, minus the harness's
 * secrets, plus the terminal's own settings.
 *
 * Inherited rather than rebuilt, which is the change that makes `node` and
 * `php` work. A hand-built `PATH` finds only what a distribution put in
 * `/usr/bin`, and every version manager -- which is how most people have
 * their toolchain -- lives somewhere else entirely.
 */
/** Docker client settings `terminalEnv` drops; the project's own (`docker/env.ts`) are added back. */
export const DOCKER_ENV = ["DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY"] as const;

export function terminalEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (isSecretName(name)) continue;
    env[name] = value;
  }

  // The user's real home, so their profile, their shell history and their
  // tool configuration are the ones in play. Pointing HOME at the workspace
  // would keep dotfiles out of it and cost the user every setting they have.
  env.HOME = source.HOME || homedir();
  env.TERM = "xterm-256color";
  // Docker is reached through the UCCH gateway or not at all: whatever the
  // server itself was started with never leaks into a terminal or an agent.
  for (const name of DOCKER_ENV) delete env[name];
  env.COLORTERM = "truecolor";
  env.LANG = source.LANG || "C.UTF-8";
  // Says which harness a script is running under, and is how a prompt or an
  // rc file can tell.
  env.TERM_PROGRAM = "ucch";

  return env;
}
