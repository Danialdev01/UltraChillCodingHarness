import { access, readdir } from "node:fs/promises";
import { join } from "node:path";

/**
 * Whether a CLI can still resume a session from its folder (plan2 §3.6),
 * shared by main and the headless node: a node keeps the transcripts of the
 * runs it made (plan10 C6.10), so it answers for them.
 */

/** Longer than this, Claude Code cuts the folder name and adds a hash. */
const CLAUDE_PROJECT_FOLDER_MAX = 200;

/**
 * The folder under `projects/` where Claude Code keeps a session started in
 * `cwd`: the path with every character but a letter or digit turned into
 * `-` (2.1.330: `/srv/http/app` is `-srv-http-app`). Null for a path so long
 * the CLI shortens it with a hash of its own, which this does not
 * reproduce.
 */
export function claudeProjectFolder(cwd: string): string | null {
  const folder = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  return folder.length <= CLAUDE_PROJECT_FOLDER_MAX ? folder : null;
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

async function dirs(path: string): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isDirectory()).map((e) => e.name);
}

/** Codex's `sessions/YYYY/MM/DD/rollout-*.jsonl`. */
export async function codexRollouts(sessions: string): Promise<string[]> {
  const found: string[] = [];
  for (const year of await dirs(sessions)) {
    if (!/^\d{4}$/.test(year)) continue;
    for (const month of await dirs(join(sessions, year))) {
      for (const day of await dirs(join(sessions, year, month))) {
        const entries = await readdir(join(sessions, year, month, day)).catch(() => []);
        for (const name of entries) if (name.startsWith("rollout-")) found.push(join(sessions, year, month, day, name));
      }
    }
  }
  return found;
}

/**
 * Whether a CLI can still resume `sessionId` from its folder `home`: Claude
 * Code's `projects/<cwd>/<id>.jsonl`, Codex's `sessions/…/rollout-…-<id>.jsonl`.
 * Each CLI deletes old transcripts itself (Claude Code after 30 days by
 * default), and `--resume` of one that is gone fails the turn outright.
 * True for any other CLI, or a folder with no transcripts at all, which this cannot judge.
 *
 * With `cwd`, Claude Code's is looked for only where `claude --resume` run
 * there looks: a transcript under another project's folder is one the CLI
 * would not find, and resuming it fails the turn.
 */
export async function cliTranscriptExists(home: string, cli: string, sessionId: string, cwd?: string): Promise<boolean> {
  // No transcript folder at all is a CLI that keeps them elsewhere: nothing to judge by.
  if (cli === "claude") {
    if (!(await exists(join(home, "projects")))) return true;
    const folder = cwd ? claudeProjectFolder(cwd) : null;
    if (folder) return exists(join(home, "projects", folder, `${sessionId}.jsonl`));
    for (const project of await dirs(join(home, "projects"))) {
      if (await exists(join(home, "projects", project, `${sessionId}.jsonl`))) return true;
    }
    return false;
  }
  if (cli === "codex") {
    if (!(await exists(join(home, "sessions")))) return true;
    return (await codexRollouts(join(home, "sessions"))).some((file) => file.endsWith(`-${sessionId}.jsonl`));
  }
  return true;
}
