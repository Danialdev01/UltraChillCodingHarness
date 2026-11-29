import type { ServerCodeIndexSettings } from "@ucch/protocol";
import type { CbmClient } from "./cbm-client.js";

/**
 * CBM's persistent settings, as the server needs them (plan7 §1). Written
 * with `config set` into the server's own cache root at every start and
 * every change of the admin's settings: a value someone set by hand is put
 * back.
 *
 *  - No automatic indexing or watching: the server decides what is indexed
 *    (main checkouts only, never a session worktree) and when.
 *  - No HTTP interface: nothing listens on a port.
 *  - The admin's file cap. CBM reads it at each index.
 *
 * The memory budget is not a setting but `CBM_MEM_BUDGET_MB`, which the
 * daemon reads when it starts: `memoryChanged` tells the caller to restart.
 */
export function cbmConfig(settings: ServerCodeIndexSettings): [string, string][] {
  return [
    ["auto_index", "false"],
    ["auto_watch", "false"],
    ["watcher_enabled", "false"],
    ["watch_non_git", "false"],
    ["ui_enabled", "false"],
    ["index_max_files", String(settings.maxFiles)],
  ];
}

export async function ensureConfig(
  client: Pick<CbmClient, "command">,
  settings: ServerCodeIndexSettings,
  log?: (message: string, details?: Record<string, unknown>) => void,
): Promise<boolean> {
  let ok = true;
  // One at a time: each `config set` opens the same settings database.
  for (const [key, value] of cbmConfig(settings)) {
    const result = await client.command(["config", "set", key, value]);
    if (result.code !== 0) {
      ok = false;
      log?.("code index config set failed", { key, value, error: (result.stderr || result.stdout).trim().split("\n")[0] });
    }
  }
  return ok;
}

/** Whether a settings change needs the daemon restarted (it reads its memory budget at start). */
export function memoryChanged(next: ServerCodeIndexSettings, before: ServerCodeIndexSettings): boolean {
  return next.maxRssMb !== before.maxRssMb;
}
