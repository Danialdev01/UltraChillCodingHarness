import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Chrome's Modern Web Guidance (https://developer.chrome.com/docs/modern-web-guidance):
 * a skill that has the agent search a catalogue of current HTML, CSS and
 * client-side JS practice before writing any.
 *
 * Upstream installs it with each CLI's plugin command, into the operator's
 * own config, and its `SKILL.md` runs `npx -y modern-web-guidance@latest`:
 * a registry fetch on every call, an unpinned version, and a shell prompt
 * each time. Here the package is a pinned dependency of the server, which
 * bundles all of the guides, and every harness runs the one copy:
 *
 *  - Claude Code, Codex and OMP get the skill in their user-scope skills
 *    folder (`ProviderService.ensureCredsDir`), its commands rewritten to
 *    the local CLI;
 *  - every harness, the native loop included, gets `WEB_GUIDANCE_RULES`
 *    and the command in `<runtime_info>`.
 */

/** The skill's name, and its folder under each CLI's `skills/`. */
export const WEB_GUIDANCE_SKILL = "modern-web-guidance";

export interface WebGuidance {
  /** The skill folder: `modern-web.mjs`, its guides, `SKILL.md`. */
  dir: string;
  /** What the agent runs: `node <dir>/modern-web.mjs`. */
  command: string;
  /** `SKILL.md`, rewritten to run `command`. */
  skill: string;
}

/**
 * The installed skill, or null when the package is missing -- a broken
 * install leaves turns without the guidance, never failing them.
 * `override` is `WEB_GUIDANCE_DIR`: a skill folder somewhere else.
 */
export function loadWebGuidance(override?: string | null): WebGuidance | null {
  const dir = override?.trim() || defaultWebGuidanceDir();
  if (!dir) return null;
  const script = join(dir, "modern-web.mjs");
  const skillPath = join(dir, "SKILL.md");
  if (!existsSync(script) || !existsSync(skillPath)) return null;
  const command = `node ${script}`;
  return { dir, command, skill: rewriteSkill(readFileSync(skillPath, "utf8"), command) };
}

/**
 * What Claude Code runs unasked under Normal: the CLI, which only reads its
 * own guides, and the files `retrieve` saves a long guide to
 * (`mwg-guide-<pid>-<time>.md` in the temp folder, else `/tmp`), which the
 * skill tells the model to read with its file tool. `//` roots a rule at `/`.
 */
export function claudeWebGuidanceRules(guidance: WebGuidance | null): string[] {
  if (!guidance) return [];
  const dirs = [...new Set([tmpdir(), "/tmp"])];
  return [`Bash(${guidance.command}:*)`, ...dirs.map((dir) => `Read(/${join(dir, "mwg-guide-*.md")})`)];
}

const loaded = new Map<string, WebGuidance | null>();

/** `loadWebGuidance` once per folder: read at boot, the same for every turn. */
export function webGuidanceFor(config: { WEB_GUIDANCE_DIR?: string | undefined }): WebGuidance | null {
  const key = config.WEB_GUIDANCE_DIR?.trim() ?? "";
  if (!loaded.has(key)) loaded.set(key, loadWebGuidance(key));
  return loaded.get(key) ?? null;
}

function defaultWebGuidanceDir(): string | null {
  try {
    const pkg = createRequire(import.meta.url).resolve(`${WEB_GUIDANCE_SKILL}/package.json`);
    return join(dirname(pkg), "skills", WEB_GUIDANCE_SKILL);
  } catch {
    return null;
  }
}

/** Upstream's "Using npx / pnpx" section, up to the next heading. */
const NPX_SECTION = /^## Using npx \/ pnpx\n[\s\S]*?(?=^## )/m;

const LOCAL_SECTION = (command: string) =>
  [
    "## Running the CLI",
    "",
    `- The CLI is installed locally and pinned by UCCH: run \`${command} …\` exactly as above. Never fetch it with \`npx\` or \`pnpx\`.`,
    "- Its guides ship with it, so it needs no network access.",
    "",
    "",
  ].join("\n");

/**
 * Points upstream's `SKILL.md` at the local CLI: every
 * `npx -y modern-web-guidance@latest` becomes `command`, and the section on
 * npx, network access and allowlisting gives way to one that says it is local.
 */
export function rewriteSkill(source: string, command: string): string {
  return source
    .replace(/(?:npx|pnpx)(?: -y)? modern-web-guidance@latest/g, command)
    .replace(/Run `modern-web-guidance` directly with `npx` using/g, `Run \`${command}\` using`)
    .replace(NPX_SECTION, LOCAL_SECTION(command));
}
