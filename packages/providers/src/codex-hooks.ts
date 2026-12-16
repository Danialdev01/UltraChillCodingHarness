import type { RunContext } from "./types.js";

/**
 * UCCH's own Codex hooks (plan13 Phases B.5 and C.3), given as `-c` overrides.
 *
 * Codex runs a hook only once its hash is trusted. The flag that skips the
 * check (`--dangerously-bypass-hook-trust`) would also run the hooks a cloned
 * repository ships, so only these two are trusted, by hash. The hash covers
 * the command, so the command is fixed and reads the real one from the
 * environment: one probe then answers for every turn of a CLI version.
 */
export const CODEX_HOOK_ENV = "UCCH_DONE_HOOK";
const COMMAND = `sh -c "$${CODEX_HOOK_ENV}"`;

const HOOKS = [
  "-c", `hooks.Stop=[{hooks=[{type="command",command=${JSON.stringify(COMMAND)},timeout=1860}]}]`,
  "-c", `hooks.PostToolUse=[{matcher="apply_patch",hooks=[{type="command",command=${JSON.stringify(COMMAND)},timeout=10}]}]`,
];

/** The overrides adding both hooks, trusted by the state a probe read. */
export function codexHookArgs(trust: string): string[] {
  return [...HOOKS, "-c", `hooks.state=${trust}`];
}

interface ListedHook {
  key?: unknown;
  eventName?: unknown;
  command?: unknown;
  source?: unknown;
  currentHash?: unknown;
}

/** `hooks/list`'s answer as the TOML trust table for UCCH's two hooks, or null when either is missing. */
export function codexHookTrust(result: unknown): string | null {
  const data = (result as { data?: { hooks?: ListedHook[] }[] } | null)?.data;
  const listed = Array.isArray(data) ? data.flatMap((entry) => entry?.hooks ?? []) : [];
  const entries: string[] = [];
  for (const event of ["stop", "postToolUse"]) {
    const hook = listed.find((h) => h.source === "sessionFlags" && h.eventName === event && h.command === COMMAND);
    if (typeof hook?.key !== "string" || typeof hook.currentHash !== "string") return null;
    entries.push(`${JSON.stringify(hook.key)}={trusted_hash=${JSON.stringify(hook.currentHash)}}`);
  }
  return `{${entries.join(",")}}`;
}

/**
 * Asks Codex's app server for the two hooks' keys and hashes. Starts no model
 * turn. Null when this CLI answers without them; throws when it gives no answer.
 */
export async function probeCodexHooks(ctx: RunContext, bin: string): Promise<string | null> {
  const child = ctx.host.spawn({
    argv: [bin, "app-server", ...HOOKS], cwd: ctx.cwd, env: ctx.env, holdStdin: true,
    stdin: JSON.stringify({ id: 1, method: "initialize", params: { clientInfo: { name: "ucch", version: "1.0.0" } } }) + "\n",
  });
  const send = (message: object) => child.write(JSON.stringify(message) + "\n");
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Codex hook discovery timed out")), 10_000);
  });
  try {
    return await Promise.race([timeout, (async () => {
      for await (const { stream, line } of child.lines) {
        if (stream !== "stdout") continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id === 1) {
          if (message.error) return null;
          send({ method: "initialized", params: {} });
          send({ id: 2, method: "hooks/list", params: { cwds: [ctx.cwd] } });
        } else if (message.id === 2) {
          return message.error ? null : codexHookTrust(message.result);
        }
      }
      throw new Error("Codex exited before listing its hooks");
    })()]);
  } finally {
    clearTimeout(timer!);
    child.endStdin();
    child.signal("SIGKILL");
    await child.exited;
  }
}
