import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainEvent } from "@ucch/protocol";
import { isSecretName, loginShell, shellArgv, terminalEnv, TerminalReactor, type TerminalProcess } from "./terminals.js";

const PROJECT = "33333333-3333-3333-3333-333333333333";
const TERMINAL = "77777777-7777-7777-7777-777777777777";
const USER = "11111111-1111-1111-1111-111111111111";
const OTHER = "22222222-2222-2222-2222-222222222222";

let root: string;
let output: string[];
let reactor: TerminalReactor;

/** Everything the terminal has printed so far, as one string. */
const printed = () => output.join("");

/** Waits for the shell to print something matching, or gives up. */
async function until(pattern: RegExp, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (pattern.test(printed())) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${pattern} in: ${JSON.stringify(printed())}`);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ucch-term-"));
  output = [];
  // Bash, not the fish the server prefers: fish queries the terminal at
  // startup and waits for an answer xterm.js gives and this bare pty never
  // will.
  vi.stubEnv("TERMINAL_SHELL", "/bin/bash");

  // Bound to *this* array rather than to the `output` variable: a shell
  // killed in `afterEach` reports its exit a moment later, and a closure over
  // the binding would push that into the next test's output.
  const sink = output;
  reactor = new TerminalReactor({ workspaceRoot: root, allowHostShell: true }, (_project, event) => {
    if (event.type === "terminal.output") sink.push(event.data);
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  reactor.closeAll();
  await rm(root, { recursive: true, force: true });
});

const create = (): DomainEvent[] => {
  reactor.react(
    { type: "terminal.create", projectId: PROJECT, terminalId: TERMINAL, cols: 80, rows: 24 },
    USER,
  );
  return [];
};

const type = (data: string, user = USER) =>
  reactor.react({ type: "terminal.input", terminalId: TERMINAL, data }, user);

describe("a terminal session", () => {
  it("runs commands in the project's own workspace", async () => {
    create();
    type("pwd\n");
    await until(/ucch-term/);

    // The shell's cwd is the project directory, not the server's.
    expect(printed()).toContain(join(root, PROJECT));
  }, 20_000);

  it("keeps its state between commands, which is what makes it a shell", async () => {
    await writeFile(join(root, PROJECT, ".keep"), "").catch(() => {});
    create();
    type("mkdir -p sub && cd sub\n");
    // The tty echoes what was typed, so a marker only the *output* can carry
    // is what says the command ran rather than that it was received.
    type("echo where=$PWD=end\n");
    await until(/where=\/.*=end/);

    expect(printed()).toMatch(/where=.*\/sub=end/);
  }, 20_000);

  it("reports a command that fails rather than swallowing it", async () => {
    create();
    type("definitely-not-a-command\n");
    await until(/not found/);
    expect(printed()).toMatch(/definitely-not-a-command.*not found/s);
  }, 20_000);

  it("keeps cd inside the project folder", async () => {
    create();
    // `cd ..` from the top, then a path outside, then a bare `cd` from a
    // subfolder: all three end at the project.
    type("cd ..; echo up=$?=$PWD=end\n");
    await until(/up=\d=\/.*=end/);
    type("cd /; echo abs=$?=$PWD=end\n");
    await until(/abs=\d=\/.*=end/);
    type("mkdir -p sub && cd sub && cd; echo home=$PWD=end\n");
    await until(/home=\/.*=end/);

    const project = join(root, PROJECT);
    expect(printed()).toContain(`up=1=${project}=end`);
    expect(printed()).toContain(`abs=1=${project}=end`);
    expect(printed()).toContain(`home=${project}=end`);
    expect(printed()).toContain("only the project folder is reachable");
  }, 20_000);

  it("shows the path from the project, not from /", async () => {
    create();
    type("mkdir -p src && cd src\n");
    await until(/@\S+ src> /);
    // `user@host`, then the path from the project or nothing at all. (A
    // profile may still put the real path in the window title, which is an
    // escape sequence, not prompt text: `@host:/path`, no space.)
    expect(printed()).toMatch(/@\S+> /);
    expect(printed()).not.toMatch(/@\S+ \/\S*> /);
  }, 20_000);

  it("closes the shell, and says so", async () => {
    create();
    type("echo alive\n");
    await until(/alive/);
    expect(reactor.openTerminals).toBe(1);

    reactor.react({ type: "terminal.close", terminalId: TERMINAL }, USER);
    expect(reactor.openTerminals).toBe(0);
  }, 20_000);

  it("refuses input from anyone but the person who opened it", async () => {
    create();
    type("echo mine\n");
    await until(/mine/);

    // Not byte equality: a real terminal keeps redrawing its prompt and
    // writing title escapes, so the question is whether their command ran.
    type("echo theirs\n", OTHER);
    await new Promise((r) => setTimeout(r, 500));
    expect(printed()).not.toMatch(/theirs/);

    // And cannot be closed by them either.
    reactor.react({ type: "terminal.close", terminalId: TERMINAL }, OTHER);
    expect(reactor.openTerminals).toBe(1);
  }, 20_000);

  it("says the terminal is off rather than starting a shell, when it is", async () => {
    const sink = output;
    const off = new TerminalReactor(
      { workspaceRoot: root, allowHostShell: false },
      (_project, event) => {
        if (event.type === "terminal.output") sink.push(event.data);
      },
    );
    off.react(
      { type: "terminal.create", projectId: PROJECT, terminalId: TERMINAL, cols: 80, rows: 24 },
      USER,
    );
    await until(/disabled/);
    expect(off.openTerminals).toBe(0);
  }, 20_000);
});

describe("what a real terminal can do that a pipe could not", () => {
  it("gives the shell a tty, which is what every interactive tool checks", async () => {
    // `test -t 0` is the check behind coloured output, progress bars, and
    // every prompt that asks a question. Over pipes it is false, and tools
    // silently switch to their dumb mode.
    create();
    type("test -t 0 && echo HAS_TTY\n");
    await until(/HAS_TTY/);
    expect(printed()).toMatch(/HAS_TTY/);
  }, 20_000);

  it("reports the size it was resized to", async () => {
    create();
    reactor.react({ type: "terminal.resize", terminalId: TERMINAL, cols: 120, rows: 40 }, USER);
    type("echo cols=$(tput cols) rows=$(tput lines)\n");
    await until(/cols=\d+/);

    expect(printed()).toMatch(/cols=120 rows=40/);
  }, 20_000);

  it("refuses a resize from anyone but the person who opened it", async () => {
    create();
    reactor.react({ type: "terminal.resize", terminalId: TERMINAL, cols: 120, rows: 40 }, USER);
    reactor.react({ type: "terminal.resize", terminalId: TERMINAL, cols: 20, rows: 5 }, OTHER);
    type("echo cols=$(tput cols)\n");
    await until(/cols=\d+/);

    expect(printed()).toMatch(/cols=120/);
  }, 20_000);

  it("survives a size no terminal could have", async () => {
    // These numbers come from a client, and a pty asked for zero columns
    // makes the shell divide by it.
    create();
    reactor.react({ type: "terminal.resize", terminalId: TERMINAL, cols: 0, rows: 0 }, USER);
    reactor.react({ type: "terminal.resize", terminalId: TERMINAL, cols: 1e9, rows: 1e9 }, USER);
    type("echo survived\n");
    await until(/survived/);
  }, 20_000);

  it("passes control characters through, so ctrl-C interrupts", async () => {
    create();
    type("sleep 30\n");
    await new Promise((r) => setTimeout(r, 500));
    // \x03 is ctrl-C. A pipe has no way to deliver this at all: there is no
    // line discipline to turn it into a signal.
    type("\x03");
    type("echo interrupted\n");
    await until(/interrupted/);
  }, 20_000);
});

describe("the environment a terminal is given", () => {
  it("keeps the user's PATH, which is how node and php are found at all", () => {
    // A hand-built PATH finds only what a distribution put in /usr/bin, and
    // every version manager lives somewhere else entirely.
    const env = terminalEnv({ PATH: "/home/me/.nvm/versions/node/v22/bin:/usr/bin", HOME: "/home/me" });
    expect(env.PATH).toBe("/home/me/.nvm/versions/node/v22/bin:/usr/bin");
  });

  it("keeps the user's own home, so their profile and tools are the ones in play", () => {
    expect(terminalEnv({ HOME: "/home/me" }).HOME).toBe("/home/me");
  });

  it("declares a colour terminal", () => {
    const env = terminalEnv({});
    expect(env.TERM).toBe("xterm-256color");
    expect(env.COLORTERM).toBe("truecolor");
  });

  it("does not hand over the harness's own credentials", () => {
    const env = terminalEnv({
      PATH: "/usr/bin",
      DATABASE_URL: "postgres://user:pw@host/db",
      SECRET_KEY: "0".repeat(64),
      GITHUB_CLIENT_SECRET: "ghs_xxx",
      DEFAULT_USER_PASSWORD: "hunter2",
      ANTHROPIC_API_KEY: "sk-ant-xxx",
    });

    expect(env.PATH).toBe("/usr/bin");
    for (const name of [
      "DATABASE_URL",
      "SECRET_KEY",
      "GITHUB_CLIENT_SECRET",
      "DEFAULT_USER_PASSWORD",
      "ANTHROPIC_API_KEY",
    ]) {
      expect(env[name], name).toBeUndefined();
    }
  });

  it("catches a secret a later deployment adds without editing this file", () => {
    expect(isSecretName("STRIPE_SECRET_KEY")).toBe(true);
    expect(isSecretName("SOME_API_KEY")).toBe(true);
    expect(isSecretName("SLACK_TOKEN_B")).toBe(true);
    expect(isSecretName("DB_PASSWORD")).toBe(true);
  });

  it("does not strip the ordinary variables a shell needs", () => {
    for (const name of ["PATH", "HOME", "SHELL", "LANG", "TERM", "NVM_DIR", "EDITOR", "USER"]) {
      expect(isSecretName(name), name).toBe(false);
    }
  });
});

describe("which shell is started", () => {
  const noFish = () => false;
  const fishAt = (at: string) => (path: string) => path === at;

  it("is the one TERMINAL_SHELL pins", () => {
    expect(loginShell({ TERMINAL_SHELL: "/bin/zsh" }, fishAt("/usr/bin/fish"))).toBe("/bin/zsh");
  });

  it("is fish when it is installed, whatever SHELL the server inherited", () => {
    expect(loginShell({ SHELL: "/usr/bin/zsh" }, fishAt("/usr/bin/fish"))).toBe("/usr/bin/fish");
    expect(loginShell({}, fishAt("/opt/homebrew/bin/fish"))).toBe("/opt/homebrew/bin/fish");
  });

  it("is SHELL on a host without fish", () => {
    expect(loginShell({ SHELL: "/usr/bin/zsh" }, noFish)).toBe("/usr/bin/zsh");
  });

  it("falls back when a service manager sets no SHELL", () => {
    expect(loginShell({}, noFish)).toBe("/bin/bash");
  });
});

describe("how a shell is started", () => {
  it("keeps fish and bash to the project with their init scripts", () => {
    const fish = shellArgv("/usr/bin/fish");
    expect(fish.slice(0, 3)).toEqual(["/usr/bin/fish", "-l", "-C"]);
    expect(fish[3]).toMatch(/^source '.*\/shell\/ucch\.fish'$/);

    expect(shellArgv("/bin/bash")).toEqual([
      "/bin/bash",
      "--rcfile",
      expect.stringMatching(/\/shell\/ucch\.bashrc$/),
      "-i",
    ]);
  });

  it("starts any other shell as a plain login shell", () => {
    expect(shellArgv("/usr/bin/zsh")).toEqual(["/usr/bin/zsh", "-l"]);
  });
});

describe("a login terminal", () => {
  /** A pty double that records what it was asked to start and stays quiet. */
  function fakeSpawn() {
    const calls: { file: string; args: string[]; cwd: string; env: Record<string, string> }[] = [];
    const spawn = ((file: string, args: string[], options: { cwd: string; env: Record<string, string> }) => {
      calls.push({ file, args, cwd: options.cwd, env: options.env });
      return {
        write() {},
        resize() {},
        kill() {},
        onData() {},
        onExit() {},
      };
    }) as unknown as typeof import("@lydell/node-pty").spawn;
    return { calls, spawn };
  }

  it("runs the provider's own sign-in against the user's credential directory", () => {
    const { calls, spawn } = fakeSpawn();
    const sink: string[] = [];
    const login = new TerminalReactor(
      {
        workspaceRoot: root,
        allowHostShell: true,
        spawn,
        login: (userId, program) => ({
          argv: program === "claude-login" ? ["claude", "auth", "login"] : ["codex", "login", "--device-auth"],
          cwd: `/creds/${userId}/claude`,
          env: { PATH: "/usr/bin", CLAUDE_CONFIG_DIR: `/creds/${userId}/claude` },
        }),
      },
      (_project, event) => {
        if (event.type === "terminal.output") sink.push(event.data);
      },
    );
    login.react(
      { type: "terminal.create", projectId: PROJECT, terminalId: TERMINAL, cols: 80, rows: 24, program: "claude-login" },
      USER,
    );
    expect(calls).toEqual([
      {
        file: "claude",
        args: ["auth", "login"],
        cwd: `/creds/${USER}/claude`,
        env: { PATH: "/usr/bin", CLAUDE_CONFIG_DIR: `/creds/${USER}/claude` },
      },
    ]);
    expect(login.openTerminals).toBe(1);
    login.closeAll();
  });

  it("opens a sign-in that names no project, in the credential folder", () => {
    const { calls, spawn } = fakeSpawn();
    const login = new TerminalReactor(
      {
        workspaceRoot: root,
        allowHostShell: true,
        spawn,
        projectLimit: async () => 1,
        login: (userId) => ({ argv: ["claude", "auth", "login"], cwd: `/creds/${userId}/claude`, env: { PATH: "/usr/bin" } }),
      },
      () => {},
    );
    login.react({ type: "terminal.create", terminalId: TERMINAL, cols: 80, rows: 24, program: "claude-login" }, USER);
    return vi.waitFor(() => {
      expect(calls).toEqual([{ file: "claude", args: ["auth", "login"], cwd: `/creds/${USER}/claude`, env: { PATH: "/usr/bin" } }]);
      login.closeAll();
    });
  });

  it("refuses a shell that names no project", () => {
    const { calls, spawn } = fakeSpawn();
    const sink: string[] = [];
    const shell = new TerminalReactor({ workspaceRoot: root, allowHostShell: true, spawn }, (_p, event) => {
      if (event.type === "terminal.output") sink.push(event.data);
    });
    shell.react({ type: "terminal.create", terminalId: TERMINAL, cols: 80, rows: 24 }, USER);
    expect(calls).toEqual([]);
    expect(sink.join("")).toMatch(/not available/);
  });

  it("signs in a named account in its own folder, and refuses one that is not the subject's", async () => {
    const { calls, spawn } = fakeSpawn();
    const sink: string[] = [];
    const asked: unknown[] = [];
    const login = new TerminalReactor(
      {
        workspaceRoot: root,
        allowHostShell: true,
        spawn,
        profile: async (subject, profileId, provider) => {
          asked.push([subject, profileId, provider]);
          return profileId === WORK_ID ? { id: WORK_ID, dirName: "claude-abc" } : null;
        },
        login: (userId, _program, profile) => ({
          argv: ["claude", "auth", "login"],
          cwd: `/creds/${userId}/${profile?.dirName ?? "claude"}`,
          env: { PATH: "/usr/bin" },
        }),
      },
      (_project, event) => {
        if (event.type === "terminal.output") sink.push(event.data);
      },
    );
    const WORK_ID = "33333333-3333-3333-3333-333333333333";
    const OTHER_ID = "44444444-4444-4444-4444-444444444444";
    login.react(
      { type: "terminal.create", projectId: PROJECT, terminalId: TERMINAL, cols: 80, rows: 24, program: "claude-login", profileId: WORK_ID },
      USER,
    );
    await new Promise((r) => setImmediate(r));
    expect(asked).toEqual([[USER, WORK_ID, "claude"]]);
    expect(calls.map((c) => c.cwd)).toEqual([`/creds/${USER}/claude-abc`]);
    login.closeAll();

    login.react(
      { type: "terminal.create", projectId: PROJECT, terminalId: OTHER_ID, cols: 80, rows: 24, program: "claude-login", profileId: OTHER_ID },
      USER,
    );
    await new Promise((r) => setImmediate(r));
    expect(calls).toHaveLength(1);
    expect(sink.join("")).toMatch(/not one of yours/);
  });

  it("still starts the shell in the workspace when no program is named", () => {
    const { calls, spawn } = fakeSpawn();
    const plain = new TerminalReactor({ workspaceRoot: root, allowHostShell: true, spawn }, () => {});
    plain.react({ type: "terminal.create", projectId: PROJECT, terminalId: TERMINAL, cols: 80, rows: 24 }, USER);
    expect(calls[0]?.args).toEqual(shellArgv("/bin/bash").slice(1));
    expect(calls[0]?.cwd).toBe(join(root, PROJECT));
    expect(calls[0]?.env.UCCH_ROOT).toBe(join(root, PROJECT));
    plain.closeAll();
  });

  it("puts the project's runtime folder first on PATH, and tells the rc files", () => {
    const { calls, spawn } = fakeSpawn();
    const asked: string[] = [];
    const shell = new TerminalReactor(
      {
        workspaceRoot: root,
        allowHostShell: true,
        spawn,
        runtimePath: (cwd) => {
          asked.push(cwd);
          return "/runtimes/projects/p/bin";
        },
      },
      () => {},
    );
    shell.react({ type: "terminal.create", projectId: PROJECT, terminalId: TERMINAL, cols: 80, rows: 24 }, USER);
    expect(asked).toEqual([join(root, PROJECT)]);
    expect(calls[0]?.env.PATH?.split(":")[0]).toBe("/runtimes/projects/p/bin");
    expect(calls[0]?.env.UCCH_RUNTIME_PATH).toBe("/runtimes/projects/p/bin");
    shell.closeAll();
  });

  it("says so when the server has no sign-in flow to offer", () => {
    const { calls, spawn } = fakeSpawn();
    const sink: string[] = [];
    const none = new TerminalReactor({ workspaceRoot: root, allowHostShell: true, spawn }, (_p, event) => {
      if (event.type === "terminal.output") sink.push(event.data);
    });
    none.react(
      { type: "terminal.create", projectId: PROJECT, terminalId: TERMINAL, cols: 80, rows: 24, program: "codex-login" },
      USER,
    );
    expect(calls).toEqual([]);
    expect(sink.join("")).toMatch(/not available/);
  });
});

describe("who may watch a terminal", () => {
  it("reserves an unopened id for whoever watches it first", () => {
    expect(reactor.mayWatch(TERMINAL, USER)).toBe(true);
    expect(reactor.mayWatch(TERMINAL, OTHER)).toBe(false);
    expect(reactor.mayWatch(TERMINAL, USER)).toBe(true);
  });

  it("lets only the owner watch a running shell", () => {
    create();
    expect(reactor.mayWatch(TERMINAL, USER)).toBe(true);
    expect(reactor.mayWatch(TERMINAL, OTHER)).toBe(false);
  });

  it("will not open a shell under an id someone else is watching", () => {
    expect(reactor.mayWatch(TERMINAL, OTHER)).toBe(true);
    create();
    expect(reactor.openTerminals).toBe(0);
  });
});

describe("input that arrives before the shell", () => {
  /** A pty double that records what was written to it and at what size. */
  function recordingSpawn() {
    const log: string[] = [];
    const spawn = (() => ({
      write(data: string) {
        log.push(`write ${data}`);
      },
      resize(cols: number, rows: number) {
        log.push(`resize ${cols}x${rows}`);
      },
      kill() {},
      onData() {},
      onExit() {},
    })) as unknown as typeof import("@lydell/node-pty").spawn;
    return { log, spawn };
  }

  let log: string[];
  let early: TerminalReactor;
  const open = (user = USER) =>
    early.react({ type: "terminal.create", projectId: PROJECT, terminalId: TERMINAL, cols: 80, rows: 24 }, user);

  beforeEach(() => {
    const recording = recordingSpawn();
    log = recording.log;
    early = new TerminalReactor({ workspaceRoot: root, allowHostShell: true, spawn: recording.spawn }, () => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    early.closeAll();
  });

  it("is kept for whoever claimed the terminal, and written once it opens, in order", () => {
    expect(early.mayWatch(TERMINAL, USER)).toBe(true);
    expect(early.input(TERMINAL, USER, "l")).toBe(true);
    expect(early.input(TERMINAL, USER, "s\r")).toBe(true);
    expect(log).toEqual([]);
    open();
    expect(log).toEqual(["write l", "write s\r"]);
  });

  it("applies the last size asked for before the input", () => {
    early.mayWatch(TERMINAL, USER);
    expect(early.resize(TERMINAL, USER, 100, 30)).toBe(true);
    early.input(TERMINAL, USER, "x");
    expect(early.resize(TERMINAL, USER, 132, 40)).toBe(true);
    open();
    expect(log).toEqual(["resize 132x40", "write x"]);
  });

  it("refuses another user's, and an id nobody has claimed", () => {
    early.mayWatch(TERMINAL, USER);
    expect(early.input(TERMINAL, OTHER, "rm -rf ~\r")).toBe(false);
    expect(early.resize(TERMINAL, OTHER, 10, 10)).toBe(false);
    expect(early.input("88888888-8888-8888-8888-888888888888", USER, "x")).toBe(false);
    open();
    expect(log).toEqual([]);
  });

  it("holds at most 64 KB, and nothing after the first chunk past it", () => {
    early.mayWatch(TERMINAL, USER);
    expect(early.input(TERMINAL, USER, "a".repeat(60 * 1024))).toBe(true);
    expect(early.input(TERMINAL, USER, "b".repeat(8 * 1024))).toBe(false);
    // Would fit, but the shell would see it without what came before it.
    expect(early.input(TERMINAL, USER, "c")).toBe(false);
    open();
    expect(log).toEqual([`write ${"a".repeat(60 * 1024)}`]);
  });

  it("is dropped when the shell takes longer than 30 s to open", () => {
    vi.useFakeTimers();
    early.mayWatch(TERMINAL, USER);
    early.input(TERMINAL, USER, "late");
    vi.advanceTimersByTime(31_000);
    open();
    expect(log).toEqual([]);
  });

  it("goes straight to a shell that is already open, and nowhere once it is someone else's", () => {
    early.mayWatch(TERMINAL, USER);
    open();
    expect(early.input(TERMINAL, USER, "x")).toBe(true);
    expect(early.resize(TERMINAL, USER, 90, 20)).toBe(true);
    expect(early.input(TERMINAL, OTHER, "y")).toBe(false);
    expect(log).toEqual(["write x", "resize 90x20"]);
  });
});

describe("how many terminals may be open", () => {
  const PROJECTS = ["a", "b", "c"].map((c) => `${c.repeat(8)}-0000-0000-0000-000000000000`);
  const THIRD = "33333333-0000-0000-0000-000000000000";

  /** A reactor whose shells are doubles; what each terminal printed, by id. */
  function capped(limits: { maxPerProject?: number; maxPerUser?: number; maxTotal?: number; idleMs?: number }) {
    const said = new Map<string, string>();
    let spawned = 0;
    let killed = 0;
    const spawn = (() => {
      spawned++;
      return {
        write() {},
        resize() {},
        kill() {
          killed++;
        },
        onData() {},
        onExit() {},
      };
    }) as unknown as typeof import("@lydell/node-pty").spawn;
    const terminals = new TerminalReactor(
      { workspaceRoot: root, allowHostShell: true, spawn, ...limits },
      (_project, event) => {
        if (event.type === "terminal.output") said.set(event.terminalId, (said.get(event.terminalId) ?? "") + event.data);
      },
    );
    let n = 0;
    const open = (projectId: string, userId: string) => {
      const terminalId = `00000000-0000-0000-0000-${String(++n).padStart(12, "0")}`;
      terminals.react({ type: "terminal.create", projectId, terminalId, cols: 80, rows: 24 }, userId);
      return terminalId;
    };
    return { terminals, open, said, spawned: () => spawned, killed: () => killed };
  }

  it("refuses one more in a project that has its limit, and says why", () => {
    const { open, said, spawned } = capped({ maxPerProject: 2 });
    open(PROJECTS[0]!, USER);
    open(PROJECTS[0]!, OTHER);
    const third = open(PROJECTS[0]!, THIRD);
    expect(spawned()).toBe(2);
    expect(said.get(third)).toBe("This project already has 2 terminals open, its limit. Close one to open another.\r\n");
    // Another project is not affected.
    open(PROJECTS[1]!, THIRD);
    expect(spawned()).toBe(3);
  });

  it("closes only the deleted project's terminals across all users", async () => {
    const { terminals, open, killed } = capped({});
    const first = open(PROJECTS[0]!, USER);
    const second = open(PROJECTS[0]!, OTHER);
    const kept = open(PROJECTS[1]!, USER);
    await terminals.closeProject(PROJECTS[0]!);
    expect(killed()).toBe(2);
    expect(terminals.input(first, USER, "x")).toBe(false);
    expect(terminals.input(second, OTHER, "x")).toBe(false);
    expect(terminals.input(kept, USER, "x")).toBe(true);
    await terminals.closeProject(PROJECTS[0]!);
    expect(killed()).toBe(2);
    await terminals.closeAll();
  });

  it("closes a person's terminals only in projects they have lost", async () => {
    const { terminals, open, killed } = capped({});
    const lost = open(PROJECTS[0]!, USER);
    const colleague = open(PROJECTS[0]!, OTHER);
    const kept = open(PROJECTS[1]!, USER);
    await terminals.closeLost(USER, async (projectId) => projectId !== PROJECTS[0]);
    expect(killed()).toBe(1);
    expect(terminals.input(lost, USER, "x")).toBe(false);
    expect(terminals.input(colleague, OTHER, "x")).toBe(true);
    expect(terminals.input(kept, USER, "x")).toBe(true);
    await terminals.closeAll();
  });

  it("refuses one more for a person who has their limit, in any project", () => {
    const { open, said, spawned } = capped({ maxPerUser: 2 });
    open(PROJECTS[0]!, USER);
    open(PROJECTS[1]!, USER);
    const third = open(PROJECTS[2]!, USER);
    expect(spawned()).toBe(2);
    expect(said.get(third)).toBe("You already have 2 terminals open, the most one person can. Close one to open another.\r\n");
    open(PROJECTS[2]!, OTHER);
    expect(spawned()).toBe(3);
  });

  it("refuses one more when the server has its limit, whoever asks", () => {
    const { open, said, spawned } = capped({ maxTotal: 2 });
    open(PROJECTS[0]!, USER);
    open(PROJECTS[1]!, OTHER);
    const third = open(PROJECTS[2]!, THIRD);
    expect(spawned()).toBe(2);
    expect(said.get(third)).toBe("The server already has 2 terminals open, its limit. Close one to open another.\r\n");
  });

  it("opens again once one is closed", () => {
    const { terminals, open, spawned } = capped({ maxPerUser: 1 });
    const first = open(PROJECTS[0]!, USER);
    open(PROJECTS[0]!, USER);
    expect(spawned()).toBe(1);
    terminals.close(first, USER);
    open(PROJECTS[0]!, USER);
    expect(spawned()).toBe(2);
  });

  it("closes a terminal nobody typed into for the idle time it was given", () => {
    vi.useFakeTimers();
    try {
      const { open, killed } = capped({ idleMs: 60_000 });
      open(PROJECTS[0]!, USER);
      vi.advanceTimersByTime(59_000);
      expect(killed()).toBe(0);
      vi.advanceTimersByTime(1_000);
      expect(killed()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a terminal's priority", () => {
  it("starts the shell behind the server's prefix, in the terminal's directory", () => {
    const started: { file: string; args: string[]; cwd?: string }[] = [];
    const spawn = ((file: string, args: string[], options: { cwd?: string }) => {
      started.push({ file, args, cwd: options.cwd });
      return { write() {}, resize() {}, kill() {}, onData() {}, onExit() {} };
    }) as unknown as typeof import("@lydell/node-pty").spawn;
    const wrapped: { argv: readonly string[]; cwd?: string }[] = [];
    const terminals = new TerminalReactor(
      {
        workspaceRoot: root,
        allowHostShell: true,
        spawn,
        wrapArgv: (argv, _env, cwd) => {
          wrapped.push({ argv, cwd });
          return ["/usr/bin/choom", "-n", "500", "--", ...argv];
        },
      },
      () => {},
    );
    terminals.react(
      { type: "terminal.create", projectId: "aaaaaaaa-0000-0000-0000-000000000000", terminalId: "00000000-0000-0000-0000-000000000001", cols: 80, rows: 24 },
      USER,
    );
    expect(started).toHaveLength(1);
    expect(started[0]!.file).toBe("/usr/bin/choom");
    expect(started[0]!.args).toEqual(["-n", "500", "--", ...wrapped[0]!.argv]);
    expect(wrapped[0]!.cwd).toBe(started[0]!.cwd);
  });
});

describe("the OMP bridge in a project terminal (OM6.7)", () => {
  /** A pty double that records what it was asked to start, and can be made to exit. */
  function fakeSpawn() {
    const calls: { env: Record<string, string> }[] = [];
    let exit: ((e: { exitCode: number; signal?: number }) => void) | undefined;
    const spawn = ((_file: string, _args: string[], options: { env: Record<string, string> }) => {
      calls.push({ env: options.env });
      return {
        write() {},
        resize() {},
        kill() {},
        onData() {},
        onExit(listener: typeof exit) {
          exit = listener;
        },
      };
    }) as unknown as typeof import("@lydell/node-pty").spawn;
    return { calls, spawn, exit: () => exit?.({ exitCode: 0 }) };
  }

  /** A bridge double: what it was asked to open, and what was disposed. */
  function fakeBridge(writes = true) {
    const opened: Record<string, string>[] = [];
    const disposed: string[] = [];
    let finish!: () => void;
    const written = new Promise<void>((resolve) => (finish = resolve));
    return {
      opened,
      disposed,
      finish,
      bridge: {
        path: (subject: string, terminalId: string) => `/creds/${subject}/omp/run/term-${terminalId}.mcp.json`,
        open: async (input: { projectId: string; subject: string; userId: string; terminalId: string; cwd: string }) => {
          opened.push(input);
          await written;
          return writes ? { dispose: async () => void disposed.push(input.terminalId) } : null;
        },
      },
    };
  }

  const settle = () => new Promise((r) => setTimeout(r, 10));

  it("names the files in the shell's environment, opens them for this terminal, and takes them down on close", async () => {
    const { calls, spawn } = fakeSpawn();
    const fake = fakeBridge();
    const terminals = new TerminalReactor({ workspaceRoot: root, allowHostShell: true, spawn, ompBridge: fake.bridge }, () => {});
    terminals.react(
      { type: "terminal.create", projectId: PROJECT, terminalId: TERMINAL, cols: 80, rows: 24, credentialWorkspaceId: "w1" },
      USER,
    );
    expect(calls[0]!.env.UCCH_OMP_MCP).toBe(`/creds/ws-w1/omp/run/term-${TERMINAL}.mcp.json`);
    expect(fake.opened).toEqual([{ projectId: PROJECT, subject: "ws-w1", userId: USER, terminalId: TERMINAL, cwd: join(root, PROJECT) }]);
    // Closed while the files are still being written: they go once they are.
    terminals.close(TERMINAL, USER);
    await settle();
    expect(fake.disposed).toEqual([]);
    fake.finish();
    await settle();
    expect(fake.disposed).toEqual([TERMINAL]);
  });

  it("takes them down when the shell exits, and once only; closeAll waits for it", async () => {
    const { spawn, exit } = fakeSpawn();
    const fake = fakeBridge();
    fake.finish();
    const terminals = new TerminalReactor({ workspaceRoot: root, allowHostShell: true, spawn, ompBridge: fake.bridge }, () => {});
    terminals.react({ type: "terminal.create", projectId: PROJECT, terminalId: TERMINAL, cols: 80, rows: 24 }, USER);
    await settle();
    exit();
    await terminals.closeAll();
    await settle();
    expect(fake.disposed).toEqual([TERMINAL]);

    const other = fakeBridge();
    other.finish();
    const second = new TerminalReactor({ workspaceRoot: root, allowHostShell: true, spawn: fakeSpawn().spawn, ompBridge: other.bridge }, () => {});
    second.react({ type: "terminal.create", projectId: PROJECT, terminalId: TERMINAL, cols: 80, rows: 24 }, USER);
    await second.closeAll();
    expect(other.disposed).toEqual([TERMINAL]);
  });

  it("gives a sign-in terminal no bridge, and a shell without one no variable", () => {
    const { calls, spawn } = fakeSpawn();
    const fake = fakeBridge();
    const login = new TerminalReactor(
      {
        workspaceRoot: root,
        allowHostShell: true,
        spawn,
        ompBridge: fake.bridge,
        login: () => ({ argv: ["claude", "auth", "login"], cwd: "/creds", env: { PATH: "/usr/bin" } }),
      },
      () => {},
    );
    login.react({ type: "terminal.create", projectId: PROJECT, terminalId: TERMINAL, cols: 80, rows: 24, program: "claude-login" }, USER);
    expect(calls[0]!.env.UCCH_OMP_MCP).toBeUndefined();
    expect(fake.opened).toEqual([]);
    void login.closeAll();

    const plain = fakeSpawn();
    const none = new TerminalReactor({ workspaceRoot: root, allowHostShell: true, spawn: plain.spawn }, () => {});
    none.react({ type: "terminal.create", projectId: PROJECT, terminalId: TERMINAL, cols: 80, rows: 24 }, USER);
    expect(plain.calls[0]!.env.UCCH_OMP_MCP).toBeUndefined();
    void none.closeAll();
  });
});

describe("a command button's terminal", () => {
  const writeCommands = async (commands: unknown[]) => {
    await mkdir(join(root, PROJECT, ".agent"), { recursive: true });
    await writeFile(join(root, PROJECT, ".agent", "commands.json"), JSON.stringify({ commands }));
  };
  const run = (commandId: string) =>
    reactor.react(
      {
        type: "terminal.create",
        projectId: PROJECT,
        terminalId: TERMINAL,
        cols: 80,
        rows: 24,
        program: "command",
        commandId,
      },
      USER,
    );

  it("types the command from .agent/commands.json and keeps the shell", async () => {
    await mkdir(join(root, PROJECT, "web"), { recursive: true });
    await writeCommands([{ id: "where", label: "Where", command: "echo ran=$PWD=end", cwd: "web" }]);
    run("where");
    await until(/ran=\/.*=end/);
    expect(printed()).toContain(`ran=${join(root, PROJECT, "web")}=end`);

    // Still a shell afterwards.
    type("echo again=ok\n");
    await until(/again=ok\r?\n/);
  }, 20_000);

  it("lists how its command ended, and says so as it ends", async () => {
    await writeCommands([{ id: "build", label: "Build", command: "sh -c 'exit 3'" }]);
    const changed = vi.fn();
    const own = new TerminalReactor({ workspaceRoot: root, allowHostShell: true, changed }, () => {});
    try {
      own.react(
        { type: "terminal.create", projectId: PROJECT, terminalId: TERMINAL, cols: 80, rows: 24, program: "command", commandId: "build" },
        USER,
      );
      // Opened: listed, still running.
      expect(own.list(PROJECT, USER)).toEqual([
        expect.objectContaining({ id: TERMINAL, program: "command", commandId: "build", commandExit: null }),
      ]);
      expect(changed).toHaveBeenCalledWith(USER, PROJECT);

      // The shell's end-of-command mark carries the status through.
      const deadline = Date.now() + 10_000;
      while (own.list(PROJECT, USER)[0]?.commandExit == null && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(own.list(PROJECT, USER)[0]?.commandExit).toBe(3);
      expect(changed).toHaveBeenCalledTimes(2);

      // Closed: off the list, and the owner's pages told.
      own.close(TERMINAL);
      expect(changed).toHaveBeenCalledTimes(3);
      expect(own.list(PROJECT, USER)).toEqual([]);
    } finally {
      own.closeAll();
    }
  }, 20_000);

  it("keeps a command that has not ended as running", async () => {
    await writeCommands([{ id: "dev", label: "Dev", command: "echo up=yes; sleep 30" }]);
    run("dev");
    await until(/up=yes\r?\n/);
    expect(reactor.list(PROJECT, USER)[0]).toMatchObject({ commandId: "dev", commandExit: null });
  }, 20_000);

  it("refuses an id the file does not have, and runs nothing", async () => {
    await writeCommands([{ id: "dev", label: "Dev", command: "echo nope" }]);
    run("missing");
    await until(/not in \.agent\/commands\.json/);
    expect(printed()).not.toContain("nope");
  }, 20_000);

  it("refuses a working directory that leaves the project", async () => {
    await mkdir(join(root, PROJECT), { recursive: true });
    await symlink(tmpdir(), join(root, PROJECT, "out"));
    await writeCommands([{ id: "dev", label: "Dev", command: "echo escaped", cwd: "out" }]);
    run("dev");
    await until(/outside the project/);
    expect(printed()).not.toContain("escaped");
  }, 20_000);
});

describe("terminals shared by a project's sessions", () => {
  const P = "aaaaaaaa-0000-0000-0000-000000000000";
  const Q = "bbbbbbbb-0000-0000-0000-000000000000";

  /** A reactor of shell doubles that can print and exit on demand. */
  function shared(options: {
    maxPerProject?: number;
    idleMs?: number;
    projectLimit?: (projectId: string) => Promise<number>;
    watched?: (terminalId: string) => boolean;
  } = {}) {
    const events: DomainEvent[] = [];
    const shells: { data?: (d: string) => void; exit?: (e: { exitCode: number }) => void; killed: boolean }[] = [];
    const spawn = (() => {
      const shell: (typeof shells)[number] = { killed: false };
      shells.push(shell);
      return {
        write() {},
        resize() {},
        kill() {
          shell.killed = true;
        },
        onData(listener: (d: string) => void) {
          shell.data = listener;
        },
        onExit(listener: (e: { exitCode: number }) => void) {
          shell.exit = listener;
        },
      };
    }) as unknown as typeof import("@lydell/node-pty").spawn;
    const terminals = new TerminalReactor({ workspaceRoot: root, allowHostShell: true, spawn, ...options }, (_p, event) => {
      events.push(event);
    });
    let n = 0;
    const open = (projectId: string, userId: string, extra: { sessionHash?: string; label?: string } = {}) => {
      const terminalId = `00000000-0000-0000-0000-${String(++n).padStart(12, "0")}`;
      terminals.react({ type: "terminal.create", projectId, terminalId, cols: 80, rows: 24, ...extra }, userId);
      return terminalId;
    };
    return { terminals, open, events, shells };
  }

  it("lists a person's terminals in the project, from every session, and nobody else's", async () => {
    const { terminals, open } = shared();
    const a = open(P, USER, { sessionHash: "aaaaaaaa", label: "Terminal 1" });
    const b = open(P, USER, { sessionHash: "bbbbbbbb", label: "Terminal 2" });
    open(P, OTHER);
    open(Q, USER);
    const list = terminals.list(P, USER);
    expect(list.map((t) => [t.id, t.label, t.sessionHash, t.program])).toEqual([
      [a, "Terminal 1", "aaaaaaaa", "shell"],
      [b, "Terminal 2", "bbbbbbbb", "shell"],
    ]);
    expect(terminals.countProject(P)).toBe(3);
    await terminals.closeAll();
  });

  it("keeps recent output for its owner only, dropping the oldest past the cap", async () => {
    const { terminals, open, shells } = shared();
    const id = open(P, USER);
    expect(terminals.scrollback(id, USER)).toBeNull();
    shells[0]!.data!("hello ");
    shells[0]!.data!("world");
    expect(terminals.scrollback(id, USER)).toEqual({ projectId: P, data: "hello world" });
    expect(terminals.scrollback(id, OTHER)).toBeNull();

    const big = "x".repeat(100 * 1024);
    for (let i = 0; i < 4; i++) shells[0]!.data!(big);
    const kept = terminals.scrollback(id, USER)!.data;
    expect(kept.length).toBeLessThanOrEqual(256 * 1024);
    expect(kept.startsWith("hello")).toBe(false);
    await terminals.closeAll();
  });

  it("holds a project to its workspace's limit, under the server's ceiling", async () => {
    const low = shared({ maxPerProject: 10, projectLimit: async () => 2 });
    low.open(P, USER);
    low.open(P, OTHER);
    const third = low.open(P, USER);
    await vi.waitFor(() => expect(low.shells.length).toBe(2));
    await vi.waitFor(() =>
      expect(low.events.some((e) => e.type === "terminal.output" && e.terminalId === third && /already has 2 terminals/.test(e.data))).toBe(true),
    );
    expect(await low.terminals.projectLimit(P)).toBe(2);
    await low.terminals.closeAll();

    const high = shared({ maxPerProject: 1, projectLimit: async () => 30 });
    high.open(P, USER);
    high.open(P, USER);
    await vi.waitFor(() => expect(high.events.some((e) => e.type === "terminal.output" && /already has 1 terminals/.test(e.data))).toBe(true));
    expect(high.shells.length).toBe(1);
    expect(await high.terminals.projectLimit(P)).toBe(1);
    await high.terminals.closeAll();
  });

  it("is never idle-closed while a page shows it", async () => {
    vi.useFakeTimers();
    try {
      let watching = true;
      const { terminals, open, shells } = shared({ idleMs: 1_000, watched: () => watching });
      open(P, USER);
      vi.advanceTimersByTime(5_000);
      expect(shells[0]!.killed).toBe(false);
      watching = false;
      vi.advanceTimersByTime(1_500);
      expect(shells[0]!.killed).toBe(true);
      expect(terminals.countProject(P)).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes a session's terminals when its worktree goes, and only those", async () => {
    const { terminals, open, shells } = shared();
    open(P, USER, { sessionHash: "aaaaaaaa" });
    open(P, USER, { sessionHash: "bbbbbbbb" });
    open(P, USER);
    terminals.closeSession(P, "aaaaaaaa");
    expect(shells.map((s) => s.killed)).toEqual([true, false, false]);
    await terminals.closeAll();
  });

  it("tells every page when a terminal is closed or exits by itself", async () => {
    const { terminals, open, shells, events } = shared();
    const closed = open(P, USER);
    const exited = open(P, USER);
    terminals.close(closed, USER);
    shells[1]!.exit!({ exitCode: 0 });
    const gone = events.filter((e) => e.type === "terminal.closed").map((e) => e.type === "terminal.closed" && e.terminalId);
    expect(gone).toEqual([closed, exited]);
    // Closing again is a no-op, not a second notice.
    terminals.close(closed, USER);
    expect(events.filter((e) => e.type === "terminal.closed")).toHaveLength(2);
  });
});

describe("the agent's way into a remote shell", () => {
  function fakeRemote() {
    const data = new Set<(d: string) => void>();
    const written: string[] = [];
    const process: TerminalProcess = {
      write: (d) => written.push(d),
      resize: () => {},
      kill: () => {},
      onData: (listener) => {
        data.add(listener);
        return () => data.delete(listener);
      },
      onExit: () => () => {},
    };
    return { process, written, say: (d: string) => data.forEach((l) => l(d)), listeners: () => data.size };
  }

  it("is the owner's, on the shell's own host only", () => {
    const remote = fakeRemote();
    const terminals = new TerminalReactor({ workspaceRoot: root, allowHostShell: true }, () => {});
    const id = randomUUID();
    terminals.openRemote(id, USER, 80, 24, () => remote.process, "host-1");
    expect(terminals.tap(id, "someone-else", "host-1")).toBeNull();
    expect(terminals.tap(id, USER, "host-2")).toBeNull();
    expect(terminals.tap(randomUUID(), USER, "host-1")).toBeNull();

    const tap = terminals.tap(id, USER, "host-1")!;
    tap.write("ls\r");
    expect(remote.written).toEqual(["ls\r"]);
    const heard: string[] = [];
    const before = remote.listeners();
    const off = tap.onData((d) => heard.push(d));
    remote.say("out");
    off();
    remote.say("later");
    expect(heard).toEqual(["out"]);
    expect(remote.listeners()).toBe(before);
    terminals.close(id, USER);
  });
});
