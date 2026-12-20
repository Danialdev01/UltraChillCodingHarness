import { expect, it } from "vitest";
import { findCli, installCli, launchArgv, type CliProbe } from "./cli-tools.js";
import { findShell, nativeTerminalArgv } from "./native-shell.js";

it("prefers PATH to app tools and runs npm shims without cmd.exe", () => {
  const files = new Set(["C:\\bin\\codex.cmd", "C:\\bin\\node.exe", "C:\\tools\\codex.exe"]);
  const probe: CliProbe = {
    platform: "win32", toolsDir: "C:\\tools", env: { Path: "C:\\bin" },
    exists: (path) => files.has(path),
    readText: () => '"%_prog%" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
  };
  const cli = findCli("codex", probe)!;
  expect(cli.source).toBe("path");
  expect(launchArgv(cli.path, ["a&b"], probe)).toEqual(["C:\\bin\\node.exe", "C:\\bin\\node_modules\\@openai\\codex\\bin\\codex.js", "a&b"]);
  files.delete(cli.path);
  expect(findCli("codex", probe)?.source).toBe("tools");
});

it("installs Claude into the per-user tools prefix and checks the result", async () => {
  const files = new Set(["/bin/npm"]);
  const installed = await installCli("claude", {
    toolsDir: "/app data/tools",
    probe: { platform: "linux", env: { PATH: "/bin" }, exists: (path) => files.has(path) },
    run: async (file, args) => {
      expect(file).toBe("/bin/npm");
      expect(args.slice(0, 5)).toEqual(["install", "--global", "--prefix", "/app data/tools", "--no-fund"]);
      expect(args.at(-1)).toBe("@anthropic-ai/claude-code@latest");
      files.add("/app data/tools/bin/claude");
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  expect(installed.path).toBe("/app data/tools/bin/claude");
});

it("prefers Git Bash, then portable Git, then PowerShell", () => {
  const files = new Set(["C:\\bin\\git.exe", "C:\\bin\\bash.exe", "C:\\tools\\git\\bin\\bash.exe", "C:\\bin\\pwsh.exe"]);
  const shell = () => findShell({ platform: "win32", env: { Path: "C:\\bin" }, toolsDir: "C:\\tools", exists: (path) => files.has(path) });
  expect(shell()?.path).toBe("C:\\bin\\bash.exe");
  files.delete("C:\\bin\\bash.exe");
  expect(shell()?.path).toBe("C:\\tools\\git\\bin\\bash.exe");
  files.delete("C:\\tools\\git\\bin\\bash.exe");
  expect(nativeTerminalArgv(["/bin/sh", "-c", "echo hello"], shell(), { platform: "win32" }))
    .toEqual(["C:\\bin\\pwsh.exe", "-NoLogo", "-Command", "echo hello"]);
});
