import { nativeLaunch } from "../native-tools.js";
import { HostExecutor, type HostExecutorOptions } from "@ucch/agent";
import { agentShellEnv, findShell, nativeTerminalArgv, withWindowsEssentials } from "@ucch/providers/native-shell";

/** Run the headless shell adapter in the API process. Keep HostExecutor's
 * confinement, output limits, cancellation and per-command environment. */
export class EmbeddedExecutor extends HostExecutor {
  constructor(root: string, options: HostExecutorOptions = {}) {
    const shell = findShell();
    const base = agentShellEnv(shell);
    const env = process.platform === "win32" ? withWindowsEssentials(base) : base;
    super(root, {
      ...options,
      extraEnv: () => ({ ...env, ...options.extraEnv?.() }),
      wrapArgv(argv, childEnv, cwd) {
        if (process.env.UCCH_NATIVE === "1" && process.env.WORKSPACE_ROOT) {
          const launch = nativeLaunch(process.env.WORKSPACE_ROOT, argv, childEnv, cwd);
          return options.wrapArgv?.(launch, childEnv, cwd) ?? launch;
        }
        const native = nativeTerminalArgv(argv, shell, { platform: process.platform });
        return options.wrapArgv?.(native, childEnv, cwd) ?? native;
      },
    });
  }
}
